// Force-Field Console - claim of a legacy account (C-W2-21a; ADR-0159 I3 (b), I2a, I2b, I10).
//
// A legacy account is re-claimed, never imported and never matched by address (I2a, I2b). While the legacy login
// exists the proof is BOTH a live legacy password session AND a live `ff_live_` key of the SAME account, in one
// browser flow (I3 (b)); the account is then bound to the OIDC `(issuer, subject)` and every OTHER key and every
// session of it is revoked (I3, last sentence). A claim of an account that has per-estate secrets derived for it is
// refused and stays on the legacy login until C-W2-21b rotates them (fail closed: completing it here would revoke
// keys while the derived estate secrets stay valid).
//
// State: `claims/<user_id>` marker (create-only: the account-level atomic claim; status pending|done, bound to ONE
// subject; src/lib/claimstate.ts) and `identity/<sha256(iss \n sub)>` -> { user_id } (create-only: a subject holds one
// seat). While a marker is active (done, or pending and unexpired) the account has no legacy sign-in and no legacy
// session is honoured. A pending claim is finished by the SAME subject signing in again (resumeClaim); it lapses after
// CLAIM_PENDING_TTL_S, with an audit event, and the account can then be claimed afresh.

import { keyHash, lookupKeyByHash } from "./keys";
import { getUserById, saveUser } from "./users";
import { getEstate, RELEASED_ESTATES_PREFIX } from "./estates";
import { withUserLock } from "./locks";
import { portalStore } from "./store";
import { checkSession, revokeAllSessions } from "./session";
import { sha256hex, subjectShapeOk } from "./oidc";
import { claimKey, claimPendingTtlS, getClaim, activeClaim, pendingExpired, type ClaimMarker } from "./claimstate";

export { claimKey, getClaim, type ClaimMarker };

export type ClaimRefusal =
  | "no_password_session"
  | "key_unknown"
  | "key_revoked"
  | "key_other_account"
  | "already_claimed"
  | "subject_has_seat"
  | "subject_shape_invalid"
  | "estate_secrets"
  | "too_many_attempts"
  | "revocation_feed_failed"
  | "open_value_unset";

export const identityKey = (iss: string, sub: string) => "identity/" + sha256hex(iss + "\n" + sub);

/**
 * True when per-estate secrets are (or may have been) derived for this account: an estate record exists in ANY state
 * (the secret is a pure function of the app name, which is a function of the user id, and is pushed at
 * set_base_secrets), or a released-estate audit copy exists (the Fly app may outlive the record). Fail closed.
 */
export async function hasEstateSecrets(userId: string): Promise<boolean> {
  if (await getEstate(userId)) return true;
  const { blobs } = await (await portalStore()).list({ prefix: RELEASED_ESTATES_PREFIX + userId + "/" });
  return blobs.length > 0;
}

/** The revocation feed (ADR-0159 I10) is the account plane's; the Console writes through this interface. */
export type RevocationEvent =
  | { type: "claim"; account: string; issuer: string; subject: string; revoked_keys: string[]; at: string }
  | { type: "claim_expired"; account: string; issuer: string; subject_hash: string; started_at: string; expired_at: string; at: string };
export interface RevocationFeed {
  emit(event: RevocationEvent): Promise<void>;
}

/**
 * STUB (owed: the account plane's signed, sequenced feed and its transport, C-W2-16). Appends the event to a local
 * outbox the producer will drain; it is NOT signed and NOT sequenced, so no other app can act on it yet.
 */
export class OutboxRevocationFeed implements RevocationFeed {
  async emit(event: RevocationEvent): Promise<void> {
    await (await portalStore()).setJSON("revocation_outbox/" + event.at.replace(/[^0-9A-Za-z]/g, "") + "-" + event.type + "-" + sha256hex(event.account).slice(0, 12), event);
  }
}

export type Checked = { ok: true; userId: string; keyHash: string; sessionHash: string } | { ok: false; code: ClaimRefusal };
const no = (code: ClaimRefusal): { ok: false; code: ClaimRefusal } => ({ ok: false, code });

/** The plaintext key as the person types it: only its hash is kept from here on. */
export function proofKeyHash(apiKey: unknown): string | null {
  return typeof apiKey === "string" && /^ff_live_[0-9a-f]{40}$/.test(apiKey) ? keyHash(apiKey) : null;
}

