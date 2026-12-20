// Force-Field Console - audited operator reset of the first-claimant priority (C-W2-40; coordinator ruling 2026-12-20).
// CLI only (scripts/claim-reset.ts), no route, no UI. Logic lives here so it can be tested; this file never shells out and
// never prints: the caller passes the CLI's git commit in and prints the result.
//
// Order under `withUserLock(account)` with `confirm`:
//   (a) event `claim_priority_reset` (+ AUDIT line)  -> (b) delete `claim_subject/<uid>`
//   -> (c) a non-done marker: raise the session floor, free this account's seat row, delete the marker (the steps of a lapse,
//      but NO `claim_expired` event and NO priority record is written)
// The release tombstones `claim_subject_released/<uid>/*` are NEVER read, deleted or touched: a released subject never regains
// priority on that account (ADR-0159 I3.P1), not even by this reset.
// Exit 2: the audit event may exist without the change; re-run with the same arguments. A fault after (a) leaves the event
// written and the work partly done (the result lists what completed); every step is re-runnable by the expect-hash rule.
//
// EXPECT-HASH RULE. `expectSubjectHash` is 64 hex, or the literal "none".
//  - A record exists: its subject_hash must equal it. "none" never matches a record.
//  - No record, a marker exists (pending binds priority before any record, ADR-0159 I3.P1): the marker's subject_hash must equal
//    it. This is how a re-run after a fault between (b) and (c) continues with the SAME arguments.
//  - Neither record nor marker: nothing to reset; the run is a NO-OP (exit 0, no event, nothing written), WHATEVER the
//    expect-hash ("none" or any valid hash). So a re-run after success, or after a fault that had finished the work, is safe.
//  - A record AND a non-done marker: the marker's subject_hash must equal the record's, else REFUSED (exit 1,
//    `record_marker_differ`, fail closed: the state is corrupt in a way the reset must not guess at).
//  - A DONE marker is terminal and always refused. Any other marker (pending, or damaged) is cleared in step (c).

import { claimKey, claimSubjectKey, getClaim, type ClaimMarker } from "./claimstate";
import { OutboxRevocationFeed, type RevocationFeed } from "./claim";
import { LockBusyError, withUserLock } from "./locks";
import { revokeAllSessions } from "./session";
import { portalStore } from "./store";

export type ResetInput = {
  accountId: string;
  operatorName: string;
  reason: string;
  /** 64 hex (the record's subject_hash) or the literal "none". */
  expectSubjectHash: string;
  confirm: boolean;
  /** The CLI's `git rev-parse HEAD`; null when it could not be determined (confirm then refuses). */
  commit: string | null;
};

export type ResetState = {
  record: { exists: boolean; subject_hash: string | null };
  marker: { exists: boolean; status: string | null; subject_hash: string | null };
};

export type ResetRefusal =
  | "missing_argument"
  | "bad_account_id"
  | "bad_expect_hash"
  | "commit_unknown"
  | "subject_mismatch"
  | "marker_done"
  | "record_marker_differ"
  | "lock_busy";

export type ResetResult =
  | { exit: 0; status: "dry_run" | "done" | "noop"; state: ResetState; planned: string[]; completed: string[] }
  | { exit: 1; status: "refused"; code: ResetRefusal; state: ResetState | null; planned: string[]; completed: [] }
  | { exit: 2; status: "fault"; step: string; state: ResetState | null; planned: string[]; completed: string[] };

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;
const blank = (v: unknown): boolean => typeof v !== "string" || v.trim() === "";

async function readState(accountId: string): Promise<ResetState & { rec: { issuer?: string; subject_hash?: string } | null; m: ClaimMarker | null }> {
  const store = await portalStore();
  const rec = (await store.get(claimSubjectKey(accountId), { type: "json" })) as { issuer?: string; subject_hash?: string } | null;
  const m = await getClaim(accountId);
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    rec,
    m,
    record: { exists: rec !== null, subject_hash: str(rec?.subject_hash) },
    marker: { exists: m !== null, status: m ? String(m.status) : null, subject_hash: str(m?.subject_hash) },
  };
}

