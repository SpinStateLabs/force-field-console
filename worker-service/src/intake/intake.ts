// C-W4-51 job intake (ADR-0165 D4a). The worker takes no inbound traffic: it takes the next job from a queue the
// Console writes, and runs the C5 section 2 checks in order. A job is a hint: nothing in it grants anything. Only a job
// that passed every check reaches the seam (C-W4-52), with the verified record where the type needs one.
// DEFAULT OFF: `enabled` must be exactly true (see intakeEnabled); anything else takes nothing. Nothing calls pollOnce
// from main.ts, and there is no queue or feed adapter yet.

import { createHash } from "node:crypto";
import { appendAudit } from "../audit";
import type { DatabaseSync } from "../db";
import { loadEstate } from "../lifetime/persist.ts";
import type { IntakeConfig } from "./config.ts";
import { verifyJob, type Claims } from "./job.ts";
import { RecordError, verifyRecord, type RecordBody, type StoredRecord, type VerifiedRecord as Checked } from "./record.ts";
import { JOB_TYPES, NEEDS_RECORD, type JobType, type RefusalCode } from "./refusals.ts";

export interface Job extends Claims { type: JobType }
export type VerifiedRecord = Readonly<RecordBody>;

/** The C-W4-52 seam (C5 section 4). `record` is non-null exactly for provision, upgrade and resume. */
export interface JobSeam { accept(job: Job, record: VerifiedRecord | null): Promise<void> }
/** The queue the Console writes and the worker reads: the next signed job, or null. */
export interface QueuePort { take(): Promise<string | null> }
/** The entitlement feed (C-W3-17), pulled with the worker's own credential. Null = no record. */
export interface FeedPort { pull(organisationId: string, audience: string): Promise<Uint8Array | null> }
/** The D4b proof check of set-customer-key (C5 check 6): a refusal code, or null when it passes. Not built. */
export interface ProofPort { verify(job: Job, nowS: number): Promise<string | null> }

export interface IntakeDeps {
  enabled: boolean;
  db: DatabaseSync;
  lease: { guardAct(): void };
  config: IntakeConfig;
  nowS(): number;
  queue: QueuePort;
  feed: FeedPort;
  seam: JobSeam;
  proof?: ProofPort;
  alert(message: string): void;
}

export type Result =
  | { outcome: "disabled" | "no_lease" | "idle" | "accepted" | "handoff_failed" }
  | { outcome: "refused"; code: RefusalCode };

/** On only for the exact value "on" (fail closed on anything else, including unset). */
export const intakeEnabled = (env: Record<string, string | undefined>): boolean => env.WORKER_JOB_INTAKE === "on";

class Refuse extends Error {
  constructor(readonly code: RefusalCode, readonly detail?: string) { super(code); }
}

function leaseHeld(lease: IntakeDeps["lease"]): boolean {
  try { lease.guardAct(); return true; } catch { return false; }
}

function inTx(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try { fn(); db.exec("COMMIT"); } catch (err) { db.exec("ROLLBACK"); throw err; }
}

/** Check 4. Records the nonce and job_id, with its audit row, or refuses because either was seen. */
function useNonce(db: DatabaseSync, c: Claims, nowS: number, maxLifetimeS: number): void {
  inTx(db, () => {
    if (db.prepare("SELECT 1 AS seen FROM intake_nonces WHERE nonce = ? OR job_id = ?").get(c.nonce, c.job_id)) {
      throw new Refuse("job_replayed");
    }
    // A row is kept for the job's whole life and one maximum lifetime more; check 3 refuses the job before then.
    db.prepare("DELETE FROM intake_nonces WHERE expires_at < ?").run(nowS - maxLifetimeS);
    db.prepare("INSERT INTO intake_nonces (nonce, job_id, expires_at) VALUES (?, ?, ?)").run(c.nonce, c.job_id, c.exp);
    appendAudit(db, "job_received", { job_id: c.job_id }, new Date(nowS * 1000));
  });
}

/** The rules of C5 section 1 that depend on the type, then the estate-to-organisation binding in the worker's own
 *  records (never from the job alone). */
