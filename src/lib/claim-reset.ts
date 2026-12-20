// Force-Field Console - audited operator reset of the first-claimant priority (C-W2-40; coordinator ruling 2026-12-20).
// CLI only (scripts/claim-reset.ts), no route, no UI. Logic lives here so it can be tested; this file never shells out and
// never prints: the caller passes the CLI's git commit in and prints the result.
//
// Order under `withUserLock(account)` with `confirm`:
//   (a) event `claim_priority_reset` (+ AUDIT line)  -> (b) delete `claim_subject/<uid>`
//   -> (c) a non-done marker: raise the session floor, free this account's seat row (when the marker names a readable
//      subject), delete the marker (the steps of a lapse, but NO `claim_expired` event and NO priority record is written)
// The release tombstones `claim_subject_released/<uid>/*` are NEVER read, deleted or touched: a released subject never regains
// priority on that account (ADR-0159 I3.P1), not even by this reset.
// Exit 2: the audit event may exist without the change. A fault after (a) leaves the event written and the work partly done
// (the result lists what completed). A re-run with the SAME arguments continues it, with two exceptions: if the subject
// finishes its claim in between, the marker is DONE and the re-run is refused (marker_done); if a pending marker lapsed in
// between, the lapse wrote the priority record back for the marker's subject, so a re-run with the same arguments is needed
// to reset that record (and once nothing is left, a re-run is a no-op).
// A dry run needs no git commit; only `--confirm` does (the commit is `git rev-parse HEAD` of the directory it runs in, so
// run from the clean checkout of the deployed code).
//
// EXPECT-HASH RULE. `expectSubjectHash` is 64 hex, the literal "none", or the literal "unreadable".
//  - A record exists: its subject_hash must equal it. "none" never matches a record.
//  - No record, a marker exists (pending binds priority before any record, ADR-0159 I3.P1): the marker's subject_hash must equal
//    it. This is how a re-run after a fault between (b) and (c) continues with the SAME arguments.
//  - Neither record nor marker: nothing to reset; the run is a NO-OP (exit 0, no event, nothing written), WHATEVER the
//    expect-hash. So a re-run after success, or after a fault that had finished the work, is safe.
//  - A record AND a non-done marker: the marker's subject_hash must equal the record's, else REFUSED (exit 1,
//    `record_marker_differ`, fail closed: the state is corrupt in a way the reset must not guess at).
//  - A DONE marker is terminal and always refused. Any other marker (pending, or damaged) is cleared in step (c).
//  - UNREADABLE state: a blob whose subject_hash is not 64 lowercase hex (missing, null, wrong type, malformed), or that is not
//    valid JSON or not an object. The literal "unreadable" matches ONLY such a record (or, when there is no record, such a
//    marker); anything else is `subject_mismatch`, and a 64-hex value or "none" never matches unreadable state. Both blobs
//    unreadable: "unreadable" covers both. One readable and one not: `record_marker_differ` (or `subject_mismatch` when the
//    record is the readable one and the expect is "unreadable"). With neither record nor marker, "unreadable" is a NO-OP too
//    (exit 0, nothing written), as for every other expect value. The audit event records subject_hash "unreadable" and the
//    sha256 of the RAW STORED BYTES of each unreadable blob (`unreadable_sha256`; the bytes as stored, before any
//    decoding: invalid UTF-8 and a leading BOM change the hash), so the deleted bytes stay identifiable.
//    Consistent with ADR-0159 I3.P1: the deleted state names no subject, so nothing is released and nothing is regained
//    (coordinator ruling 2026-12-20). Clearing an unreadable marker raises the floor, skips the seat row, deletes the marker:
//    a seat row is addressed by the subject hash ("identity/" + hash), which an unreadable marker does not give, and it is
//    freed only when it names this account. The lapse (claim.ts expireIfDue, "identity/" + m.subject_hash, delete only when
//    held.user_id === userId) likewise cannot reach a seat row of this account under a hash the marker does not carry, so an
//    orphan seat row of this account is that behaviour too. Tombstones are never touched.
//  - operator and reason: non-empty after trim, no Unicode Cc, Cf, Zl or Zp character (Zl/Zp: U+2028, U+2029), operator at most 100 code points and reason at
//    most 500 (audit-line size, not policy; coordinator ruling 2026-12-20): else `bad_text`.

