// Persistence adapter for the lifetime record (C-W4-53 slice 2). One row per estate in `estate_lifetime` (store.ts
// migration 2). A transition is written in ONE transaction: the new record and its audit row together, or neither
// (ADR-0165 D5a; ADR-0170 "every transition traced"). Reads fail closed: a row that does not parse or is not a known
// state throws, and the sweep skips that estate (nothing is decided from a record we cannot read).
import { appendAudit } from "../audit";
import type { DatabaseSync } from "../db";
import type { Decision, EstateRecord } from "./types.ts";
import { STATES } from "./types.ts";

export class RecordUnreadable extends Error {}

/** C-W4-18: a record without a profile is never read or written. An unknown value is read (decide refuses every move for
 *  it but ending an open export window, so the machine can still be stopped). */
const hasProfile = (e: Partial<EstateRecord>): boolean => typeof e.profile === "string" && e.profile !== "";

function requireProfile(e: EstateRecord): void {
  if (!hasProfile(e)) throw new RecordUnreadable(`estate ${e.estate_id}: a record without a profile is not written`);
}

function parse(estateId: string, body: unknown): EstateRecord {
  let r: unknown;
  try { r = JSON.parse(String(body)); } catch { throw new RecordUnreadable(`estate ${estateId}: stored record is not JSON`); }
  const e = r as Partial<EstateRecord> | null;
  if (!e || typeof e !== "object" || e.estate_id !== estateId || typeof e.organisation_id !== "string" ||
      !hasProfile(e) || !(STATES as readonly string[]).includes(String(e.state))) {
    throw new RecordUnreadable(`estate ${estateId}: stored record is not a valid lifetime record`);
  }
  return e as EstateRecord;
}

export function estateIds(db: DatabaseSync): string[] {
  return db.prepare("SELECT estate_id FROM estate_lifetime ORDER BY estate_id").all().map((r) => String(r.estate_id));
}

export function loadEstate(db: DatabaseSync, estateId: string): EstateRecord | null {
  const row = db.prepare("SELECT body FROM estate_lifetime WHERE estate_id = ?").get(estateId);
  return row ? parse(estateId, row.body) : null;
}

/** Insert or replace a record (the estate's creation is C-W4-18; this is also its test seam). One transaction, audited. */
export function putEstate(db: DatabaseSync, e: EstateRecord, now: Date): void {
  requireProfile(e);
  inTx(db, () => {
    db.prepare("INSERT OR REPLACE INTO estate_lifetime (estate_id, body, updated_at) VALUES (?, ?, ?)")
      .run(e.estate_id, JSON.stringify(e), now.toISOString());
    appendAudit(db, "lifetime_put", { estate_id: e.estate_id, state: e.state }, now);
  });
}

export interface TransitionTrace { event: string }

/** Write a decided transition: record + audit row in one transaction. Refuses if the stored record is not `prev`. */
export function writeTransition(db: DatabaseSync, d: Decision, next: EstateRecord, trace: TransitionTrace, now: Date): void {
  requireProfile(next);
  inTx(db, () => {
    const cur = db.prepare("SELECT body FROM estate_lifetime WHERE estate_id = ?").get(d.prev.estate_id);
    if (!cur || JSON.stringify(parse(d.prev.estate_id, cur.body)) !== JSON.stringify(d.prev)) {
      throw new Error(`estate ${d.prev.estate_id}: record changed since it was loaded; nothing written`);
    }
    db.prepare("UPDATE estate_lifetime SET body = ?, updated_at = ? WHERE estate_id = ?")
      .run(JSON.stringify(next), now.toISOString(), next.estate_id);
    appendAudit(db, "lifetime_transition", {
      estate_id: next.estate_id, prior_state: d.prev.state, event: trace.event, row: d.row, next_state: next.state,
      stop_reason: next.stop_reason, effects: d.effects.map((x) => x.kind),
      alerts: d.alerts,
    }, now);
  });
}

function inTx(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN");
  try { fn(); db.exec("COMMIT"); } catch (err) { db.exec("ROLLBACK"); throw err; }
}
