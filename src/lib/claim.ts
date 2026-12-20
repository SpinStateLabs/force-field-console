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
import { claimKey, claimSubjectKey, claimPendingTtlS, getClaim, activeClaim, pendingExpired, subjectHash, type ClaimMarker } from "./claimstate";
import { randomUUID } from "node:crypto";
import { takeAttempt } from "./authlimit";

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
  | "open_value_unset"
  /** Internal only: a second subject tried an account whose first claimant is another. Answered as `key_unknown`. */
  | "claim_subject_locked";

export const identityKey = (iss: string, sub: string) => "identity/" + subjectHash(iss, sub);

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
  | { type: "claim"; account: string; issuer: string; subject_hash: string; revoked_keys: string[]; at: string }
  | { type: "claim_ended"; account: string; issuer: string; subject_hash: string; reason: "estate_secrets"; started_at: string; at: string }
  | { type: "claim_subject_recorded"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_not_recorded"; account: string; issuer: string; subject_hash: string; reason: "subject_has_seat"; at: string }
  | { type: "claim_refused"; account: string; issuer: string; subject_hash: string; reason: "subject_has_seat"; at: string }
  | { type: "claim_subject_record_lost"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_locked"; account: string; issuer: string; subject_hash: string; at: string }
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
    // A random suffix makes every key unique, and the write is create-only: two events of one type for one account in one
    // millisecond leave two records, and a record is never overwritten.
    const key = "revocation_outbox/" + event.at.replace(/[^0-9A-Za-z]/g, "") + "-" + event.type + "-" + sha256hex(event.account).slice(0, 12) + "-" + randomUUID();
    if (!(await (await portalStore()).setJSONIfNew(key, event))) throw new Error("outbox record exists");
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
export async function checkProof(sessionReq: Request, hash: string | null, now: Date = new Date(), subject?: { issuer: string; subject: string }): Promise<Checked> {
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
  // N2: only the first subject to open a claim on this account may claim it, pending or lapsed.
  if (subject && (await lockedAgainst(s.userId, subject.issuer, subject.subject))) return no("claim_subject_locked");
  if (await hasEstateSecrets(s.userId)) return no("estate_secrets");
  return { ok: true, userId: s.userId, keyHash: hash, sessionHash: sha256hex(s.sid) };
}

/**
 * True when the account's first claimant is a different subject: the durable `claim_subject` record (survives expiry),
 * OR, when that record is missing (a store error cut the claim before it was written), the marker itself, which names
 * the subject that opened the claim (round 5, F-R5-1: the marker binds N2 too).
 */
async function lockedAgainst(userId: string, issuer: string, subject: string): Promise<boolean> {
  const h = subjectHash(issuer, subject);
  const rec = (await (await portalStore()).get(claimSubjectKey(userId), { type: "json" })) as { subject_hash?: string } | null;
  if (rec && rec.subject_hash !== h) return true;
  const m = await getClaim(userId);
  return !!m && (m.subject_hash !== h || m.issuer !== issuer);
}

/**
 * Make sure the first-claimant record exists for this subject hash, create-only, under the lock. The `claim_subject_recorded`
 * event is written BEFORE the record; if it cannot be, nothing is written ("feed_failed"). A record naming another
 * subject is "locked". Every path that consumes a marker calls this first (F-R5-1).
 */
async function ensureSubjectRecord(userId: string, issuer: string, hash: string, feed: RevocationFeed, now: Date): Promise<"ok" | "locked" | "feed_failed" | "has_seat"> {
  const store = await portalStore();
  const read = async () => (await store.get(claimSubjectKey(userId), { type: "json" })) as { subject_hash?: string } | null;
  const rec = await read();
  if (rec) return rec.subject_hash === hash ? "ok" : "locked";
  // RT6-4 (defence in depth; the claim is refused before the marker when the seat is elsewhere): a subject whose seat row
  // points at ANOTHER account never becomes this account's first claimant.
  const seat = (await store.get("identity/" + hash, { type: "json" })) as { user_id?: string } | null;
  if (seat?.user_id && seat.user_id !== userId) return "has_seat";
  try {
    await feed.emit({ type: "claim_subject_recorded", account: userId, issuer, subject_hash: hash, at: now.toISOString() });
  } catch {
    return "feed_failed";
  }
  console.error("AUDIT claim_subject_recorded", JSON.stringify({ account: userId, subject_hash: hash, at: now.toISOString() }));
  if (await store.setJSONIfNew(claimSubjectKey(userId), { issuer, subject_hash: hash, at: now.toISOString() })) return "ok";
  if ((await read())?.subject_hash === hash) return "ok";
  // RT6-5: the event above named the loser as recorded; a compensating event says it was not (the log line is the fallback).
  console.error("AUDIT claim_subject_record_lost", JSON.stringify({ account: userId, subject_hash: hash, at: now.toISOString() }));
  try {
    await feed.emit({ type: "claim_subject_record_lost", account: userId, issuer, subject_hash: hash, at: now.toISOString() });
  } catch {
    // the refusal stands
  }
  return "locked";
}

export type ClaimResult = { ok: true; userId: string; revoked_keys: number } | { ok: false; code: ClaimRefusal };

/**
 * Inside the account lock: if the account's pending claim has lapsed, write the audit event and clear it (marker and
 * the subject's seat row), so the account can be claimed afresh. False when the audit event could not be written (the
 * marker is then kept: fail closed).
 */
async function expireIfDue(userId: string, feed: RevocationFeed, now: Date): Promise<"ok" | "locked" | "feed_failed"> {
  const store = await portalStore();
  const m = await getClaim(userId);
  if (!m || !pendingExpired(m, now)) return "ok";
  // The first-claimant record must exist before the marker goes (F-R5-1); a different one, or a failed write, leaves it.
  const ens = await ensureSubjectRecord(userId, m.issuer, m.subject_hash, feed, now);
  if (ens === "locked") {
    // The record and the marker name different subjects: the account stays shut until an operator reset (OWED). The true
    // code is kept for the caller; the events are capped per subject hash (auditLocked).
    await auditLocked(feed, m.issuer, m.subject_hash, now, userId);
    return "locked";
  }
  if (ens === "feed_failed") return "feed_failed";
  if (ens === "has_seat") {
    // RT6-4: no record for this subject; the lapse goes ahead, with an audit event first (fail closed if it cannot be written).
    try {
      await feed.emit({ type: "claim_subject_not_recorded", account: userId, issuer: m.issuer, subject_hash: m.subject_hash, reason: "subject_has_seat", at: now.toISOString() });
    } catch {
      return "feed_failed";
    }
    console.error("AUDIT claim_subject_not_recorded", JSON.stringify({ account: userId, subject_hash: m.subject_hash, reason: "subject_has_seat", at: now.toISOString() }));
  }
  const evt = { type: "claim_expired" as const, account: userId, issuer: m.issuer, subject_hash: m.subject_hash, started_at: m.at, expired_at: m.expires_at ?? "none", at: now.toISOString() };
  try {
    await feed.emit(evt);
  } catch {
    return "feed_failed";
  }
  console.error("AUDIT claim_expired", JSON.stringify({ account: userId, subject_hash: evt.subject_hash, started_at: evt.started_at, expired_at: evt.expired_at, at: evt.at }));
  // F-R5-2: a legacy session minted before the cut claim must not come back when the marker goes: raise the floor first.
  try {
    await revokeAllSessions(userId, now);
  } catch {
    return "feed_failed";
  }
  const idKey = "identity/" + m.subject_hash;
  const held = (await store.get(idKey, { type: "json" })) as { user_id?: string } | null;
  if (held?.user_id === userId) await store.delete(idKey);
  await store.delete(claimKey(userId));
  return "ok";
}

/**
 * Process a lapsed pending claim of this account under its lock: audit event, seat freed, marker deleted. True when
 * nothing lapsed is left (processed, or none); false when the audit write failed: access stays closed. Legacy access
 * (login, legacy sessions) reopens only after this has run.
 */
export async function processLapsedClaim(userId: string, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<boolean> {
  return withUserLock(userId, async () => (await expireIfDue(userId, feed, now)) === "ok");
}

/**
 * The steps after the marker exists, inside the account lock: the subject's seat row, then every session, then every
 * key but the proving one (from a fresh read, by the owner field of every `keys/*` record), then the event, then
 * `done`. A failure leaves the marker pending; the same subject finishes it by signing in again (resumeClaim).
 */
async function finalize(userId: string, issuer: string, subject: string, proofKey: string, feed: RevocationFeed, now: Date, first: boolean, startedAt?: string): Promise<ClaimResult> {
  const store = await portalStore();
  // F-R5-1: a resumed claim whose first-claimant record was never written (a store error cut it) gets it now, before
  // anything else; nothing proceeds if that fails. On the first path the record is written after both first-path checks.
  if (!first) {
    const ens = await ensureSubjectRecord(userId, issuer, subjectHash(issuer, subject), feed, now);
    if (ens === "locked") return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    if (ens === "feed_failed") return no("revocation_feed_failed");
    if (ens === "has_seat") return no("subject_has_seat");
  }
  // Estate secrets may have been derived since the proof (a grant while the claim was pending queues an estate): the
  // check is repeated here on BOTH paths, before anything is revoked.
  if (await hasEstateSecrets(userId)) {
    // First path: nothing was done and no first-claimant record exists yet; drop the marker.
    if (first) {
      await store.delete(claimKey(userId));
      return no("estate_secrets");
    }
    // Resume path (coordinator ruling (b), 2026-12-20): the pending claim ENDS at once. The audit event is written first;
    // if it cannot be, the claim stays pending and access stays closed. Marker and seat row go as a lapse does; the
    // first-claimant record stays, so no other subject can use the reopened login to claim.
    try {
      await feed.emit({ type: "claim_ended", account: userId, issuer, subject_hash: subjectHash(issuer, subject), reason: "estate_secrets", started_at: startedAt ?? "unknown", at: now.toISOString() });
    } catch {
      return no("revocation_feed_failed");
    }
    console.error("AUDIT claim_ended", JSON.stringify({ account: userId, subject_hash: subjectHash(issuer, subject), reason: "estate_secrets", at: now.toISOString() }));
    // F-R5-2: the floor goes up before the marker goes, so no session minted before the cut claim comes back.
    try {
      await revokeAllSessions(userId, now);
    } catch {
      return no("revocation_feed_failed");
    }
    const seat = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
    if (seat?.user_id === userId) await store.delete(identityKey(issuer, subject));
    await store.delete(claimKey(userId));
    return no("estate_secrets");
  }
  // I2b: the subject holds ONE seat; create-only (an absent row is created here, also when resuming).
  const idKey = identityKey(issuer, subject);
  let createdSeat = false;
  if (await store.setJSONIfNew(idKey, { user_id: userId })) {
    createdSeat = true;
  } else {
    const held = (await store.get(idKey, { type: "json" })) as { user_id?: string } | null;
    if (held?.user_id !== userId) {
      if (first) await store.delete(claimKey(userId)); // nothing else was done yet and no first-claimant record: drop the marker
      return no("subject_has_seat");
    }
  }
  // N2: the first subject whose claim STAYS (both first-path checks passed) keeps priority for good. Written only now,
  // under the lock, create-only, after its `claim_subject_recorded` event. A lost race drops the seat row and marker
  // made here. If the event or the write fails the claim stays pending (the marker itself binds N2; resume writes it).
  if (first) {
    const ens = await ensureSubjectRecord(userId, issuer, subjectHash(issuer, subject), feed, now);
    if (ens === "locked") {
      if (createdSeat) await store.delete(idKey);
      await store.delete(claimKey(userId));
      return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    }
    if (ens === "feed_failed") return no("revocation_feed_failed");
    if (ens === "has_seat") {
      if (createdSeat) await store.delete(idKey);
      await store.delete(claimKey(userId));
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
    revoked.push(hash); // the event names EVERY key of the account but the proving one, also on a resume
    if (!rec.revoked) {
      rec.revoked = true;
      await store.setJSON(b.key, rec);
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
    await feed.emit({ type: "claim", account: userId, issuer, subject_hash: subjectHash(issuer, subject), revoked_keys: revoked, at: now.toISOString() });
  } catch {
    return no("revocation_feed_failed");
  }
  await store.setJSON(claimKey(userId), { issuer, subject_hash: subjectHash(issuer, subject), status: "done", proof_key: proofKey, at: now.toISOString() } satisfies ClaimMarker);
  return { ok: true, userId, revoked_keys: revoked.length };
}

/** A `claim_subject_locked` refusal is audited (event + log) with its true code; every other refusal passes through. */
async function refuseLocked(r: { ok: false; code: ClaimRefusal }, feed: RevocationFeed, issuer: string, subject: string, now: Date, userId?: string): Promise<ClaimResult> {
  if (r.code !== "claim_subject_locked") return r;
  await auditLocked(feed, issuer, subjectHash(issuer, subject), now, userId);
  return r;
}

async function auditLocked(feed: RevocationFeed, issuer: string, hash: string, now: Date, userId?: string): Promise<void> {
  const evt = { type: "claim_subject_locked" as const, account: userId ?? "unknown", issuer, subject_hash: hash, at: now.toISOString() };
  console.error("AUDIT claim_subject_locked", JSON.stringify({ subject_hash: evt.subject_hash, at: evt.at }));
  // RT6-7: at most N events per subject hash per window (the login per-account numbers, src/lib/authlimit.ts); over the cap
  // the refusal and the log line stand and no event is written. A counter that cannot be read or written writes no event.
  try {
    const t = await takeAttempt("locked_event", "", hash, now);
    if (!t.allowed) return;
    await feed.emit(evt);
  } catch {
    // the refusal stands; the log line above is the audit of last resort
  }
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
  // N2 first: a second subject gets the neutral answer (and the audit) whatever the state of the account, pending or done.
  if (await lockedAgainst(bind.user_id, issuer, subject)) return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, bind.user_id);
  const proof = await checkProof(sessionReq, bind.key_hash, now, { issuer, subject });
  if (!proof.ok) return await refuseLocked(proof, feed, issuer, subject, now, bind.user_id);
  if (proof.userId !== bind.user_id || proof.sessionHash !== bind.session_hash) return no("no_password_session");
  const userId = proof.userId;
  return withUserLock(userId, async () => {
    const due = await expireIfDue(userId, feed, now);
    if (due !== "ok") return no(due === "locked" ? "claim_subject_locked" : "revocation_feed_failed");
    const user = await getUserById(userId);
    if (!user) return no("key_unknown");
    // Re-check under the lock: the session, the key and the estate state may have changed since the proof was read.
    const again = await checkProof(sessionReq, bind.key_hash, now, { issuer, subject });
    if (!again.ok) return await refuseLocked(again, feed, issuer, subject, now, bind.user_id);
    const store = await portalStore();
    const expires = new Date(now.getTime() + ttl * 1000);
    if (Number.isNaN(expires.getTime())) return no("open_value_unset");
    // RT6-4: a subject that already holds a seat in ANOTHER account never becomes this account's first claimant. The subject
    // is known only here; refuse BEFORE the marker is written (no marker, no record), neutral outside, audited.
    const heldSeat = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
    if (heldSeat?.user_id && heldSeat.user_id !== userId) {
      const evt = { type: "claim_refused" as const, account: userId, issuer, subject_hash: subjectHash(issuer, subject), reason: "subject_has_seat" as const, at: now.toISOString() };
      console.error("AUDIT claim_refused", JSON.stringify({ account: userId, subject_hash: evt.subject_hash, reason: evt.reason, at: evt.at }));
      try {
        await feed.emit(evt);
      } catch {
        // the refusal stands; the log line is the audit of last resort
      }
      return no("claim_subject_locked");
    }
    const marker: ClaimMarker = { issuer, subject_hash: subjectHash(issuer, subject), status: "pending", proof_key: proof.keyHash, at: now.toISOString(), expires_at: expires.toISOString() };
    if (!(await store.setJSONIfNew(claimKey(userId), marker))) return no("already_claimed");
    return finalize(userId, issuer, subject, proof.keyHash, feed, now, true);
  });
}

/**
 * The account whose PENDING claim names this subject, found from the markers when the subject's seat row is missing (a
 * claim cut between the marker and the seat row). Scans `claims/` (a scale item: no per-subject index; see the open-values
 * file); runs only for a sign-in that has no seat row.
 */
async function pendingClaimOf(issuer: string, subject: string): Promise<string | null> {
  const store = await portalStore();
  const { blobs } = await store.list({ prefix: "claims/" });
  for (const b of blobs) {
    const m = (await store.get(b.key, { type: "json" })) as ClaimMarker | null;
    if (m && m.status === "pending" && m.issuer === issuer && m.subject_hash === subjectHash(issuer, subject)) return b.key.slice("claims/".length);
  }
  return null;
}

/**
 * Finish a PENDING claim: the same (issuer, subject) signed in again. The proof (password session and key) was read
 * before the marker was written; nothing legacy exists now to re-prove, and the subject itself has just been verified
 * by the identity provider. Returns null when this subject has no pending claim (the caller then treats the sign-in as an
 * ordinary one, and an ordinary sign-in never sees `open_value_unset`). Under the lock it repeats the estate check and
 * the first-claimant check, creates an absent seat row, and ends every session and key as the first path does.
 */
export async function resumeClaim(issuer: string, subject: string, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<ClaimResult | null> {
  const store = await portalStore();
  const id = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
  const userId = id?.user_id ?? (await pendingClaimOf(issuer, subject));
  if (!userId) return null;
  // The subject has a claim on an account: now the lifetime must be configured.
  if (claimPendingTtlS() === null) {
    const m = await getClaim(userId);
    if (!m || m.status !== "pending" || m.issuer !== issuer || m.subject_hash !== subjectHash(issuer, subject)) return null;
    return no("open_value_unset");
  }
  return withUserLock(userId, async () => {
    const due = await expireIfDue(userId, feed, now);
    if (due !== "ok") return no(due === "locked" ? "claim_subject_locked" : "revocation_feed_failed");
    const m = await getClaim(userId);
    if (!m || m.status !== "pending" || m.issuer !== issuer || m.subject_hash !== subjectHash(issuer, subject)) return null;
    if (await lockedAgainst(userId, issuer, subject)) return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    return finalize(userId, issuer, subject, m.proof_key, feed, now, false, m.at);
  });
}

/** Seat lookup for an OIDC sign-in with no claim intent: the account bound to (issuer, subject), done claims only. */
export async function seatFor(issuer: string, subject: string): Promise<string | null> {
  const store = await portalStore();
  const id = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
  if (!id?.user_id) return null;
  const c = await getClaim(id.user_id);
  return c && c.status === "done" && c.issuer === issuer && c.subject_hash === subjectHash(issuer, subject) ? id.user_id : null;
}