import { createHash } from "node:crypto";
import { claimKey, claimSubjectKey, deleteClaimMarker } from "./claimstate";
import { OutboxRevocationFeed, type RevocationFeed } from "./claim";
import { LockBusyError, withUserLock } from "./locks";
import { revokeAllSessions } from "./session";
import { portalStore } from "./store";

export type ResetInput = {
  accountId: string;
  operatorName: string;
  reason: string;
  /** 64 hex (the record's subject_hash), the literal "none", or the literal "unreadable". */
  expectSubjectHash: string;
  confirm: boolean;
  /** The CLI's `git rev-parse HEAD`; null when it could not be determined (confirm then refuses). */
  commit: string | null;
};

/** `unreadable: true` (with the sha256 of the raw stored bytes) only on a blob whose subject_hash is not 64 hex. */
export type ResetState = {
  record: { exists: boolean; subject_hash: string | null; unreadable?: true; raw_sha256?: string };
  marker: { exists: boolean; status: string | null; subject_hash: string | null; unreadable?: true; raw_sha256?: string };
};

export type ResetRefusal =
  | "missing_argument"
  | "bad_text"
  | "bad_account_id"
  | "bad_expect_hash"
  | "commit_unknown"
  | "subject_mismatch"
  | "marker_done"
  | "record_marker_differ"
  | "lock_busy";

export type ResetResult =
  | { exit: 0; status: "dry_run" | "done" | "noop"; state: ResetState; planned: string[]; completed: string[] }
  | { exit: 1; status: "refused"; code: ResetRefusal; message?: string; state: ResetState | null; planned: string[]; completed: [] }
  | { exit: 2; status: "fault"; step: string; state: ResetState | null; planned: string[]; completed: string[] };

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;
// Cc and Cf (coordinator ruling), plus Zl and Zp: U+2028 and U+2029 are category Zl/Zp, not Cc/Cf, and the ruling names U+2028.
const CONTROL = /\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}/u;
const OPERATOR_MAX = 100;
const REASON_MAX = 500;
const blank = (v: unknown): boolean => typeof v !== "string" || v.trim() === "";
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

type Blob = { exists: boolean; obj: Record<string, unknown> | null; hash: string | null; unreadable: boolean; rawSha: string | null };

/** Read one blob as raw bytes (never as json or text: a non-JSON blob must read as unreadable, not throw, and the hash is of the stored bytes). */
async function readBlob(key: string): Promise<Blob> {
  const store = await portalStore();
  const raw = (await store.get(key, { type: "arrayBuffer" })) as ArrayBuffer | null;
  if (raw === null || raw === undefined) return { exists: false, obj: null, hash: null, unreadable: false, rawSha: null };
  const bytes = new Uint8Array(raw);
  // A decoded copy, for parsing only; the hash below is of `bytes`.
  const text = new TextDecoder("utf-8").decode(bytes);
  let obj: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) obj = v as Record<string, unknown>;
  } catch {
    obj = null;
  }
  const h = obj?.subject_hash;
  const hash = typeof h === "string" && HEX64.test(h) ? h : null;
  return { exists: true, obj, hash, unreadable: hash === null, rawSha: hash === null ? sha256(bytes) : null };
}

async function readState(accountId: string) {
  const rec = await readBlob(claimSubjectKey(accountId));
  const m = await readBlob(claimKey(accountId));
  const status = typeof m.obj?.status === "string" ? (m.obj.status as string) : null;
  const flag = (b: Blob) => (b.unreadable ? { unreadable: true as const, raw_sha256: b.rawSha! } : {});
  return {
    rec,
    m,
    record: { exists: rec.exists, subject_hash: rec.hash, ...flag(rec) },
    marker: { exists: m.exists, status, subject_hash: m.hash, ...flag(m) },
  };
}

/** Why a text field is refused, or null. Counts code points ([...s]), never UTF-16 units. */
function textProblem(name: string, v: string, max: number): string | null {
  if (CONTROL.test(v)) return `${name} contains a control or format character`;
  const t = v.trim();
  if (t === "") return `${name} is empty`;
  if ([...t].length > max) return `${name} exceeds ${max} code points`;
  return null;
}