function checkFieldsAndBinding(db: DatabaseSync, job: Job): void {
  const forUser = job.type === "set-customer-key";
  if ((job.type === "provision") !== (job.estate_id === null) || forUser !== (job.user_id !== null) ||
      (forUser ? !job.payload : job.payload !== undefined || job.proof !== undefined)) throw new Refuse("job_fields_invalid");
  if (job.estate_id === null) return;
  let owner: string | undefined;
  try { owner = loadEstate(db, job.estate_id)?.organisation_id; } catch { owner = undefined; }
  if (owner !== job.organisation_id) throw new Refuse("estate_not_bound");
}

async function checkProof(deps: IntakeDeps, job: Job, nowS: number): Promise<void> {
  if (!job.proof) throw new Refuse("proof_missing");
  if (deps.config.proofAuthMaxAgeS === null) throw new Refuse("proof_max_age_unset");
  if (!deps.proof) throw new Refuse("proof_unverifiable");
  let answer: string | null;
  try { answer = await deps.proof.verify(job, nowS); } catch { throw new Refuse("proof_refused"); }
  if (answer !== null) throw new Refuse("proof_refused", answer);
}

// C1 code -> refusal. Anything not listed is record_unverifiable.
const BY_C1: Record<string, RefusalCode> = {
  wrong_audience: "record_wrong_audience",
  wrong_organisation: "record_mismatch", wrong_mode: "record_mismatch", wrong_product: "record_mismatch",
  expired: "record_stale", lower_sequence: "record_stale", equal_sequence_different_body: "record_stale",
  issue_time_older: "record_stale",
};

/** Raise the stored sequence to an authentic record's, with its audit row; never lower it, nor the issue time. A
 *  record issued in the future raises the sequence only, so it cannot set an issue-time floor nothing can reach; the
 *  same record pulled once its issue time has arrived raises the floor then. */
function remember(db: DatabaseSync, organisationId: string, audience: string, record: Checked,
                  held: StoredRecord | null, latestIssueS: number, nowS: number): void {
  const { sequence, issued_at, status } = record.body;
  const floor = Math.max(held?.issued_at ?? 0, issued_at > latestIssueS ? 0 : issued_at);
  const raisesFloor = held !== null && sequence === held.sequence && record.bodySha256 === held.body_sha256 &&
    floor > held.issued_at;
  if (held && sequence <= held.sequence && !raisesFloor) return;
  inTx(db, () => {
    db.prepare("INSERT OR REPLACE INTO intake_records (organisation_id, audience, sequence, issued_at, body_sha256) VALUES (?, ?, ?, ?, ?)")
      .run(organisationId, audience, sequence, floor, record.bodySha256);
    appendAudit(db, "entitlement_seen", { organisation_id: organisationId, sequence, status,
      body_sha256: record.bodySha256 }, new Date(nowS * 1000));
  });
}

/** Check 7. Pull, verify (C1), remember the newest authentic record seen, and require a paid one. */
async function paidRecord(deps: IntakeDeps, job: Job, nowS: number): Promise<Checked> {
  const { audience, pins } = deps.config;
  if (audience === null) throw new Refuse("audience_unset");
  if (pins === null || pins.audience !== audience) throw new Refuse("entitlement_unconfigured");
  let wire: Uint8Array | null;
  try { wire = await deps.feed.pull(job.organisation_id, audience); } catch { throw new Refuse("feed_unavailable"); }
  if (!wire) throw new Refuse("record_absent");
  const row = deps.db.prepare("SELECT sequence, issued_at, body_sha256 FROM intake_records WHERE organisation_id = ? AND audience = ?")
    .get(job.organisation_id, audience);
  const store: StoredRecord | null = row ? { sequence: Number(row.sequence), issued_at: Number(row.issued_at),
    body_sha256: String(row.body_sha256), restored: false } : null;
  const seen = (r: Checked) =>
    remember(deps.db, job.organisation_id, audience, r, store, nowS + pins.skewS, nowS);
  let record: Checked;
  try {
    record = verifyRecord(wire, {
      keys: pins.keys, audience, organisationId: job.organisation_id, mode: pins.mode, nowS,
      audiences: new Map([[audience, { products: pins.products, standalone: false, trialProducts: new Set<string>() }]]),
      maxGrantWindowS: pins.maxGrantWindowS, skewS: pins.skewS, schemaVersion: pins.schemaVersion, store, freshPull: true,
    });
  } catch (err) {
    if (!(err instanceof RecordError)) throw new Refuse("record_unverifiable");
    // The same record pulled again (same sequence, same body, re-verified just now) is the record in force.
    if (err.code === "equal_sequence" && err.verified) record = err.verified;
    else {
      // Recorded BEFORE the refusal, so an older granting record cannot come back (ADR-0161 E11). One exception: a
      // granting record with an older issue time, which a second pull would otherwise accept as the one held.
      if (err.authentic && !(err.code === "issue_time_older" && err.authentic.grants)) seen(err.authentic);
      // A trialing or past_due record issued as a grant: not paid here (GR1).
      if (err.code === "grant_rule" && (err.status === "trialing" || err.status === "past_due")) throw new Refuse("record_unpaid", err.code);
      throw new Refuse(BY_C1[err.code] ?? "record_unverifiable", err.code);
    }
  }
  // Also before the paid decision, so a removing record blocks an older granting one.
  seen(record);
  if (!record.grants) throw new Refuse("record_unpaid");
  return record;
}

