import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// The admin session cookie must carry the Secure attribute in production so it is never sent
// over a plain-HTTP connection.

beforeEach(() => {
  process.env.ADMIN_PASSWORD = "test-password";
  process.env.ADMIN_SECRET = "a-totally-different-admin-secret-value-here!!";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function loginReq(password: string) {
  return new NextRequest("http://localhost/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

describe("POST /api/auth", () => {
  it("sets the admin cookie with Secure in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(loginReq("test-password"));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("admin_token=");
    expect(setCookie).toMatch(/;\s*Secure/i);
  });

  it("rejects a wrong password without setting a cookie", async () => {
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(loginReq("wrong"));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
