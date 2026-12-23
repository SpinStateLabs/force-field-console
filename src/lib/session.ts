// Force-Field Console - browser sessions (C-W2-21a).
//
// SERVER-SIDE sessions (ADR-0159 I3 "revokes every other session", I8 host-only cookie, I10 revocation). The cookie
// `__Host-ff_session` carries an opaque random id; the store holds sha256(id) -> record. A session is revocable at
// once by deleting its record, and every session of an account can be ended by raising the account's session floor.
// This replaces the stateless HS256 JWT and its documented "cannot revoke" limit.
//
// CSRF: each record holds a random token; a state-changing request (not GET/HEAD/OPTIONS) must carry it in the
// `x-csrf-token` header (constant-time compare). A request without it is refused.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { portalStore } from "./store";
import { activeClaim, subjectHash } from "./claimstate";
import { isUnreadable, type RevocationFeed } from "./claimaudit";
import { SESSION_COOKIE, cookieValues, hostCookie, clearHostCookie } from "./cookies";

export const SESSION_TTL_S = 604800; // 7 days, as the JWT it replaces
export const CSRF_HEADER = "x-csrf-token";

export type SessionVia = "legacy_password" | "oidc";
export type SessionRecord = {
  user_id: string;
  via: SessionVia;
  created_at: string;
  expires_at: string;
  csrf: string;
  /** Present for via "oidc": the issuer and subject hash the session was created for. */
  issuer?: string;
  /** subjectHash(issuer, subject): the raw subject is never stored (round 5). */
  subject_hash?: string;
};

export const sessionKey = (sid: string) => "sessions/" + createHash("sha256").update(sid).digest("hex");
const indexKey = (userId: string, sid: string) => "sessions-by-user/" + userId + "/" + createHash("sha256").update(sid).digest("hex");
export const floorKey = (userId: string) => "session_floor/" + userId;

/** Create a session; returns the opaque id (the cookie value). */
export async function issueSession(
  userId: string,
  opts: { via?: SessionVia; issuer?: string; subject?: string; now?: Date } = {},
): Promise<string> {
  let now = opts.now ?? new Date();
  // The floor is exclusive: a session made at or before it is dead, so a session issued after a revocation is dated
  // strictly after it, even inside the same millisecond.
  const floor = (await (await portalStore()).get(floorKey(userId), { type: "json" })) as { valid_after?: string } | null;
  const floorMs = floor?.valid_after ? new Date(floor.valid_after).getTime() : NaN;
  if (Number.isFinite(floorMs) && now.getTime() <= floorMs) now = new Date(floorMs + 1);
  const sid = randomBytes(32).toString("base64url");
  const rec: SessionRecord = {
    user_id: userId,
    via: opts.via ?? "legacy_password",
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SESSION_TTL_S * 1000).toISOString(),
    csrf: randomBytes(32).toString("base64url"),
    ...(opts.issuer ? { issuer: opts.issuer, ...(opts.subject !== undefined ? { subject_hash: subjectHash(opts.issuer, opts.subject) } : {}) } : {}),
  };
  const store = await portalStore();
  await store.setJSON(sessionKey(sid), rec);
  await store.setJSON(indexKey(userId, sid), { at: rec.created_at });
  return sid;
}