async function check(deps: IntakeDeps, token: string, nowS: number, seen: { job?: Job }):
    Promise<{ job: Job; record: Checked | null }> {
  const { keys, typ, maxLifetimeS, skewS } = deps.config;
  if (keys === null || typ === null || maxLifetimeS === null || skewS === null) throw new Refuse("intake_unconfigured");
  const verified = verifyJob(token, { keys, typ, maxLifetimeS, skewS }, nowS); // checks 1 to 3
  if (!verified.ok) throw new Refuse(verified.code);
  const job = verified.claims as Job;
  seen.job = job;
  useNonce(deps.db, job, nowS, maxLifetimeS); // 4
  if (!(JOB_TYPES as readonly string[]).includes(job.type)) throw new Refuse("job_unknown_type"); // 5
  checkFieldsAndBinding(deps.db, job);
  if (job.type === "set-customer-key") await checkProof(deps, job, nowS); // 6
  return { job, record: NEEDS_RECORD.has(job.type) ? await paidRecord(deps, job, nowS) : null }; // 7
}

/** What an audit row may say about a job: ids only. Never the payload, the proof, the nonce or the token; and nothing
 *  claimed by a job whose signature did not verify. */
function reference(token: string, job: Job | undefined): Record<string, unknown> {
  const digest = { token_sha256: createHash("sha256").update(token).digest("hex") };
  if (!job) return digest;
  return { ...digest, job_id: job.job_id, organisation_id: job.organisation_id, estate_id: job.estate_id,
    type: (JOB_TYPES as readonly string[]).includes(job.type) ? job.type : "unknown" };
}

/** Take at most one job and decide it. */
export async function pollOnce(deps: IntakeDeps): Promise<Result> {
  if (deps.enabled !== true) return { outcome: "disabled" };
  if (!leaseHeld(deps.lease)) return { outcome: "no_lease" };
  const token = await deps.queue.take();
  if (token === null) return { outcome: "idle" };
  const nowS = deps.nowS();
  const at = new Date(nowS * 1000);
  const seen: { job?: Job } = {};
  let passed: { job: Job; record: Checked | null };
  try {
    passed = await check(deps, token, nowS, seen);
    // The checks awaited the feed: the lease can have lapsed meanwhile (D5d). No handoff without it.
    if (!leaseHeld(deps.lease)) throw new Refuse("lease_lost");
  } catch (err) {
    if (!(err instanceof Refuse)) throw err;
    appendAudit(deps.db, "job_refused", { ...reference(token, seen.job), code: err.code, detail: err.detail }, at);
    deps.alert(`job refused: ${err.code}`);
    return { outcome: "refused", code: err.code };
  }
  const { job, record } = passed;
  const ref = reference(token, job);
  // Audited before the handoff: the nonce is used, so the job is handed over at most once.
  appendAudit(deps.db, "job_accepted", { ...ref, sequence: record?.body.sequence, body_sha256: record?.bodySha256 }, at);
  try {
    await deps.seam.accept(job, record?.body ?? null);
  } catch {
    appendAudit(deps.db, "job_handoff_failed", ref, at);
    deps.alert(`job handoff failed: ${job.job_id}`);
    return { outcome: "handoff_failed" };
  }
  return { outcome: "accepted" };
}
