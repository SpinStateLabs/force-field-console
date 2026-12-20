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

import { keyHash, keyIndexKey, lookupKeyByHash, ownedKeyRecords } from "./keys";
import { getUserById, saveUser } from "./users";
import { getEstate, RELEASED_ESTATES_PREFIX } from "./estates";
import { withUserLock } from "./locks";
import { portalStore } from "./store";
import { checkSession, revokeAllSessions } from "./session";
import { sha256hex, subjectShapeOk } from "./oidc";
import { claimKey, claimIndexKey, writeClaimIndex, deleteClaimMarker, claimSubjectKey, claimPendingTtlS, getClaim, activeClaim, pendingExpired, subjectHash, type ClaimMarker } from "./claimstate";
import { randomUUID } from "node:crypto";
import { takeAttempt } from "./authlimit";

export { claimKey, getClaim, type ClaimMarker };

export type ClaimRefusal =
  | "no_password_session"
  | "key_unknown"
  | "key_revoked"
  | "key_other_account"
  | "already_claimed"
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
  | { type: "claim_subject_released"; account: string; issuer: string; subject_hash: string; reason: "subject_done_elsewhere"; at: string }
  | { type: "claim_subject_release_failed"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_not_recorded"; account: string; issuer: string; subject_hash: string; reason: "subject_done_elsewhere" | "released" | "record_exists"; at: string }
  | { type: "claim_refused"; account: string; issuer: string; subject_hash: string; reason: "subject_has_seat"; at: string }
  | { type: "claim_subject_record_lost"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_locked"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_expired"; account: string; issuer: string; subject_hash: string; started_at: string; expired_at: string; at: string }
  // C-W2-40 (operator reset, src/lib/claim-reset.ts). Free text (operator, reason) is the operator's; everything else is hashed.
  | {
      type: "claim_priority_reset";
      account: string;
      issuer: string | null;
      subject_hash: string;
      operator: string;
      reason: string;
      before: { record_hash: string | null; marker: { status: string; subject_hash: string | null } | null };
      /** Only for an "unreadable" reset: sha256 of the raw stored bytes of each unreadable blob (null for a readable or absent one). */
      unreadable_sha256?: { record: string | null; marker: string | null };
      commit: string;
      at: string;
    };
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

export const releasedKey = (userId: string, hash: string) => "claim_subject_released/" + userId + "/" + hash;
/** True when the release tombstone for this subject on this account exists: it never gains priority here again. */
const released = async (userId: string, hash: string): Promise<boolean> => (await (await portalStore()).get(releasedKey(userId, hash), { type: "json" })) !== null;
/**
 * Where the subject's seat is, from the AUTHORITATIVE rows: the seat row `identity/<hash>` names an account; "done" is read
 * from THAT account's marker (`claims/<other>`: status done and naming this subject). The seat row carries no status, so the
 * marker is the authority (coordinator ruling, round 8). Throws when a read throws.
 */
async function seatState(userId: string, hash: string): Promise<"none" | "here" | "pending_elsewhere" | "done_elsewhere"> {
  const seat = (await (await portalStore()).get("identity/" + hash, { type: "json" })) as { user_id?: string } | null;
  if (!seat?.user_id) return "none";
  if (seat.user_id === userId) return "here";
  const m = await getClaim(seat.user_id);
  return m && m.status === "done" && m.subject_hash === hash ? "done_elsewhere" : "pending_elsewhere";
}
/**
 * Read-time N2 (rounds 7 and 8): true only when the subject's claim is DONE on a DIFFERENT account. Such a subject can never
 * complete a claim here, so its record does not bind. A subject only PENDING elsewhere still binds (its seat can still be
 * freed). A lookup that throws answers false: the record binds (fail closed).
 */
async function seatedElsewhere(userId: string, hash: string): Promise<boolean> {
  try {
    return (await seatState(userId, hash)) === "done_elsewhere";
  } catch {
    return false;
  }
}
/** A first-claimant record, or a pending marker, of this subject binds unless it was released (tombstone) or is DONE elsewhere. */
const binds = async (userId: string, hash: string): Promise<boolean> => !(await released(userId, hash)) && !(await seatedElsewhere(userId, hash));

/**
 * True when the account's first claimant is a different subject: a subject with a release tombstone on this account never
 * gains priority again; the durable `claim_subject` record (survives expiry) binds unless its subject is done on another
 * account (read-time rule); and the marker, when the record is missing (a store error cut the claim before it was written),
 * binds under the same rule (round 5, F-R5-1). Read-only: the void itself is `settleStaleRecord`, under the lock.
 */
async function lockedAgainst(userId: string, issuer: string, subject: string): Promise<boolean> {
  const h = subjectHash(issuer, subject);
  if (await released(userId, h)) return true;
  const rec = (await (await portalStore()).get(claimSubjectKey(userId), { type: "json" })) as { subject_hash?: string } | null;
  if (rec && rec.subject_hash !== h && (await binds(userId, rec.subject_hash ?? ""))) return true;
  const m = await getClaim(userId);
  return !!m && (m.subject_hash !== h || m.issuer !== issuer) && (await binds(userId, m.subject_hash));
}

/**
 * Under the account lock, BEFORE a marker is written (or a resume writes anything): evaluate a `claim_subject` record that
 * names another subject than `hash`. "clear": none, or it names `hash`, or it was voided now. "binds": it still binds (refuse,
 * neutral, audited). "failed": the void could not complete (event, tombstone or delete failed): refuse and write nothing.
 * The void: the `claim_subject_released` event, then the create-only tombstone (if that write fails, a compensating
 * `claim_subject_release_failed` event and a log line, best-effort), then the delete. A crash after the tombstone leaves a
 * tombstoned record that the next call voids (the tombstone alone is enough, no second event).
 */
async function settleStaleRecord(userId: string, hash: string, feed: RevocationFeed, now: Date): Promise<"clear" | "binds" | "failed"> {
  const store = await portalStore();
  const rec = (await store.get(claimSubjectKey(userId), { type: "json" })) as { issuer?: string; subject_hash?: string } | null;
  if (!rec || rec.subject_hash === hash) return "clear";
  const h = rec.subject_hash ?? "";
  if (!(await released(userId, h))) {
    if (!(await seatedElsewhere(userId, h))) return "binds";
    try {
      await feed.emit({ type: "claim_subject_released", account: userId, issuer: rec.issuer ?? "", subject_hash: h, reason: "subject_done_elsewhere", at: now.toISOString() });
    } catch {
      return "failed";
    }
    console.error("AUDIT claim_subject_released", JSON.stringify({ account: userId, subject_hash: h, reason: "subject_done_elsewhere", at: now.toISOString() }));
    try {
      await store.setJSONIfNew(releasedKey(userId, h), { at: now.toISOString() });
    } catch {
      // F8-2: the event said released and the tombstone is not there: say so (best-effort), then refuse.
      console.error("AUDIT claim_subject_release_failed", JSON.stringify({ account: userId, subject_hash: h, at: now.toISOString() }));
      try {
        await feed.emit({ type: "claim_subject_release_failed", account: userId, issuer: rec.issuer ?? "", subject_hash: h, at: now.toISOString() });
      } catch {
        // the refusal stands
      }
      return "failed";
    }
  }
  try {
    await store.delete(claimSubjectKey(userId));
  } catch {
    return "failed";
  }
  return "clear";
}

/**
 * Make sure the first-claimant record exists for this subject hash, create-only, under the lock. The `claim_subject_recorded`
 * event is written BEFORE the record; if it cannot be, nothing is written ("feed_failed"). A record naming another
 * subject is "locked". Every path that keeps or ends a claim that STAYED calls this first (a first-path refusal drops its marker, no record); a lapse only under the round-8 rule (F-R5-1).
 */
async function ensureSubjectRecord(userId: string, issuer: string, hash: string, feed: RevocationFeed, now: Date): Promise<"ok" | "locked" | "feed_failed" | "has_seat"> {
  const store = await portalStore();
  const read = async () => (await store.get(claimSubjectKey(userId), { type: "json" })) as { subject_hash?: string } | null;
  if (await released(userId, hash)) return "locked"; // a released subject never gains priority again
  const rec = await read();
  // The void happens BEFORE the marker (`settleStaleRecord`); a record naming another subject here is a race: refuse.
  if (rec) return rec.subject_hash === hash ? "ok" : "locked";
  // RT6-4 (defence in depth; the claim is refused before the marker when the seat is elsewhere): a subject whose claim is
  // DONE on another account never becomes this account's first claimant. N-3: a lookup that throws fails CLOSED: no record
  // is written and the caller gets a retryable failure.
  try {
    if ((await seatState(userId, hash)) === "done_elsewhere") return "has_seat";
  } catch {
    return "feed_failed";
  }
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
 * the subject's seat row), so the account can be claimed afresh. "feed_failed" only for a store or feed FAULT (the marker is
 * then kept: fail closed, retryable). NEVER blocked by the first-claimant record (round 8): the record decides only whether
 * the lapse WRITES a record for the marker's subject (none exists, the subject is not released and not done elsewhere); an
 * existing record is left untouched, whatever subject it names.
 */
async function expireIfDue(userId: string, feed: RevocationFeed, now: Date): Promise<"ok" | "feed_failed"> {
  const store = await portalStore();
  const m = await getClaim(userId);
  if (!m || !pendingExpired(m, now)) return "ok";
  let skipped: "subject_done_elsewhere" | "released" | "record_exists" | null = null;
  if (!(await store.get(claimSubjectKey(userId), { type: "json" }))) {
    const ens = await ensureSubjectRecord(userId, m.issuer, m.subject_hash, feed, now);
    if (ens === "feed_failed") return "feed_failed";
    if (ens === "has_seat") skipped = "subject_done_elsewhere";
    else if (ens === "locked") skipped = (await released(userId, m.subject_hash)) ? "released" : "record_exists";
  }
  if (skipped) {
    // No record for this subject; the lapse goes ahead, with an audit event first (fail closed if it cannot be written).
    try {
      await feed.emit({ type: "claim_subject_not_recorded", account: userId, issuer: m.issuer, subject_hash: m.subject_hash, reason: skipped, at: now.toISOString() });
    } catch {
      return "feed_failed";
    }
    console.error("AUDIT claim_subject_not_recorded", JSON.stringify({ account: userId, subject_hash: m.subject_hash, reason: skipped, at: now.toISOString() }));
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
  await deleteClaimMarker(userId, m.subject_hash);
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
 * key but the proving one (from a fresh read, by the owner field of the records the per-owner index names (`keys-by-user/`; a full scan only for an account whose index is not yet complete)), then the event, then
 * `done`. A failure leaves the marker pending; the same subject finishes it by signing in again (resumeClaim).
 */
async function finalize(userId: string, issuer: string, subject: string, proofKey: string, feed: RevocationFeed, now: Date, first: boolean, startedAt?: string): Promise<ClaimResult> {
  const store = await portalStore();
  // F-R5-1: a resumed claim whose first-claimant record was never written (a store error cut it) gets it now, before
  // anything else; nothing proceeds if that fails. On the first path the record is written after both first-path checks.
  if (!first) {
    // Before anything is written: a stale record of another subject is voided now, or binds (refuse).
    const settled = await settleStaleRecord(userId, subjectHash(issuer, subject), feed, now);
    // Defence only (review N-5): lockedAgainst (checkProof, resumeClaim) already refused a binding record under this lock with the same reads.
    if (settled === "binds") return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    if (settled === "failed") return no("revocation_feed_failed");
    const ens = await ensureSubjectRecord(userId, issuer, subjectHash(issuer, subject), feed, now);
    if (ens === "locked") return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    if (ens === "feed_failed") return no("revocation_feed_failed");
    // Reachable only by a race: the subject was seated on another account after resume read its seat row.
    if (ens === "has_seat") return refuseSeated(feed, userId, issuer, subject, now);
  }
  // Estate secrets may have been derived since the proof (a grant while the claim was pending queues an estate): the
  // check is repeated here on BOTH paths, before anything is revoked.
  if (await hasEstateSecrets(userId)) {
    // First path: nothing was done and no first-claimant record exists yet; drop the marker.
    if (first) {
      await deleteClaimMarker(userId, subjectHash(issuer, subject));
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
    await deleteClaimMarker(userId, subjectHash(issuer, subject));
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
      if (first) await deleteClaimMarker(userId, subjectHash(issuer, subject)); // nothing else was done yet and no first-claimant record: drop the marker
      return refuseSeated(feed, userId, issuer, subject, now); // F7-3: the same neutral answer and event as the pre-check
    }
  }
  // N2: the first subject whose claim STAYS (both first-path checks passed) keeps priority for good. Written only now,
  // under the lock, create-only, after its `claim_subject_recorded` event. A lost race drops the seat row and marker
  // made here. If the event or the write fails the claim stays pending (the marker itself binds N2; resume writes it).
  if (first) {
    const ens = await ensureSubjectRecord(userId, issuer, subjectHash(issuer, subject), feed, now);
    if (ens === "locked") {
      if (createdSeat) await store.delete(idKey);
      await deleteClaimMarker(userId, subjectHash(issuer, subject));
      return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    }
    // "feed_failed" (the record event or write failed: the claim stays pending). "has_seat" cannot happen here (this account
    // holds the subject's seat row, written above), so it has no branch of its own; it would land here and fail closed.
    if (ens !== "ok") return no("revocation_feed_failed");
  }
  // I3: every session first (the floor makes any survivor dead), then the keys.
  await revokeAllSessions(userId, now);
  const revoked: string[] = [];
  const owned = await ownedKeyRecords(userId); // direct lookup through the per-owner index (backfilled lazily for old data)
  // RT74-1: the UNION with the account's own key list. A key written without an index row (the pre-index `issueKey`, a rollback,
  // an old deploy mid-rollout) still pushes its hash to user.keys; each candidate is checked against keys/<hash> (owner must be
  // this account) before it is revoked, and its missing index row is written back (repair).
  const listed = await getUserById(userId);
  if (listed) {
    for (const k of listed.keys) {
      if (owned.some((o) => o.hash === k.hash)) continue;
      const rec = (await store.get("keys/" + k.hash, { type: "json" })) as (Awaited<ReturnType<typeof ownedKeyRecords>>[number]["record"]) | null;
      if (!rec || rec.user_id !== userId) continue;
      await store.setJSON(keyIndexKey(userId, k.hash), { at: rec.created_at });
      owned.push({ hash: k.hash, record: rec });
    }
  }
  for (const { hash, record: rec } of owned) {
    if (hash === proofKey) continue;
    revoked.push(hash); // the event names EVERY key of the account but the proving one, also on a resume
    if (!rec.revoked) {
      rec.revoked = true;
      await store.setJSON("keys/" + hash, rec);
    }
  }
  // The user record mirrors it (read fresh; saveUser never rolls a revoked flag back). A key owned but missing from the
  // list is added, revoked.
  const fresh = await getUserById(userId);
  if (fresh) {
    for (const k of fresh.keys) if (k.hash !== proofKey) k.revoked = true;
    for (const { hash, record: rec } of owned) {
      if (hash === proofKey || fresh.keys.some((k) => k.hash === hash)) continue;
      fresh.keys.push({ hash, label: rec.label, prefix: rec.prefix, created_at: rec.created_at, revoked: true });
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

/**
 * RT6-7, F7-4, F7-5: at most N audit events per (subject hash, account) per window (the login per-account numbers,
 * src/lib/authlimit.ts, reused). Over the cap the refusal and the log line (written by the caller) stand and no event is
 * written. A counter that cannot be read or written writes no event.
 */
async function cappedEmit(feed: RevocationFeed, evt: RevocationEvent & { subject_hash: string; account: string }, now: Date): Promise<void> {
  try {
    const t = await takeAttempt("locked_event", "", evt.subject_hash + "\n" + evt.account, now);
    if (!t.allowed) return;
    await feed.emit(evt);
  } catch {
    // the refusal stands; the log line is the audit of last resort
  }
}

async function auditLocked(feed: RevocationFeed, issuer: string, hash: string, now: Date, userId?: string): Promise<void> {
  const evt = { type: "claim_subject_locked" as const, account: userId ?? "unknown", issuer, subject_hash: hash, at: now.toISOString() };
  console.error("AUDIT claim_subject_locked", JSON.stringify({ subject_hash: evt.subject_hash, at: evt.at }));
  await cappedEmit(feed, evt, now);
}

/** A subject seated on ANOTHER account is refused neutrally (outward `key_unknown`): `claim_refused` event (capped) and log. */
async function refuseSeated(feed: RevocationFeed, userId: string, issuer: string, subject: string, now: Date): Promise<ClaimResult> {
  const evt = { type: "claim_refused" as const, account: userId, issuer, subject_hash: subjectHash(issuer, subject), reason: "subject_has_seat" as const, at: now.toISOString() };
  console.error("AUDIT claim_refused", JSON.stringify({ account: userId, subject_hash: evt.subject_hash, reason: evt.reason, at: evt.at }));
  await cappedEmit(feed, evt, now);
  return no("claim_subject_locked");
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
    if ((await expireIfDue(userId, feed, now)) !== "ok") return no("revocation_feed_failed");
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
    // (A subject that holds the seat of THIS account is allowed through: a resume or a re-claim by the owner.)
    const heldSeat = (await store.get(identityKey(issuer, subject), { type: "json" })) as { user_id?: string } | null;
    if (heldSeat?.user_id && heldSeat.user_id !== userId) return refuseSeated(feed, userId, issuer, subject, now);
    // Round 8 (B-1): a stale first-claimant record is voided, or refuses the caller, BEFORE the marker is written: no path
    // writes a marker while a record of another subject still exists. If the void cannot complete, nothing is written.
    const settled = await settleStaleRecord(userId, subjectHash(issuer, subject), feed, now);
    // Defence only (review N-5): lockedAgainst (checkProof, resumeClaim) already refused a binding record under this lock with the same reads.
    if (settled === "binds") return await refuseLocked(no("claim_subject_locked"), feed, issuer, subject, now, userId);
    if (settled === "failed") return no("revocation_feed_failed");
    const marker: ClaimMarker = { issuer, subject_hash: subjectHash(issuer, subject), status: "pending", proof_key: proof.keyHash, at: now.toISOString(), expires_at: expires.toISOString() };
    if (!(await store.setJSONIfNew(claimKey(userId), marker))) return no("already_claimed");
    await writeClaimIndex(userId, marker.subject_hash); // the pending-claim lookup row; a cut here is covered by pendingClaimOf's scan fallback
    return finalize(userId, issuer, subject, proof.keyHash, feed, now, true);
  });
}

/**
 * The account whose PENDING claim names this subject, found when the subject's seat row is missing (a claim cut between
 * the marker and the seat row). Direct lookup through `claims-by-subject/<hash>`, verified against the marker. When the
 * row is missing, stale or names a marker of another subject (legacy data, a cut between marker and row, a deleted
 * marker), FALL BACK to the scan of `claims/` and rewrite the row from what it finds (lazy backfill, still fail closed:
 * the scan is the old behaviour). Runs only for a sign-in that has no seat row.
 */
async function pendingClaimOf(issuer: string, subject: string): Promise<string | null> {
  const store = await portalStore();
  const h = subjectHash(issuer, subject);
  const row = (await store.get(claimIndexKey(h), { type: "json" })) as { user_id?: string } | null;
  if (typeof row?.user_id === "string" && row.user_id) {
    const m = await getClaim(row.user_id);
    if (m && m.issuer === issuer && m.subject_hash === h && m.status === "pending") return row.user_id;
    // A done marker, a missing one or another subject's: not an answer. The scan decides (a pending claim of this subject may
    // sit on another account while the row still names a finished claim: RT74-3).
  }
  const { blobs } = await store.list({ prefix: "claims/" });
  for (const b of blobs) {
    const m = (await store.get(b.key, { type: "json" })) as ClaimMarker | null;
    if (m && m.status === "pending" && m.issuer === issuer && m.subject_hash === h) {
      const userId = b.key.slice("claims/".length);
      await writeClaimIndex(userId, h);
      return userId;
    }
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
    if ((await expireIfDue(userId, feed, now)) !== "ok") return no("revocation_feed_failed");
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
