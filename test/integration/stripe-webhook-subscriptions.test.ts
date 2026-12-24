import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";

// Subscription mirroring from Stripe webhooks. Stripe's current API shapes put the customer
// email on the Customer object, the billing period end on the subscription item, and the
// subscription reference on invoice.parent.subscription_details -- the handlers must read
// those fields (with legacy fallbacks) so entitlement lookups by email can match.

const createSubscription = vi.fn();
const updateSubscription = vi.fn();
const getSubscriptionByStripeId = vi.fn();
const retrieveCustomer = vi.fn();
const retrieveSubscription = vi.fn();

vi.mock("@/lib/db", () => ({
  getOrderByCheckoutSession: vi.fn(),
  updateOrder: vi.fn(),
  createOrder: vi.fn(),
  getSubscriptionByStripeId: (id: string) => getSubscriptionByStripeId(id),
  createSubscription: (d: unknown) => createSubscription(d),
  updateSubscription: (id: string, d: unknown) => updateSubscription(id, d),
}));
vi.mock("@/lib/stripe/client", () => ({
  getStripe: () => ({
    customers: { retrieve: (id: string) => retrieveCustomer(id) },
    subscriptions: { retrieve: (id: string) => retrieveSubscription(id) },
  }),
  getWebhookSecret: () => "whsec_test_secret",
}));

const PERIOD_END = 1767225600; // 2026-01-01T00:00:00.000Z

function subscriptionEvent(type: string, sub: Record<string, unknown>) {
  return { id: "evt_1", type, data: { object: sub } } as unknown as Stripe.Event;
}

function stripeSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    object: "subscription",
    customer: "cus_123",
    status: "active",
    items: { data: [{ price: { id: "price_1" }, current_period_end: PERIOD_END }] },
    ...overrides,
  };
}

beforeEach(() => {
  createSubscription.mockReset();
  updateSubscription.mockReset();
  getSubscriptionByStripeId.mockReset();
  retrieveCustomer.mockReset();
  retrieveSubscription.mockReset();
});

describe("stripe webhook subscription sync", () => {
  it("stores the customer's email and item period end on customer.subscription.created", async () => {
    getSubscriptionByStripeId.mockResolvedValue(undefined);
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "Sub@Example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    expect(retrieveCustomer).toHaveBeenCalledWith("cus_123");
    expect(createSubscription).toHaveBeenCalledWith({
      stripeSubscriptionId: "sub_1",
      stripeCustomerId: "cus_123",
      customerEmail: "sub@example.com",
      status: "active",
      currentPeriodEnd: "2026-01-01T00:00:00.000Z",
      priceId: "price_1",
    });
  });

  it("uses an expanded customer's email without an extra retrieve", async () => {
    getSubscriptionByStripeId.mockResolvedValue(undefined);
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(
      subscriptionEvent(
        "customer.subscription.created",
        stripeSubscription({ customer: { id: "cus_123", object: "customer", email: "expanded@example.com" } })
      )
    );
    expect(retrieveCustomer).not.toHaveBeenCalled();
    expect(createSubscription).toHaveBeenCalledWith(expect.objectContaining({ customerEmail: "expanded@example.com" }));
  });

  it("keeps the stored email when the customer cannot be retrieved", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "kept@example.com" });
    retrieveCustomer.mockRejectedValue(new Error("stripe down"));
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith(
      "row-1",
      expect.objectContaining({ customerEmail: "kept@example.com", currentPeriodEnd: "2026-01-01T00:00:00.000Z" })
    );
  });

  it("refreshes the subscription on invoice.paid using the invoice's subscription parent", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "sub@example.com" });
    retrieveSubscription.mockResolvedValue(stripeSubscription({ status: "past_due" }));
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent({
      id: "evt_inv",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_1",
          object: "invoice",
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
        },
      },
    } as unknown as Stripe.Event);
    expect(retrieveSubscription).toHaveBeenCalledWith("sub_1");
    expect(updateSubscription).toHaveBeenCalledWith("row-1", expect.objectContaining({ status: "past_due" }));
  });

  it("still accepts the legacy top-level invoice.subscription field", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "sub@example.com" });
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent({
      id: "evt_inv2",
      type: "invoice.paid",
      data: { object: { id: "in_2", object: "invoice", subscription: "sub_1" } },
    } as unknown as Stripe.Event);
    expect(retrieveSubscription).toHaveBeenCalledWith("sub_1");
    expect(updateSubscription).toHaveBeenCalledWith("row-1", expect.objectContaining({ status: "active" }));
  });
});
