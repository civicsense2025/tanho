import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// The admin login route must validate a bounded request body, throttle repeated failures,
// log failures without sensitive values, and set the session cookie Secure in production.

beforeEach(() => {
  process.env.ADMIN_PASSWORD = "test-password";
  process.env.ADMIN_SECRET = "a-totally-different-admin-secret-value-here!!";
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function loginReq(body: unknown, ip = nextIp()) {
  return new NextRequest("http://localhost/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

function rawLoginReq(body: string, ip = nextIp(), extraHeaders: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip, ...extraHeaders },
    body,
  });
}

describe("POST /api/auth", () => {
  it("sets the admin cookie with Secure in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(loginReq({ password: "test-password" }));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("admin_token=");
    expect(setCookie).toMatch(/;\s*Secure/i);
    expect(setCookie).toMatch(/;\s*HttpOnly/i);
  });

  it("does not mark the cookie Secure outside production", async () => {
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(loginReq({ password: "test-password" }));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("admin_token=");
    expect(setCookie).not.toMatch(/;\s*Secure/i);
  });

  it("rejects a wrong password without setting a cookie and logs no password", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(loginReq({ password: "wrong-secret-value" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("wrong-secret-value");
    expect(logged).not.toContain("test-password");
  });

  it("rejects malformed JSON with 400", async () => {
    const { POST } = await import("@/app/api/auth/route");
    const res = await POST(rawLoginReq("{not json"));
    expect(res.status).toBe(400);
  });

  it("rejects arrays, null, missing, and non-string passwords with 400", async () => {
    const { POST } = await import("@/app/api/auth/route");
    for (const body of [[], null, "text", 42, {}, { password: 123 }, { password: "" }, { password: "x".repeat(1025) }, { password: "test-password", extra: true }]) {
      const res = await POST(loginReq(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("rejects an oversized body with 413 before parsing", async () => {
    const { POST } = await import("@/app/api/auth/route");
    const huge = JSON.stringify({ password: "x".repeat(5000) });
    const res = await POST(rawLoginReq(huge));
    expect(res.status).toBe(413);
    const declared = await POST(rawLoginReq(JSON.stringify({ password: "test-password" }), nextIp(), { "content-length": "999999" }));
    expect(declared.status).toBe(413);
  });

  it("throttles repeated failed attempts per client and returns Retry-After", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { POST } = await import("@/app/api/auth/route");
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) {
      const res = await POST(loginReq({ password: "wrong" }, ip));
      expect(res.status).toBe(401);
    }
    const blocked = await POST(loginReq({ password: "test-password" }, ip));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    // A different client is unaffected.
    const other = await POST(loginReq({ password: "test-password" }, nextIp()));
    expect(other.status).toBe(200);
  });

  it("resets the failure counter after a successful login", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { POST } = await import("@/app/api/auth/route");
    const ip = nextIp();
    for (let i = 0; i < 9; i += 1) {
      expect((await POST(loginReq({ password: "wrong" }, ip))).status).toBe(401);
    }
    expect((await POST(loginReq({ password: "test-password" }, ip))).status).toBe(200);
    expect((await POST(loginReq({ password: "wrong" }, ip))).status).toBe(401);
  });
});

describe("DELETE /api/auth", () => {
  it("clears the admin cookie", async () => {
    const { DELETE } = await import("@/app/api/auth/route");
    const res = await DELETE();
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("admin_token=;");
    expect(setCookie.toLowerCase()).toMatch(/max-age=0|expires=thu, 01 jan 1970/);
  });
});
