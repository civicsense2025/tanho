import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";

const DEFAULT_SECRET = "change-me-in-production-please";
const DEFAULT_PASSWORD = "admin";

if (process.env.NODE_ENV === "production") {
  if (!process.env.ADMIN_SECRET) throw new Error("ADMIN_SECRET must be set in production — refusing to start with the insecure default signing secret.");
  if (!process.env.ADMIN_PASSWORD) throw new Error("ADMIN_PASSWORD must be set in production — refusing to start with the insecure default password.");
}

const SECRET = new TextEncoder().encode(process.env.ADMIN_SECRET || DEFAULT_SECRET);
const COOKIE = "admin_token";
const ADMIN_AUDIENCE = "admin";
const ADMIN_ISSUER = "tanho-admin";
const ADMIN_TOKEN_ALGORITHM = "HS256";
const ADMIN_TOKEN_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export async function signAdminToken(): Promise<string> {
  return new SignJWT({ role: "admin" })
    .setProtectedHeader({ alg: ADMIN_TOKEN_ALGORITHM })
    .setIssuer(ADMIN_ISSUER)
    .setAudience(ADMIN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ADMIN_TOKEN_MAX_AGE_SECONDS)
    .sign(SECRET);
}

export async function verifyAdminToken(token: string): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, SECRET, {
      algorithms: [ADMIN_TOKEN_ALGORITHM],
      issuer: ADMIN_ISSUER,
      audience: ADMIN_AUDIENCE,
      requiredClaims: ["exp", "iat", "iss", "aud"],
      maxTokenAge: ADMIN_TOKEN_MAX_AGE_SECONDS,
    });
    if (payload.role !== "admin") return false;
    // maxTokenAge bounds how old the token is; this also bounds the lifetime it was minted with.
    const { exp, iat } = payload;
    if (typeof exp !== "number" || typeof iat !== "number") return false;
    return exp > iat && exp - iat <= ADMIN_TOKEN_MAX_AGE_SECONDS;
  } catch {
    return false;
  }
}

export async function getAdminSession(): Promise<boolean> {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  if (!token) return false;
  return verifyAdminToken(token);
}

export function getAdminPassword(): string {
  return process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD;
}

export const COOKIE_NAME = COOKIE;
