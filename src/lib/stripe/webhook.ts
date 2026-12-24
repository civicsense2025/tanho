import type Stripe from "stripe";
import { getStripe, getWebhookSecret } from "./client";
import {
  getOrderByCheckoutSession,
  updateOrder,
  createOrder,
  getSubscriptionByStripeId,
  createSubscription,
  updateSubscription,
} from "@/lib/db";
import type { SubscriptionStatus } from "@/lib/db";

/**
 * Verifies and handles Stripe webhook events. Security-critical:
 *  - Verifies the signature against the RAW body via constructEvent (Node runtime). Any parse of
 *    the body before verification would break the signature.
 *  - Idempotent: Stripe retries for up to 3 days, so handlers must tolerate re-delivery. Orders
 *    are keyed by checkout-session id and subscriptions by Stripe subscription id, and every
 *    write is an upsert, so a duplicate event is a no-op.
 *  - Subscription events always re-read the authoritative subscription from Stripe and upsert by
 *    subscription id, so duplicate or out-of-order deliveries converge on the current provider
 *    state instead of trusting a possibly stale event payload.
 *  - Entitlement is granted ONLY from a verified checkout.session.completed / invoice.paid, using
 *    trusted metadata — never from client input.
 *
 * verifyEvent throws on an invalid signature; the route maps that to a 400.
 */
export function verifyEvent(rawBody: string, signature: string | null): Stripe.Event {
  if (!signature) throw new Error("Missing stripe-signature header");
  return getStripe().webhooks.constructEvent(rawBody, signature, getWebhookSecret());
}

/** Maps a Stripe subscription status string to our enum (unknown → "incomplete"). */
function mapSubStatus(s: string): SubscriptionStatus {
  const known: SubscriptionStatus[] = [
    "active", "trialing", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired",
  ];
  return (known as string[]).includes(s) ? (s as SubscriptionStatus) : "incomplete";
}

type EmailLookup = { ok: true; email: string | null } | { ok: false };

function expandedCustomerEmail(
  customer: Stripe.Subscription["customer"],
): { expanded: true; email: string | null } | { expanded: false } {
  if (customer === null || customer === undefined) return { expanded: true, email: null };
  if (typeof customer === "string") return { expanded: false };
  if ("deleted" in customer && customer.deleted) return { expanded: true, email: null };
  return { expanded: true, email: customer.email ? customer.email.toLowerCase() : null };
}

/**
 * Resolves the customer email from the subscription's expanded customer or a live retrieve.
 * A successful lookup is authoritative — including when the provider reports no email (the
 * email was removed), which yields `{ ok: true, email: null }`. Only a failed lookup returns
 * `{ ok: false }` so the caller can keep the previously stored email.
 */
async function resolveCustomerEmail(sub: Stripe.Subscription): Promise<EmailLookup> {
  const direct = expandedCustomerEmail(sub.customer);
  if (direct.expanded) return { ok: true, email: direct.email };
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  if (!customerId) return { ok: true, email: null };
  try {
    const customer = await getStripe().customers.retrieve(customerId);
    const retrieved = expandedCustomerEmail(customer);
    return { ok: true, email: retrieved.expanded ? retrieved.email : null };
  } catch {
    return { ok: false };
  }
}

function entitlementPriceId(): string | undefined {
  return process.env.STRIPE_SUBSCRIPTION_PRICE_ID || process.env.NEXT_PUBLIC_STRIPE_SUBSCRIPTION_PRICE_ID || undefined;
}

/**
 * Picks the subscription item that carries the entitlement-bearing price when one is
 * configured, instead of assuming item zero. Falls back to the first item when no price is
 * configured (or none matches; verifyPostAccess then rejects a non-matching price).
 */
function entitlementItem(sub: Stripe.Subscription): Stripe.SubscriptionItem | undefined {
  const items = sub.items?.data ?? [];
  const required = entitlementPriceId();
  if (required) {
    const match = items.find((item) => item.price?.id === required);
    if (match) return match;
  }
  return items[0];
}

