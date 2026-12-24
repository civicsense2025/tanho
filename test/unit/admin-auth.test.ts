import { describe, it, expect, vi, beforeEach } from "vitest";

// Admin session tokens must only be accepted for admin sessions. Reader (subscriber) tokens
// are signed with the same secret when ENTITLEMENT_SECRET is unset, so the admin verifier
// must require its own audience instead of accepting any valid signature.

const getActiveSubscriptionByEmail = vi.fn();
vi.mock("@/lib/db", () => ({
  getActiveSubscriptionByEmail: (e: string) => getActiveSubscriptionByEmail(e),
}));

beforeEach(() => {
  process.env.ADMIN_SECRET = "a-totally-different-admin-secret-value-here!!";
  delete process.env.ENTITLEMENT_SECRET;
});

describe("admin token verification", () => {
  it("accepts a token minted by signAdminToken", async () => {
    const { signAdminToken, verifyAdminToken } = await import("@/lib/auth");
    const token = await signAdminToken();
    expect(await verifyAdminToken(token)).toBe(true);
  });

  it("rejects a reader (subscriber) token signed with the same secret", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const { signSubscriberToken } = await import("@/lib/stripe/entitlement");
    const readerToken = await signSubscriberToken("reader@example.com");
    expect(await verifyAdminToken(readerToken)).toBe(false);
  });

  it("rejects a token with no audience", async () => {
    const { SignJWT } = await import("jose");
    const { verifyAdminToken } = await import("@/lib/auth");
    const secret = new TextEncoder().encode(process.env.ADMIN_SECRET);
    const bare = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("7d")
      .sign(secret);
    expect(await verifyAdminToken(bare)).toBe(false);
  });

  it("rejects a token signed with the wrong secret", async () => {
    const { SignJWT } = await import("jose");
    const { verifyAdminToken } = await import("@/lib/auth");
    const secret = new TextEncoder().encode("some-other-secret-value-that-is-long-enough");
    const forged = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "HS256" })
      .setAudience("admin")
      .setExpirationTime("7d")
      .sign(secret);
    expect(await verifyAdminToken(forged)).toBe(false);
  });
});