/**
 * The proof checks, shared by the start of a claim and its completion (re-run there: the proof must still hold).
 * An account with an active marker (done, or pending and unexpired) is "already claimed": no legacy session of it
 * exists any more (src/lib/session.ts), and a second claim never starts over a pending one.
 */
export async function checkProof(sessionReq: Request, hash: string | null, now: Date = new Date()): Promise<Checked> {
  if (claimPendingTtlS() === null) return no("open_value_unset");
  const s = await checkSession(sessionReq, now);
  // I3 (b): the LEGACY password session. An OIDC session is not that proof.
  if (!s.ok) return no(s.reason === "claimed" ? "already_claimed" : "no_password_session");
  if (s.record.via !== "legacy_password") return no("no_password_session");
  if (!hash) return no("key_unknown");
  const found = await lookupKeyByHash(hash);
  if (!found) return no("key_unknown");
  if (found.ref.revoked) return no("key_revoked");
  if (found.user.id !== s.userId) return no("key_other_account");
  if (found.user.keys.find((k) => k.hash === hash)?.revoked) return no("key_revoked");
  if (await activeClaim(s.userId, now)) return no("already_claimed");
  if (await hasEstateSecrets(s.userId)) return no("estate_secrets");
  return { ok: true, userId: s.userId, keyHash: hash, sessionHash: sha256hex(s.sid) };
}

export type ClaimResult = { ok: true; userId: string; revoked_keys: number } | { ok: false; code: ClaimRefusal };

/**
 * Inside the account lock: if the account's pending claim has lapsed, write the audit event and clear it (marker and
 * the subject's seat row), so the account can be claimed afresh. False when the audit event could not be written (the
 * marker is then kept: fail closed).
 */
async function expireIfDue(userId: string, feed: RevocationFeed, now: Date): Promise<boolean> {
  const store = await portalStore();
  const m = await getClaim(userId);
  if (!m || !pendingExpired(m, now)) return true;
  const evt = { type: "claim_expired" as const, account: userId, issuer: m.issuer, subject_hash: sha256hex(m.subject), started_at: m.at, expired_at: m.expires_at ?? "none", at: now.toISOString() };
  try {
    await feed.emit(evt);
  } catch {
    return false;
  }
  console.error("AUDIT claim_expired", JSON.stringify({ account: userId, subject_hash: evt.subject_hash, started_at: evt.started_at, expired_at: evt.expired_at, at: evt.at }));
  const idKey = identityKey(m.issuer, m.subject);
  const held = (await store.get(idKey, { type: "json" })) as { user_id?: string } | null;
  if (held?.user_id === userId) await store.delete(idKey);
  await store.delete(claimKey(userId));
  return true;
}

/**
 * The steps after the marker exists, inside the account lock: the subject's seat row, then every session, then every
 * key but the proving one (from a fresh read, by the owner field of every `keys/*` record), then the event, then
 * `done`. A failure leaves the marker pending; the same subject finishes it by signing in again (resumeClaim).
 */
async function finalize(userId: string, issuer: string, subject: string, proofKey: string, feed: RevocationFeed, now: Date, first: boolean): Promise<ClaimResult> {
  const store = await portalStore();
  // I2b: the subject holds ONE seat; create-only.
  const idKey = identityKey(issuer, subject);
  if (!(await store.setJSONIfNew(idKey, { user_id: userId }))) {
    const held = (await store.get(idKey, { type: "json" })) as { user_id?: string } | null;
    if (held?.user_id !== userId) {
      if (first) await store.delete(claimKey(userId)); // nothing else was done yet: release the marker
      return no("subject_has_seat");
    }
  }
  // I3: every session first (the floor makes any survivor dead), then the keys.
  await revokeAllSessions(userId, now);
  const revoked: string[] = [];
  const owned = await store.list({ prefix: "keys/" });
  for (const b of owned.blobs) {
    const rec = (await store.get(b.key, { type: "json" })) as any;
    if (!rec || rec.user_id !== userId) continue;
    const hash = b.key.slice("keys/".length);
    if (hash === proofKey) continue;
    if (!rec.revoked) {
      rec.revoked = true;
      await store.setJSON(b.key, rec);
      revoked.push(hash);
    }
  }
  // The user record mirrors it (read fresh; saveUser never rolls a revoked flag back). A key owned but missing from the
  // list is added, revoked.
  const fresh = await getUserById(userId);
  if (fresh) {
    for (const k of fresh.keys) if (k.hash !== proofKey) k.revoked = true;
    for (const b of owned.blobs) {
      const hash = b.key.slice("keys/".length);
      if (hash === proofKey || fresh.keys.some((k) => k.hash === hash)) continue;
      const rec = (await store.get(b.key, { type: "json" })) as any;
      if (rec?.user_id === userId) fresh.keys.push({ hash, label: rec.label, prefix: rec.prefix, created_at: rec.created_at, revoked: true });
    }
    await saveUser(fresh);
  }
  // I10: the event first; if it cannot be written the claim stays pending (not done) and is refused.
  try {
    await feed.emit({ type: "claim", account: userId, issuer, subject, revoked_keys: revoked, at: now.toISOString() });
  } catch {
    return no("revocation_feed_failed");
  }
  await store.setJSON(claimKey(userId), { issuer, subject, status: "done", proof_key: proofKey, at: now.toISOString() } satisfies ClaimMarker);
  return { ok: true, userId, revoked_keys: revoked.length };
}

