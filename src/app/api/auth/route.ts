import { NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "crypto";
import { z } from "zod";
import { signAdminToken, getAdminPassword, COOKIE_NAME } from "@/lib/auth";

const MAX_LOGIN_BODY_BYTES = 4096;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const MAX_TRACKED_CLIENTS = 5000;

const loginSchema = z.object({ password: z.string().min(1).max(1024) }).strict();

// Best-effort in-process throttle keyed by client IP. Serverless and multi-instance
// deployments must also enforce a login-attempt limit at the edge (Vercel Firewall or the
// reverse proxy in front of the app); this map only covers the instance that handled the
// request.
const attempts = new Map<string, { count: number; resetAt: number }>();

function clientKey(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const ip = forwarded?.split(",")[0]?.trim() || req.headers.get("x-real-ip")?.trim() || "unknown";
  return ip;
}

function pruneExpired(now: number) {
  for (const [key, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(key);
  }
}

function checkLimit(key: string, now: number): { allowed: boolean; retryAfterSeconds?: number } {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) return { allowed: true };
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true };
}

function recordFailure(key: string, now: number) {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    if (attempts.size >= MAX_TRACKED_CLIENTS) pruneExpired(now);
    if (attempts.size >= MAX_TRACKED_CLIENTS) {
      const oldest = attempts.keys().next().value;
      if (oldest !== undefined) attempts.delete(oldest);
    }
    attempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

function clearFailures(key: string) {
  attempts.delete(key);
}

function passwordsMatch(candidate: string, expected: string): boolean {
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

async function readBoundedBody(req: NextRequest, maxBytes: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length > maxBytes) return null;
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function POST(req: NextRequest) {
  const now = Date.now();
  const key = clientKey(req);
  const limit = checkLimit(key, now);
  if (!limit.allowed) {
    const res = NextResponse.json({ error: "Too many login attempts. Try again later." }, { status: 429 });
    res.headers.set("Retry-After", String(limit.retryAfterSeconds ?? 60));
    return res;
  }
  const raw = await readBoundedBody(req, MAX_LOGIN_BODY_BYTES);
  if (raw === null) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = loginSchema.safeParse(parsedJson);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  if (!passwordsMatch(parsed.data.password, getAdminPassword())) {
    recordFailure(key, now);
    console.warn(`[auth] failed admin login attempt from ${key}`);
    return NextResponse.json({ error: "Invalid password" }, { status: 401 });
  }
  clearFailures(key);
  const token = await signAdminToken();
  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7,
    path: "/",
  });
  return res;
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(COOKIE_NAME);
  return res;
}
