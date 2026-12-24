import { describe, it, expect, vi, beforeEach } from "vitest";

// Admin session tokens must only be accepted for admin sessions. Reader (subscriber) tokens
// are signed with the same secret when ENTITLEMENT_SECRET is unset, so the admin verifier
// must require its own audience, issuer, algorithm, and bounded lifetime instead of
// accepting any valid signature.

const getActiveSubscriptionByEmail = vi.fn();
vi.mock("@/lib/db", () => ({
  getActiveSubscriptionByEmail: (e: string) => getActiveSubscriptionByEmail(e),
}));

const SECRET_VALUE = "a-totally-different-admin-secret-value-here!!";

beforeEach(() => {
  process.env.ADMIN_SECRET = SECRET_VALUE;
  delete process.env.ENTITLEMENT_SECRET;
});

async function signCustom(claims: Record<string, unknown>, opts: { alg?: string; exp?: number | string; iat?: number | string; iss?: string; aud?: string; secret?: string } = {}) {
  const { SignJWT } = await import("jose");
  const secret = new TextEncoder().encode(opts.secret ?? SECRET_VALUE);
  let jwt = new SignJWT(claims).setProtectedHeader({ alg: opts.alg ?? "HS256" });
  if (opts.iss !== undefined) jwt = jwt.setIssuer(opts.iss);
  if (opts.aud !== undefined) jwt = jwt.setAudience(opts.aud);
  if (opts.iat !== undefined) jwt = jwt.setIssuedAt(opts.iat);
  if (opts.exp !== undefined) jwt = jwt.setExpirationTime(opts.exp);
  return jwt.sign(secret);
}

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

  it("rejects an old-format token with no audience or issuer", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const bare = await signCustom({ role: "admin" }, { exp: "7d" });
    expect(await verifyAdminToken(bare)).toBe(false);
  });

  it("rejects a token signed with the wrong secret", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const forged = await signCustom(
      { role: "admin" },
      { iss: "tanho-admin", aud: "admin", iat: Math.floor(Date.now() / 1000), exp: "7d", secret: "some-other-secret-value-that-is-long-enough" },
    );
    expect(await verifyAdminToken(forged)).toBe(false);
  });

  it("rejects an expired token", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const expired = await signCustom(
      { role: "admin" },
      { iss: "tanho-admin", aud: "admin", iat: now - 1000, exp: now - 10 },
    );
    expect(await verifyAdminToken(expired)).toBe(false);
  });

  it("rejects a token missing required claims", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: "tanho-admin", aud: "admin", iat: now, exp: now + 3600 };
    const missingExp = await signCustom({ role: "admin" }, { iss: base.iss, aud: base.aud, iat: base.iat });
    const missingIat = await signCustom({ role: "admin" }, { iss: base.iss, aud: base.aud, exp: base.exp });
    const missingIss = await signCustom({ role: "admin" }, { aud: base.aud, iat: base.iat, exp: base.exp });
    const missingAud = await signCustom({ role: "admin" }, { iss: base.iss, iat: base.iat, exp: base.exp });
    expect(await verifyAdminToken(missingExp)).toBe(false);
    expect(await verifyAdminToken(missingIat)).toBe(false);
    expect(await verifyAdminToken(missingIss)).toBe(false);
    expect(await verifyAdminToken(missingAud)).toBe(false);
  });

  it("rejects a token minted with a lifetime longer than the session cap", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const longLived = await signCustom(
      { role: "admin" },
      { iss: "tanho-admin", aud: "admin", iat: now, exp: now + 30 * 24 * 60 * 60 },
    );
    expect(await verifyAdminToken(longLived)).toBe(false);
  });

  it("rejects a token older than the session cap even with a future expiry", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const stale = await signCustom(
      { role: "admin" },
      { iss: "tanho-admin", aud: "admin", iat: now - 8 * 24 * 60 * 60, exp: now + 3600 },
    );
    expect(await verifyAdminToken(stale)).toBe(false);
  });

  it("rejects a token signed with a different algorithm", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const hs512 = await signCustom(
      { role: "admin" },
      { alg: "HS512", iss: "tanho-admin", aud: "admin", iat: now, exp: now + 3600 },
    );
    expect(await verifyAdminToken(hs512)).toBe(false);
  });

  it("rejects a validly signed token whose role is not admin", async () => {
    const { verifyAdminToken } = await import("@/lib/auth");
    const now = Math.floor(Date.now() / 1000);
    const readerRole = await signCustom(
      { role: "reader" },
      { iss: "tanho-admin", aud: "admin", iat: now, exp: now + 3600 },
    );
    expect(await verifyAdminToken(readerRole)).toBe(false);
  });
});
