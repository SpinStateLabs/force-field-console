// Force-Field Console — browser sessions.
//
// The __Host-ff_session cookie holds an HS256 JWT naming the account and a session id. The token alone is not enough: the
// session must also have a live record on the server (src/lib/account-sessions.ts), so it can be ended there.
// Seven days at most, one day without use.

import { SignJWT, jwtVerify } from "jose";
import { env } from "./store";
import { checkSession, createSession, endSessionRecord } from "./account-sessions";

const COOKIE_NAME = "__Host-ff_session"; // the prefix makes browsers require Secure, Path=/ and no Domain
const MAX_AGE_S = 604800; // 7 days

function secretKey(): Uint8Array {
  const secret = env("SESSION_SECRET");
  if (!secret) throw new Error("SESSION_SECRET is not set");
  return new TextEncoder().encode(secret);
}

/** `credVersion` is the one read with the password that was checked (verifyLogin); omitted, the current one. */
export async function issueSession(userId: string, credVersion?: number): Promise<string> {
  const key = secretKey();
  const sid = await createSession(userId, credVersion);
  return await new SignJWT({ sub: userId, sid })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(key);
}

/** The account and session id named by the request's cookie, when its token verifies. Throws or returns null otherwise. */
async function claimed(req: Request): Promise<{ userId: string; sid: string } | null> {
  const header = req.headers.get("cookie") ?? "";
  const pair = header
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith(COOKIE_NAME + "="));
  if (!pair) return null;
  const token = pair.slice(COOKIE_NAME.length + 1);
  if (!token) return null;
  const { payload } = await jwtVerify(token, secretKey(), { algorithms: ["HS256"] });
  return typeof payload.sub === "string" && typeof payload.sid === "string" ? { userId: payload.sub, sid: payload.sid } : null;
}

/**
 * The signed-in user id, or null on ANY failure — missing cookie, bad signature, expired token, no live session
 * record, unreadable store, unset secret.
 */
export async function readSession(req: Request): Promise<string | null> {
  try {
    const c = await claimed(req);
    return c && (await checkSession(c.userId, c.sid)) ? c.userId : null;
  } catch {
    return null;
  }
}

/** End the request's session on the server. A cookie that does not verify has nothing to end; a store error throws. */
export async function endSession(req: Request): Promise<void> {
  const c = await claimed(req).catch(() => null);
  if (c) await endSessionRecord(c.userId, c.sid);
}

export function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${MAX_AGE_S}`;
}

export function clearSessionCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