function subscriptionPeriodEnd(sub: Stripe.Subscription, item: Stripe.SubscriptionItem | undefined): number | undefined {
  const itemPeriodEnd = item?.current_period_end;
  if (typeof itemPeriodEnd === "number") return itemPeriodEnd;
  const legacy = (sub as unknown as { current_period_end?: number }).current_period_end;
  return typeof legacy === "number" ? legacy : undefined;
}

function subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | undefined {
  const fromParent = invoice.parent?.subscription_details?.subscription;
  const legacy = (invoice as unknown as { subscription?: string | { id: string } }).subscription;
  const sub = fromParent ?? legacy;
  return typeof sub === "string" ? sub : sub?.id;
}

async function upsertSubscriptionFromStripe(sub: Stripe.Subscription): Promise<void> {
  const item = entitlementItem(sub);
  const priceId = item?.price?.id ?? null;
  const periodEnd = subscriptionPeriodEnd(sub, item);
  const currentPeriodEnd = periodEnd ? new Date(periodEnd * 1000).toISOString() : null;
  const status = mapSubStatus(sub.status);
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;

  const existing = await getSubscriptionByStripeId(sub.id);
  // Durable fence: a canceled Stripe subscription is terminal (resubscribing creates a new
  // subscription id), so a late or racing delivery can never resurrect it.
  if (existing?.status === "canceled") return;
  const resolved = await resolveCustomerEmail(sub);
  const email = resolved.ok ? resolved.email : existing?.customerEmail ?? null;
  if (existing) {
    // Never move the paid-through date backwards if a racing delivery carries an older period.
    const fencedPeriodEnd =
      existing.currentPeriodEnd && currentPeriodEnd && currentPeriodEnd < existing.currentPeriodEnd
        ? existing.currentPeriodEnd
        : currentPeriodEnd ?? existing.currentPeriodEnd ?? null;
    await updateSubscription(existing.id, { status, currentPeriodEnd: fencedPeriodEnd, priceId, customerEmail: email });
  } else {
    await createSubscription({
      stripeSubscriptionId: sub.id,
      stripeCustomerId: customerId,
      customerEmail: email,
      status,
      currentPeriodEnd,
      priceId,
    });
  }
}

async function reconcileSubscription(subscriptionId: string): Promise<void> {
  // The subscription id is the durable upsert key and the provider is the source of truth:
  // re-reading on every delivery means a duplicate or late event writes the current state,
  // never the stale payload it carried. A retrieve failure rejects so Stripe retries.
  const sub = await getStripe().subscriptions.retrieve(subscriptionId);
  await upsertSubscriptionFromStripe(sub);
}

/** Handles one verified event. Returns quickly; each branch is idempotent. */
export async function handleEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const kind = (session.metadata?.kind as "one_time" | "subscription" | "donation") || "one_time";
      const email = session.customer_details?.email || session.customer_email || null;
      const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
      const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

      const existing = await getOrderByCheckoutSession(session.id);
      const patch = {
        status: "paid" as const,
        customerEmail: email,
        stripeCustomerId: customerId,
        stripePaymentIntentId: paymentIntentId,
        amountTotal: session.amount_total ?? null,
        currency: session.currency ?? null,
      };
      if (existing) {
        // Idempotent: a re-delivered event just re-confirms paid.
        if (existing.status !== "paid") await updateOrder(existing.id, patch);
      } else {
        // The checkout route usually pre-creates a pending order; create one if it's missing
        // (e.g. a Payment Link) so entitlement still works.
        await createOrder({
          stripeCheckoutSessionId: session.id,
          stripeCustomerId: customerId,
          stripePaymentIntentId: paymentIntentId,
          customerEmail: email,
          kind,
          status: "paid",
          postId: session.metadata?.postId ?? null,
          priceId: null,
          amountTotal: session.amount_total ?? null,
          currency: session.currency ?? null,
        });
      }
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      await reconcileSubscription(sub.id);
      break;
    }

    case "invoice.paid": {
      // Subscription renewal — refresh the mirrored subscription's period/status.
      const invoice = event.data.object as Stripe.Invoice;
      const subId = subscriptionIdFromInvoice(invoice);
      if (subId) await reconcileSubscription(subId);
      break;
    }

    default:
      // Unhandled event types are acknowledged (2xx) without action.
      break;
  }
}