export async function resetClaimPriority(input: ResetInput, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<ResetResult> {
  const refuse = (code: ResetRefusal, state: ResetState | null = null, planned: string[] = []): ResetResult => ({ exit: 1, status: "refused", code, state, planned, completed: [] });
  const { accountId, expectSubjectHash: expect } = input;
  if (blank(accountId) || blank(input.operatorName) || blank(input.reason) || blank(expect)) return refuse("missing_argument");
  if (!ACCOUNT.test(accountId)) return refuse("bad_account_id");
  if (expect !== "none" && !HEX64.test(expect)) return refuse("bad_expect_hash");
  if (input.confirm && (input.commit === null || !COMMIT.test(input.commit))) return refuse("commit_unknown");
  const operator = input.operatorName.trim();
  const reason = input.reason.trim();
  const at = now.toISOString();

  /** The checks and the plan, from one read. Used by the dry run (no lock) and again under the lock. */
  const evaluate = async (): Promise<{ s: Awaited<ReturnType<typeof readState>>; planned: string[]; refusal: ResetRefusal | null; dropRecord: boolean; clearMarker: boolean }> => {
    const s = await readState(accountId);
    const planned: string[] = [];
    const dropRecord = s.record.exists;
    const clearMarker = s.marker.exists && s.marker.status !== "done";
    let refusal: ResetRefusal | null = null;
    // Neither record nor marker: nothing to reset, any (well-formed) expect-hash is a no-op.
    const matches = s.rec ? s.record.subject_hash === expect : s.m ? s.marker.subject_hash === expect : true;
    if (!matches) refusal = "subject_mismatch";
    else if (s.marker.status === "done") refusal = "marker_done";
    else if (s.rec && s.m && s.marker.subject_hash !== s.record.subject_hash) refusal = "record_marker_differ";
    if (dropRecord || clearMarker) planned.push("emit claim_priority_reset");
    if (dropRecord) planned.push("delete claim_subject");
    if (clearMarker) planned.push("raise session floor", "free seat row held by this account", "delete marker");
    return { s, planned, refusal, dropRecord, clearMarker };
  };
  const view = (s: Awaited<ReturnType<typeof readState>>): ResetState => ({ record: s.record, marker: s.marker });

  if (!input.confirm) {
    try {
      const e = await evaluate();
      if (e.refusal) return refuse(e.refusal, view(e.s), e.planned);
      return { exit: 0, status: "dry_run", state: view(e.s), planned: e.planned, completed: [] };
    } catch {
      return { exit: 2, status: "fault", step: "read", state: null, planned: [], completed: [] };
    }
  }

  const completed: string[] = [];
  let state: ResetState | null = null;
  let planned: string[] = [];
  try {
    return await withUserLock(accountId, async (): Promise<ResetResult> => {
      const store = await portalStore();
      let step = "read";
      try {
        const e = await evaluate();
        state = view(e.s);
        planned = e.planned;
        if (e.refusal) return refuse(e.refusal, state, planned);
        if (planned.length === 0) return { exit: 0, status: "noop", state, planned, completed };
        const issuer = typeof e.s.rec?.issuer === "string" ? e.s.rec.issuer : typeof e.s.m?.issuer === "string" ? e.s.m.issuer : null;
        if (e.dropRecord || e.clearMarker) {
          // The subject the operator confirmed: the record's, else (no record) the marker's.
          const subject = e.s.record.subject_hash ?? e.s.marker.subject_hash ?? "";
          step = "emit claim_priority_reset";
          // (a) audit first: if it cannot be written nothing has changed.
          await feed.emit({
            type: "claim_priority_reset",
            account: accountId,
            issuer,
            subject_hash: subject,
            operator,
            reason,
            before: { record_hash: e.s.record.subject_hash, marker: e.s.marker.exists ? { status: e.s.marker.status ?? "", subject_hash: e.s.marker.subject_hash } : null },
            commit: input.commit!,
            at,
          });
          completed.push(step);
          console.error("AUDIT claim_priority_reset", JSON.stringify({ account: accountId, subject_hash: subject, operator, reason, commit: input.commit, at }));
          if (e.dropRecord) {
            step = "delete claim_subject"; // (b)
            await store.delete(claimSubjectKey(accountId));
            completed.push(step);
          }
          if (e.clearMarker) {
            // (c) as a lapse clears: floor first (an old session must not come back), this account's seat row, then the marker.
            step = "raise session floor";
            await revokeAllSessions(accountId, now);
            completed.push(step);
            step = "free seat row";
            const mh = e.s.marker.subject_hash;
            if (mh && HEX64.test(mh)) {
              const held = (await store.get(identityKey_(mh), { type: "json" })) as { user_id?: string } | null;
              if (held?.user_id === accountId) await store.delete(identityKey_(mh));
            }
            completed.push(step);
            step = "delete marker";
            await store.delete(claimKey(accountId));
            completed.push(step);
          }
        }
        return { exit: 0, status: "done", state, planned, completed };
      } catch {
        return { exit: 2, status: "fault", step, state, planned, completed };
      }
    });
  } catch (e) {
    if (e instanceof LockBusyError) return refuse("lock_busy");
    return { exit: 2, status: "fault", step: "lock", state, planned, completed };
  }
}

// The seat row is addressed by the hash already, as a lapse does ("identity/" + hash); `identityKey` takes (issuer, subject).
const identityKey_ = (hash: string) => "identity/" + hash;
