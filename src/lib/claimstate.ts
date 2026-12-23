// Force-Field Console - the claim marker (C-W2-21a), kept apart so session.ts and the login can read it without a cycle.
//
// `claims/<user_id>` is the account-level atomic claim: create-only, bound to ONE (issuer, subject). A marker is
// "active" while done, or pending and not yet expired. While a marker is active the account has NO legacy password
// sign-in and no legacy session is honoured (ADR-0159 I3: a successful claim revokes every other session, and a
// session made in the pending window must not outlive it).

import { createHash } from "node:crypto";
import { env, portalStore } from "./store";
import { isUnreadable, noteUnreadable, readBlob, type RevocationFeed, type UnreadableBlob, type UnreadableKey } from "./claimaudit";

/** The ONE form of a subject outside a session: sha256(issuer + "\n" + subject). Seat rows, markers and every event use it. */
export const subjectHash = (issuer: string, subject: string): string => createHash("sha256").update(issuer + "\n" + subject).digest("hex");

export type ClaimMarker = {
  issuer: string;
  /** subjectHash(issuer, subject): the raw subject is not kept in the marker. */
  subject_hash: string;
  status: "pending" | "done";
  proof_key: string;
  at: string;
  /** Pending only: the claim lapses at this time (CLAIM_PENDING_TTL_S). A pending marker without it counts as expired. */
  expires_at?: string;
};

export const CLAIM_TTL_VAR = "CLAIM_PENDING_TTL_S";
export const claimKey = (userId: string) => "claims/" + userId;

/** TTL bounds, coordinator ruling 2026-12-20 (same bounds as the cost-optimizer claim TTL): 1 hour to 90 days. */
export const CLAIM_TTL_MIN_S = 3600;
export const CLAIM_TTL_MAX_S = 7776000;

/**
 * How long a pending claim lives, in seconds. REQUIRED config (open value, [placeholder] for Don): ASCII digits only,
 * canonical (no sign, no space, no leading zero), CLAIM_TTL_MIN_S <= value <= CLAIM_TTL_MAX_S. Anything else is null and
 * every claim step refuses with `open_value_unset`. There is no built-in default, no value is infinite, and the bounds
 * keep every expires_at a valid Date (no RangeError path).
 */
export function claimPendingTtlS(): number | null {
  const raw = env(CLAIM_TTL_VAR);
  if (raw === undefined || !/^[1-9][0-9]{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= CLAIM_TTL_MIN_S && n <= CLAIM_TTL_MAX_S ? n : null;
}

/** The ONE reader of `claims/<uid>` and `claim_subject/<uid>`: null when absent, `UnreadableBlob` when damaged. Never emits. */
async function readClaimBlob<T>(key: string, kind: UnreadableKey): Promise<T | UnreadableBlob | null> {
  const b = await readBlob(key);
  if (!b.exists) return null;
  return b.unreadable ? { unreadable: true, key: kind, rawSha: b.rawSha! } : (b.obj as T);
}

/** An unreadable marker is an ACTIVE claim for every caller, never "no claim". */
export const getClaim = (userId: string) => readClaimBlob<ClaimMarker>(claimKey(userId), "claims");

/** `getClaim`, reporting an unreadable marker (alert line, capped outbox event) before returning it. */
export async function getClaimAudited(userId: string, feed?: RevocationFeed, now?: Date): Promise<ClaimMarker | UnreadableBlob | null> {
  const m = await getClaim(userId);
  if (isUnreadable(m)) await noteUnreadable(m, userId, feed, now);
  return m;
}

export type SubjectRecord = { issuer?: string; subject_hash: string; at?: string };

/** The first-claimant record, reporting an unreadable one before returning it. */
export async function getSubjectRecordAudited(userId: string, feed?: RevocationFeed, now?: Date): Promise<SubjectRecord | UnreadableBlob | null> {
  const r = await readClaimBlob<SubjectRecord>(claimSubjectKey(userId), "claim_subject");
  if (isUnreadable(r)) await noteUnreadable(r, userId, feed, now);
  return r;
}

export function pendingExpired(m: ClaimMarker, now: Date): boolean {
  if (m.status !== "pending") return false;
  const t = m.expires_at ? new Date(m.expires_at).getTime() : NaN;
  return !(t > now.getTime()); // missing, invalid or past: expired (fail closed, never infinite)
}

/**
 * The marker if the account is bound by a claim: done, or pending (lapsed or not). A LAPSED pending marker still
 * binds until it has been processed under the lock (audit line written, seat freed, marker deleted): legacy access
 * reopens only after that (src/lib/claim.ts processLapsedClaim). `now` is kept for callers' signatures.
 */
export async function activeClaim(userId: string, _now: Date = new Date(), feed?: RevocationFeed): Promise<ClaimMarker | UnreadableBlob | null> {
  return getClaimAudited(userId, feed);
}

/** First-claimant priority (coordinator ruling 2026-12-20, N2): who opened the first claim on the account. */
export const claimSubjectKey = (userId: string) => "claim_subject/" + userId;

/**
 * Claims index (C-W2-21a follow-up): `claims-by-subject/<subject_hash>` -> { user_id }, so `pendingClaimOf` finds the
 * account of a subject's claim by one read instead of a scan of `claims/`. Written right AFTER the marker is created
 * (under the account's lock); removed with the marker (`deleteClaimMarker`). The row is only a HINT: a reader always
 * checks it against the marker, and a missing, stale or mismatched row falls back to the scan (which rewrites the row),
 * so a cut between marker and row, or marker data older than the index, does not hide a pending claim. Only a row that
 * names a PENDING marker of this subject answers directly; a done marker, a missing one or another subject's falls through to the scan.
 */
export const claimIndexKey = (subjectHashHex: string) => "claims-by-subject/" + subjectHashHex;

export async function writeClaimIndex(userId: string, subjectHashHex: string): Promise<void> {
  await (await portalStore()).setJSON(claimIndexKey(subjectHashHex), { user_id: userId });
}

/** Delete an account's claim marker and, when it still names this account, the subject's index row. `subjectHashHex` undefined: the row is not addressable (unreadable marker) and is left (it is only a hint). */
export async function deleteClaimMarker(userId: string, subjectHashHex?: string): Promise<void> {
  const store = await portalStore();
  await store.delete(claimKey(userId));
  if (!subjectHashHex) return;
  const row = (await store.get(claimIndexKey(subjectHashHex), { type: "json" })) as { user_id?: string } | null;
  if (row?.user_id === userId) await store.delete(claimIndexKey(subjectHashHex));
}