export type SessionCheck =
  | { ok: true; userId: string; sid: string; record: SessionRecord }
  | { ok: false; reason: "no_cookie" | "ambiguous_cookie" | "unknown" | "expired" | "revoked" | "claimed" | "claim_state_unreadable" | "csrf" };

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/** Resolve a request to its session. Fails closed on any doubt. */
export async function checkSession(req: Request, now: Date = new Date(), feed?: RevocationFeed): Promise<SessionCheck> {
  const values = cookieValues(req.headers.get("cookie"), SESSION_COOKIE);
  if (values.length === 0 || !values[0]) return { ok: false, reason: "no_cookie" };
  // Two cookies of this name cannot both be ours (a sibling host planting one): refuse the request.
  if (values.length > 1) return { ok: false, reason: "ambiguous_cookie" };
  const sid = values[0];
  const store = await portalStore();
  const rec = (await store.get(sessionKey(sid), { type: "json" })) as SessionRecord | null;
  if (!rec || typeof rec.user_id !== "string") return { ok: false, reason: "unknown" };
  if (!(new Date(rec.expires_at).getTime() > now.getTime())) return { ok: false, reason: "expired" };
  // Account-wide revocation (claim): a session created before the floor is dead even if its record survived.
  const floor = (await store.get(floorKey(rec.user_id), { type: "json" })) as { valid_after?: string } | null;
  if (floor?.valid_after && new Date(rec.created_at).getTime() <= new Date(floor.valid_after).getTime()) {
    return { ok: false, reason: "revoked" };
  }
  // A legacy password session ends the moment its account has an active claim (pending or done): one made in the
  // pending window must not survive the claim (fix round F1).
  // An unreadable marker is an active claim too.
  if (rec.via === "legacy_password") {
    const claim = await activeClaim(rec.user_id, now, feed);
    if (claim) return { ok: false, reason: isUnreadable(claim) ? "claim_state_unreadable" : "claimed" };
  }
  if (!SAFE.has(req.method.toUpperCase())) {
    const sent = req.headers.get(CSRF_HEADER) ?? "";
    const a = Buffer.from(sent);
    const b = Buffer.from(rec.csrf);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "csrf" };
  }
  return { ok: true, userId: rec.user_id, sid, record: rec };
}

/** The user id of the request's session, or null on ANY failure (including a missing CSRF token on a write). */
export async function readSession(req: Request): Promise<string | null> {
  const c = await checkSession(req);
  return c.ok ? c.userId : null;
}

/** The CSRF token of a session id (for the response that hands it to the page). */
export async function csrfFor(sid: string): Promise<string | null> {
  const rec = (await (await portalStore()).get(sessionKey(sid), { type: "json" })) as SessionRecord | null;
  return rec?.csrf ?? null;
}

export async function revokeSession(sid: string): Promise<void> {
  const store = await portalStore();
  const rec = (await store.get(sessionKey(sid), { type: "json" })) as SessionRecord | null;
  await store.delete(sessionKey(sid));
  if (rec) await store.delete(indexKey(rec.user_id, sid));
}

/**
 * Set the account's session floor to max(stored floor, now): the floor never moves backwards (a later call with an
 * earlier `now`, or a skewed clock, must not revive a session). A stored value that is absent or unreadable counts as
 * no floor. A store error throws (callers treat that as a failed revocation: fail closed). Read-then-write, not a
 * compare-and-set: every claim-path caller holds the account's lock, so two raises of one account do not interleave;
 * an unlocked caller racing another could still lower the floor by the gap between the read and the write.
 */
async function raiseFloor(userId: string, now: Date): Promise<void> {
  const store = await portalStore();
  const cur = (await store.get(floorKey(userId), { type: "json" })) as { valid_after?: string } | null;
  const stored = new Date(cur?.valid_after ?? NaN).getTime();
  if (Number.isFinite(stored) && stored >= now.getTime()) return; // already at or past `now`: never lower it
  await store.setJSON(floorKey(userId), { valid_after: now.toISOString() });
}

/** End every session of an account: raise the floor, then delete the records. Returns how many were deleted. */
export async function revokeAllSessions(userId: string, now: Date = new Date()): Promise<number> {
  const store = await portalStore();
  await raiseFloor(userId, now);
  const { blobs } = await store.list({ prefix: "sessions-by-user/" + userId + "/" });
  for (const b of blobs) {
    const h = b.key.slice(b.key.lastIndexOf("/") + 1);
    await store.delete("sessions/" + h);
    await store.delete(b.key);
  }
  return blobs.length;
}

export function sessionCookie(sid: string): string {
  return hostCookie(SESSION_COOKIE, sid, SESSION_TTL_S);
}

export function clearSessionCookie(): string {
  return clearHostCookie(SESSION_COOKIE);
}