/**
 * Complete a claim: the proof (re-checked), then, under the account's lock, the marker and `finalize`. `bind` is what
 * the start of the flow recorded: the callback must see the same account, key and session.
 */
export async function completeClaim(
  sessionReq: Request,
  bind: { user_id: string; key_hash: string; session_hash: string },
  issuer: string,
  subject: string,
  feed: RevocationFeed = new OutboxRevocationFeed(),
  now: Date = new Date(),
): Promise<ClaimResult> {
  const ttl = claimPendingTtlS();
  if (ttl === null) return no("open_value_unset");
  if (!subjectShapeOk(subject)) return no("subject_shape_invalid");
  const proof = await checkProof(sessionReq, bind.key_hash, now);
  if (!proof.ok) return proof;
  if (proof.userId !== bind.user_id || proof.sessionHash !== bind.session_hash) return no("no_password_session");
  const userId = proof.userId;
  return withUserLock(userId, async () => {
    if (!(await expireIfDue(userId, feed, now))) return no("revocation_feed_failed");
    const user = await getUserById(userId);
    if (!user) return no("key_unknown");
    // Re-check under the lock: the session, the key and the estate state may have changed since the proof was read.
    const again = await checkProof(sessionReq, bind.key_hash, now);
    if (!again.ok) return again;
    const marker: ClaimMarker = { issuer, subject, status: "pending", proof_key: proof.keyHash, at: now.toISOString(), expires_at: new Date(now.getTime() + ttl * 1000).toISOString() };
    if (!(await (await portalStore()).setJSONIfNew(claimKey(userId), marker))) return no("already_claimed");
    return finalize(userId, issuer, subject, proof.keyHash, feed, now, true);
  });
}

/**
 * Finish a PENDING claim: the same (issuer, subject) signed in again. The proof (password session and key) was read
 * before the marker was written; nothing legacy exists now to re-prove, and the subject itself has just been verified
 * by the identity provider. Returns null when this subject has no live pending claim (the caller then treats the
 * sign-in as an ordinary one).
 */
export async function resumeClaim(issuer: string, subject: string, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<ClaimResult | null> {
  if (claimPendingTtlS() === null) return no("open_value_unset");
  const store = await portalStore();
  const id = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
  if (!id?.user_id) return null;
  const userId = id.user_id;
  return withUserLock(userId, async () => {
    if (!(await expireIfDue(userId, feed, now))) return no("revocation_feed_failed");
    const m = await getClaim(userId);
    if (!m || m.status !== "pending" || m.issuer !== issuer || m.subject !== subject) return null;
    return finalize(userId, issuer, subject, m.proof_key, feed, now, false);
  });
}

/** Seat lookup for an OIDC sign-in with no claim intent: the account bound to (issuer, subject), done claims only. */
export async function seatFor(issuer: string, subject: string): Promise<string | null> {
  const store = await portalStore();
  const id = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
  if (!id?.user_id) return null;
  const c = await getClaim(id.user_id);
  return c && c.status === "done" && c.issuer === issuer && c.subject === subject ? id.user_id : null;
}
