import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// End-to-end session lifecycle: a normal login mints a token the verifier accepts, logout
// clears the cookie, and a token minted under the old contract (no issuer/audience/iat) is
// rejected so the holder has to sign in again.

beforeEach(() => {
  process.env.ADMIN_SECRET = "a-totally-different-admin-secret-value-here!!";
  process.env.ADMIN_PASSWORD = "correct-horse-battery-staple";
});

function loginReq(password: string) {
  return new NextRequest("http://localhost/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

describe("admin session lifecycle", () => {
  it("login mints a cookie token that verifies, and logout clears it", async () => {
    const { POST, DELETE } = await import("@/app/api/auth/route");
    const { verifyAdminToken, COOKIE_NAME } = await import("@/lib/auth");

    const loginRes = await POST(loginReq("correct-horse-battery-staple"));
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${COOKIE_NAME}=`);
    const token = setCookie.split(";")[0].split("=").slice(1).join("=");
    expect(await verifyAdminToken(token)).toBe(true);

    const logoutRes = await DELETE();
    expect(logoutRes.status).toBe(200);
    const cleared = logoutRes.headers.get("set-cookie") ?? "";
    expect(cleared).toContain(`${COOKIE_NAME}=;`);
    expect(cleared.toLowerCase()).toMatch(/max-age=0|expires=thu, 01 jan 1970/);
  });

  it("rejects an old-session token and accepts a fresh login", async () => {
    const { SignJWT } = await import("jose");
    const { verifyAdminToken } = await import("@/lib/auth");
    const { POST } = await import("@/app/api/auth/route");

    const oldToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(process.env.ADMIN_SECRET));
    expect(await verifyAdminToken(oldToken)).toBe(false);

    const loginRes = await POST(loginReq("correct-horse-battery-staple"));
    const token = (loginRes.headers.get("set-cookie") ?? "").split(";")[0].split("=").slice(1).join("=");
    expect(await verifyAdminToken(token)).toBe(true);
  });
});