export async function resetClaimPriority(input: ResetInput, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<ResetResult> {
  const refuse = (code: ResetRefusal, state: ResetState | null = null, planned: string[] = [], message?: string): ResetResult => ({ exit: 1, status: "refused", code, ...(message ? { message } : {}), state, planned, completed: [] });
  const { accountId, expectSubjectHash: expect } = input;
  // An absent flag (empty string) is missing_argument; a present but whitespace-only operator or reason is bad_text (below).
  const absent = (v: unknown) => typeof v !== "string" || v === "";
  if (blank(accountId) || absent(input.operatorName) || absent(input.reason) || blank(expect)) return refuse("missing_argument");
  if (!ACCOUNT.test(accountId)) return refuse("bad_account_id");
  if (expect !== "none" && expect !== "unreadable" && !HEX64.test(expect)) return refuse("bad_expect_hash");
  const opProblem = textProblem("operator", input.operatorName, OPERATOR_MAX);
  if (opProblem) return refuse("bad_text", null, [], opProblem);
  const reasonProblem = textProblem("reason", input.reason, REASON_MAX);
  if (reasonProblem) return refuse("bad_text", null, [], reasonProblem);
  if (input.confirm && (input.commit === null || !COMMIT.test(input.commit))) return refuse("commit_unknown");
  const operator = input.operatorName.trim();
  const reason = input.reason.trim();
  const at = now.toISOString();

  /** The checks and the plan, from one read. Used by the dry run (no lock) and again under the lock. */
  const evaluate = async (): Promise<{ s: Awaited<ReturnType<typeof readState>>; planned: string[]; refusal: ResetRefusal | null; dropRecord: boolean; clearMarker: boolean }> => {
    const s = await readState(accountId);
    const planned: string[] = [];
    const dropRecord = s.rec.exists;
    const clearMarker = s.m.exists && s.marker.status !== "done";
    let refusal: ResetRefusal | null = null;
    // Neither record nor marker: nothing to reset, any (well-formed) expect-hash is a no-op.
    const target = s.rec.exists ? s.rec : s.m.exists ? s.m : null;
    const matches = target === null ? true : expect === "unreadable" ? target.unreadable : target.hash === expect;
    if (!matches) refusal = "subject_mismatch";
    else if (s.marker.status === "done") refusal = "marker_done";
    else if (s.rec.exists && s.m.exists && (s.rec.unreadable !== s.m.unreadable || s.rec.hash !== s.m.hash)) refusal = "record_marker_differ";
    if (dropRecord || clearMarker) planned.push("emit claim_priority_reset");
    if (dropRecord) planned.push("delete claim_subject");
    if (clearMarker) planned.push("raise session floor", ...(s.m.unreadable ? [] : ["free seat row held by this account"]), "delete marker");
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
        const issuer = typeof e.s.rec.obj?.issuer === "string" ? e.s.rec.obj.issuer : typeof e.s.m.obj?.issuer === "string" ? e.s.m.obj.issuer : null;
        if (e.dropRecord || e.clearMarker) {
          // The subject the operator confirmed: the record's, else (no record) the marker's; "unreadable" when that blob names none.
          const target = e.s.rec.exists ? e.s.rec : e.s.m;
          const subject = target.unreadable ? "unreadable" : (target.hash ?? "");
          const unreadableSha = e.s.rec.unreadable || e.s.m.unreadable ? { unreadable_sha256: { record: e.s.rec.rawSha, marker: e.s.m.rawSha } } : {};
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
            ...unreadableSha,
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
            // An unreadable marker names no hash, so there is no seat row to address: skipped (see the header: the lapse cannot
            // reach one either). Nothing is released and nothing is regained (ADR-0159 I3.P1; coordinator ruling 2026-12-20).
            if (!e.s.m.unreadable) {
              step = "free seat row";
              const mh = e.s.m.hash!;
              const held = (await store.get(identityKey_(mh), { type: "json" })) as { user_id?: string } | null;
              if (held?.user_id === accountId) await store.delete(identityKey_(mh));
              completed.push(step);
            }
            step = "delete marker";
            await deleteClaimMarker(accountId, e.s.m.unreadable ? undefined : (e.s.m.hash ?? undefined));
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
