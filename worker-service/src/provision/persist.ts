// Store side of the machine (schema version 4): one row per estate, one per job, one per traced call. An estate write
// and its audit row are one transaction; a write from a stale copy (rev moved) is refused.

import { appendAudit } from "../audit";
import type { DatabaseSync } from "../db";
import type { EstateStep, RosterRow } from "./steps.ts";

export interface Provisioning {
  estate_id: string;
  organisation_id: string;
  profile: string;
  grantor: string;
  /** The provision job that created the estate; later calls are traced against it. */
  job_id: string;
  app: string;
  region: string;
  status: "provisioning" | "ready" | "error";
  step: EstateStep;
  attempts: number;
  polls: number;
  error: string | null;
  log: { at: string; step: string; note: string }[];
  volume_id: string | null;
  machine_id: string | null;
  ips: string[];
  url: string | null;
  roster: RosterRow;
  public_keys: Record<string, string>;
  fingerprints: Record<string, string>;
  self_agents: Record<string, { provisioned_at: string }>;
  posture: { enforce: boolean; tool_check: boolean; require_signing: boolean; attest_signing: boolean } | null;
  image: string | null;
  provision_retry: { count: number; next_retry_at: string | null } | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
  ready_at: string | null;
}

/** No figure has an exact source (no rate card in the worker), so none is computed (never estimated). */
export const COST_NOT_COMPUTABLE = "not computable";

export class StaleWrite extends Error {}

export function inTx(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try { fn(); db.exec("COMMIT"); } catch (err) { db.exec("ROLLBACK"); throw err; }
}

export interface Loaded { e: Provisioning; rev: number }

export function loadProvisioning(db: DatabaseSync, estateId: string): Loaded | null {
  const row = db.prepare("SELECT body, rev FROM provision_estates WHERE estate_id = ?").get(estateId);
  return row ? { e: JSON.parse(String(row.body)) as Provisioning, rev: Number(row.rev) } : null;
}

export function provisioningIds(db: DatabaseSync): string[] {
  return db.prepare("SELECT estate_id FROM provision_estates ORDER BY estate_id").all().map((r) => String(r.estate_id));
}

export function hasOrganisation(db: DatabaseSync, organisationId: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS n FROM provision_estates WHERE organisation_id = ?").get(organisationId));
}

/** Caller holds a transaction. */
export function insertProvisioning(db: DatabaseSync, e: Provisioning, now: Date): void {
  db.prepare("INSERT INTO provision_estates (estate_id, organisation_id, rev, body) VALUES (?, ?, 1, ?)")
    .run(e.estate_id, e.organisation_id, JSON.stringify(e));
  appendAudit(db, "provision_state", stateRef(e), now);
}

const stateRef = (e: Provisioning) => ({ estate_id: e.estate_id, status: e.status, step: e.step, attempts: e.attempts });

export function saveProvisioning(db: DatabaseSync, l: Loaded, now: Date): void {
  l.e.updated_at = now.toISOString();
  inTx(db, () => {
    const r = db.prepare("UPDATE provision_estates SET body = ?, rev = ? WHERE estate_id = ? AND rev = ?")
      .run(JSON.stringify(l.e), l.rev + 1, l.e.estate_id, l.rev);
    if (Number(r.changes) !== 1) throw new StaleWrite(`estate ${l.e.estate_id}: written by another driver`);
    appendAudit(db, "provision_state", stateRef(l.e), now);
  });
  l.rev += 1;
}

export interface JobRef { job_id: string; type: string; organisation_id: string; estate_id: string | null }

export function hasJob(db: DatabaseSync, jobId: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS n FROM provision_jobs WHERE job_id = ?").get(jobId));
}

/** Open a job's trace. `inputs` holds ids and record facts only. Caller may hold a transaction. */
export function openJob(db: DatabaseSync, job: JobRef, inputs: Record<string, unknown>, now: Date): void {
  db.prepare("INSERT INTO provision_jobs (job_id, type, organisation_id, estate_id, inputs, cost, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(job.job_id, job.type, job.organisation_id, job.estate_id, JSON.stringify(inputs), COST_NOT_COMPUTABLE, now.toISOString());
}

/** The one audit row of a job, written with its outcome. A job already closed is left as it is. */
export function closeJob(db: DatabaseSync, jobId: string, outcome: string, code: string | null, now: Date): void {
  inTx(db, () => {
    const j = db.prepare("SELECT type, organisation_id, estate_id, cost FROM provision_jobs WHERE job_id = ? AND outcome IS NULL").get(jobId);
    if (!j) return;
    db.prepare("UPDATE provision_jobs SET outcome = ?, code = ?, closed_at = ? WHERE job_id = ?").run(outcome, code, now.toISOString(), jobId);
    const calls = Number(db.prepare("SELECT count(*) AS n FROM provision_calls WHERE job_id = ?").get(jobId)?.n);
    appendAudit(db, "provision_job", { job_id: jobId, type: j.type, organisation_id: j.organisation_id,
      estate_id: j.estate_id, outcome, code, calls, cost: j.cost }, now);
  });
}

/** A call is written before it is made, so one cut off by a crash shows with no result. */
export function traceCall(db: DatabaseSync, jobId: string, call: string, detail: string, now: Date): (ok: boolean) => void {
  const r = db.prepare("INSERT INTO provision_calls (job_id, at, call, detail) VALUES (?, ?, ?, ?)")
    .run(jobId, now.toISOString(), call, detail);
  return (ok) => { db.prepare("UPDATE provision_calls SET ok = ? WHERE seq = ?").run(ok ? 1 : 0, r.lastInsertRowid); };
}

export interface Trace {
  inputs: Record<string, unknown>;
  calls: { at: string; call: string; detail: string; ok: boolean | null }[];
  cost: string;
  outcome: string | null;
  code: string | null;
}

export function jobTrace(db: DatabaseSync, jobId: string): Trace | null {
  const j = db.prepare("SELECT inputs, cost, outcome, code FROM provision_jobs WHERE job_id = ?").get(jobId);
  if (!j) return null;
  const calls = db.prepare("SELECT at, call, detail, ok FROM provision_calls WHERE job_id = ? ORDER BY seq").all(jobId)
    .map((c) => ({ at: String(c.at), call: String(c.call), detail: String(c.detail), ok: c.ok === null ? null : c.ok === 1 }));
  return { inputs: JSON.parse(String(j.inputs)), calls, cost: String(j.cost),
    outcome: j.outcome === null ? null : String(j.outcome), code: j.code === null ? null : String(j.code) };
}
