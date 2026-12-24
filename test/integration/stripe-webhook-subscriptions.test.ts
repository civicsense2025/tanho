import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Stripe from "stripe";

// Subscription mirroring from Stripe webhooks. Stripe's current API shapes put the customer
// email on the Customer object, the billing period end on the subscription item, and the
// subscription reference on invoice.parent.subscription_details -- the handlers must read
// those fields (with legacy fallbacks) so entitlement lookups by email can match. Every
// subscription event re-reads the authoritative provider state and upserts by subscription id,
// so duplicate and out-of-order deliveries converge on the current provider state.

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
const NEXT_PERIOD_END = 1769904000; // 2026-02-01T00:00:00.000Z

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

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("stripe webhook subscription sync", () => {
  it("stores the customer's email and item period end on customer.subscription.created", async () => {
    getSubscriptionByStripeId.mockResolvedValue(undefined);
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "Sub@Example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    expect(retrieveSubscription).toHaveBeenCalledWith("sub_1");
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
    retrieveSubscription.mockResolvedValue(
      stripeSubscription({ customer: { id: "cus_123", object: "customer", email: "expanded@example.com" } }),
    );
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    expect(retrieveCustomer).not.toHaveBeenCalled();
    expect(createSubscription).toHaveBeenCalledWith(expect.objectContaining({ customerEmail: "expanded@example.com" }));
  });

  it("updates the stored email when the provider reports a changed email", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "old@example.com" });
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "New@Example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith(
      "row-1",
      expect.objectContaining({ customerEmail: "new@example.com" }),
    );
  });

  it("clears the stored email when the provider successfully reports it was removed", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "old@example.com" });
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: null });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith("row-1", expect.objectContaining({ customerEmail: null }));
  });

  it("keeps the stored email when the customer lookup fails transiently", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "kept@example.com" });
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockRejectedValue(new Error("stripe down"));
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith(
      "row-1",
      expect.objectContaining({ customerEmail: "kept@example.com", currentPeriodEnd: "2026-01-01T00:00:00.000Z" }),
    );
  });

  it("writes the authoritative provider state when a stale event arrives after cancellation", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "sub@example.com", status: "active" });
    // The event payload still says active, but the provider now reports the subscription canceled.
    retrieveSubscription.mockResolvedValue(stripeSubscription({ status: "canceled" }));
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "sub@example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription({ status: "active" })));
    expect(updateSubscription).toHaveBeenCalledWith("row-1", expect.objectContaining({ status: "canceled" }));
  });

  it("uses the retrieved subscription's period and status, not the event payload's", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "sub@example.com" });
    retrieveSubscription.mockResolvedValue(
      stripeSubscription({
        status: "past_due",
        items: { data: [{ price: { id: "price_1" }, current_period_end: NEXT_PERIOD_END }] },
      }),
    );
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "sub@example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith(
      "row-1",
      expect.objectContaining({ status: "past_due", currentPeriodEnd: "2026-02-01T00:00:00.000Z" }),
    );
  });

  it("selects the entitlement-bearing item when a subscription has multiple items", async () => {
    vi.stubEnv("STRIPE_SUBSCRIPTION_PRICE_ID", "price_ent");
    getSubscriptionByStripeId.mockResolvedValue(undefined);
    retrieveSubscription.mockResolvedValue(
      stripeSubscription({
        items: {
          data: [
            { price: { id: "price_other" }, current_period_end: PERIOD_END },
            { price: { id: "price_ent" }, current_period_end: NEXT_PERIOD_END },
          ],
        },
      }),
    );
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "sub@example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    expect(createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ priceId: "price_ent", currentPeriodEnd: "2026-02-01T00:00:00.000Z" }),
    );
  });

  it("never resurrects a canceled subscription from a late or racing delivery", async () => {
    getSubscriptionByStripeId.mockResolvedValue({ id: "row-1", customerEmail: "sub@example.com", status: "canceled" });
    retrieveSubscription.mockResolvedValue(stripeSubscription({ status: "active" }));
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).not.toHaveBeenCalled();
    expect(createSubscription).not.toHaveBeenCalled();
  });

  it("does not move the paid-through date backwards on a racing delivery", async () => {
    getSubscriptionByStripeId.mockResolvedValue({
      id: "row-1",
      customerEmail: "sub@example.com",
      status: "active",
      currentPeriodEnd: "2026-02-01T00:00:00.000Z",
    });
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "sub@example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()));
    expect(updateSubscription).toHaveBeenCalledWith(
      "row-1",
      expect.objectContaining({ currentPeriodEnd: "2026-02-01T00:00:00.000Z" }),
    );
  });

  it("is idempotent across duplicate deliveries: create once, then update", async () => {
    retrieveSubscription.mockResolvedValue(stripeSubscription());
    retrieveCustomer.mockResolvedValue({ id: "cus_123", object: "customer", email: "sub@example.com" });
    getSubscriptionByStripeId.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "row-1", customerEmail: "sub@example.com" });
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    await handleEvent(subscriptionEvent("customer.subscription.created", stripeSubscription()));
    expect(createSubscription).toHaveBeenCalledTimes(1);
    expect(updateSubscription).toHaveBeenCalledTimes(1);
    expect(updateSubscription).toHaveBeenCalledWith("row-1", expect.objectContaining({ status: "active" }));
  });

  it("rejects when the authoritative subscription retrieve fails so Stripe retries", async () => {
    retrieveSubscription.mockRejectedValue(new Error("stripe unavailable"));
    const { handleEvent } = await import("@/lib/stripe/webhook");
    await expect(handleEvent(subscriptionEvent("customer.subscription.updated", stripeSubscription()))).rejects.toThrow("stripe unavailable");
    expect(createSubscription).not.toHaveBeenCalled();
    expect(updateSubscription).not.toHaveBeenCalled();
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
