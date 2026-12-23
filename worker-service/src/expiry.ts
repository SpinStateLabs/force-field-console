// Sandbox expiry clock (C-W4-27; ADR-0170 T1-T4, T7, T15, rows 2, 2b, 3, 7; FFE
// specs/contracts/C4-estate-record-and-stop-contract.md). This module owns the timers only: the clock start, the day-30
// expiry decision and the export-window notice. The stop transition, the stop notice and the gateway answer belong to
// ./lifetime (row 7 is in its table). Every write goes through lifetime/persist.ts writeTransition: record and audit row
// in one transaction, refused if the stored record changed since it was read.
//
// Not built here (owed, see README): the real machine, mail and billing adapters behind the ports, the notice signer,
// the ready-assertion signer, row 2a (branch 1b, ADR-0170 row 1b), and starting the sweeper from main.ts.

import { appendAudit } from "./audit";
import type { DatabaseSync } from "./db";
import { alertedFor, apply, reassertGateway, reassertStop, restartRunning, type Ports as LifetimePorts } from "./lifetime/apply";
import { bounded, boundPorts, PORT_TIMEOUT_MS } from "./lifetime/bounded";
import { acceptedMatches, decide, noticeRecorded } from "./lifetime/decide";
import { estateIds, loadEstate, writeTransition } from "./lifetime/persist";
import { SANDBOX_SECONDS, type EstateRecord, type NoticeAccepted, type ReadyAsserted } from "./lifetime/types";
import { sweepSerial, type Serial } from "./serial";

export const DAY_S = 86_400;
export const EXPORT_WINDOW_START_DAYS = 22; // window [ready_at + 22 d, ready_at + 29 d): days 23-29 (ADR-0170 T4)
export const EXPORT_WINDOW_END_DAYS = 29;
/** Epoch seconds above this are refused as milliseconds misread as seconds (C4 section 0: times are seconds). */
export const MAX_EPOCH_S = 99_999_999_999;
export const HIGH_WATER_KEY = "sweep_high_water"; // meta row: wall time of the last sweep that passed the clock checks

export const TEMPLATE_EXPORT_WINDOW = "estate_export_window_open"; // FFE mail_templates (FFE PR 233); wording [placeholder]

/** Wall time in integer epoch seconds. Separate from the lease's boot clock (clock.ts), which is used here only to
 *  cross-check how far the wall clock moved. */
export interface WallClock { nowEpochS(): number }
export interface BootClock { nowS(): number }

export interface Ports {
  /** The lifetime effect ports for one estate (machine stop/start, gateway, add-ons, stop notice). Each is idempotent. */
  effects(estate: EstateRecord): Omit<LifetimePorts, "leaseHeld" | "alert">;
  /** Signed C-W2-30 request for the export-window notice. Resolves only with an accepted record; a refusal (409
   *  replayed, 503 unavailable, anything else) rejects and nothing is stored. */
  notice(estate: EstateRecord, templateId: string, requestId: string): Promise<NoticeAccepted>;
  /** Signed ready assertion to billingd (row 2). Resolves only with billingd's acceptance. */
  assertReady(estate: EstateRecord): Promise<ReadyAsserted>;
  /** Fresh read of paid state: "paid_upgrade" when an Individual subscription is paid for this estate. Rejects when
   *  billing cannot be read (row 7: stop anyway). Any other answer is not understood: no stop, alert. */
  paidState(estate: EstateRecord): Promise<"paid_upgrade" | "not_upgraded">;
  /** A time reference independent of this host's wall clock, in epoch seconds; null when there is none. A new process
   *  does nothing until this agrees with the wall clock. */
  trustedTime(): Promise<number | null>;
  /** LeaseManager.guardAct (ADR-0170 row 22): throws when the lease is not live. */
  guardAct(): void;
  alert(code: string, message: string, estateId?: string): void;
  newRequestId(): string;
}

export class ExpiryRefused extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function epochS(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > MAX_EPOCH_S) {
    throw new ExpiryRefused("bad_time", `${name} is not integer epoch seconds`);
  }
  return v;
}

/** X2-style open values: the sweep interval and the skew tolerance (ADR-0170 T4, section 5); an unset, empty,
 *  non-integer or placeholder value refuses, and the sweeper does not start. */
export interface SweeperConfig { intervalS: number; skewToleranceS: number }
export function loadSweeperConfig(env: Record<string, string | undefined>): SweeperConfig {
  const pos = (name: string): number => {
    const v = env[name];
    const n = typeof v === "string" && /^[1-9][0-9]*$/.test(v) ? Number(v) : NaN;
    if (!Number.isSafeInteger(n)) throw new ExpiryRefused("open_value_unset", `${name} is unset or not a positive integer`);
    return n;
  };
  return { intervalS: pos("WORKER_SWEEP_INTERVAL_S"), skewToleranceS: pos("WORKER_SWEEP_SKEW_TOLERANCE_S") };
}

/** The expiry sweeper runs only for the exact value "on" (default off, like the lifetime reconciler). */
export const sweeperEnabled = (env: Record<string, string | undefined>): boolean => env.WORKER_EXPIRY_SWEEPER === "on";

const errText = (e: unknown): string => (e instanceof Error ? e.message : "unknown error");

function load(db: DatabaseSync, estateId: string): EstateRecord {
  const e = loadEstate(db, estateId);
  if (!e) throw new ExpiryRefused("no_estate", "no stored record");
  return e;
}

/** A write of this module's own (no table effects): compare-and-swap on `prev`, with its audit row. */
function commit(db: DatabaseSync, prev: EstateRecord, next: EstateRecord, event: string, row: string | null, nowS: number): void {
  writeTransition(db, { prev, next, effects: [], alerts: [], row }, next, { event }, new Date(nowS * 1000));
}

/** Rows 2 and 2b, provisioning -> running. Sets ready_at, and for a Sandbox expires_at = ready_at + 30 d, once.
 *  A removing record in force (row 2b) refuses: the clock never starts and no ready assertion is sent; the reconciler
 *  applies its stop row. The ready assertion is sent after the commit; if it fails the sweeper retries it. */
export async function markReady(db: DatabaseSync, ports: Ports, estateId: string, nowS: number,
                                removingRecordInForce: boolean, timeoutMs = PORT_TIMEOUT_MS): Promise<EstateRecord> {
  epochS("now", nowS);
  const rec = load(db, estateId);
  if (rec.state !== "provisioning") throw new ExpiryRefused("not_provisioning", `state is ${rec.state}`);
  if (rec.ready_at !== null || rec.expires_at !== null) throw new ExpiryRefused("clock_already_set", "ready_at is set once");
  if (removingRecordInForce || rec.pending_stop_reason) {
    throw new ExpiryRefused("removing_record_in_force", "row 2b: provisioning completes into stopped (lifetime); clock not started");
  }
  ports.guardAct(); // the clock start is written only under a live lease
  const next: EstateRecord = {
    ...rec,
    state: "running",
    ready_at: nowS,
    expires_at: rec.profile === "sandbox" ? nowS + SANDBOX_SECONDS : null,
    ready_asserted: null, // owed until billingd accepts it
  };
  commit(db, rec, next, "ready", "2", nowS);
  const failed = await sendReadyAssertion(db, ports, estateId, nowS, timeoutMs);
  if (failed !== null) ports.alert("ready_assertion_failed", failed, estateId);
  return load(db, estateId);
}

/** null: nothing failed. Otherwise why the assertion is still owed. */
async function sendReadyAssertion(db: DatabaseSync, ports: Ports, estateId: string, nowS: number, timeoutMs: number): Promise<string | null> {
  try {
    ports.guardAct();
    const rec = load(db, estateId);
    const accepted = await bounded("assertReady", timeoutMs, () => ports.assertReady(rec));
    ports.guardAct();
    const cur = load(db, estateId); // re-read: the record may have moved while billingd answered
    if (cur.ready_at !== rec.ready_at || cur.ready_asserted) return null;
    commit(db, cur, { ...cur, ready_asserted: accepted }, "ready_asserted", null, nowS);
    return null;
  } catch (err) {
    return errText(err);
  }
}

/** Row 3: final provisioning failure. Terminal; the clock never starts. */
export function markProvisionFailed(db: DatabaseSync, estateId: string, nowS: number): EstateRecord {
  epochS("now", nowS);
  const rec = load(db, estateId);
  if (rec.state !== "provisioning") throw new ExpiryRefused("not_provisioning", `state is ${rec.state}`);
  const next: EstateRecord = { ...rec, state: "provision-failed", ready_at: null, expires_at: null };
  commit(db, rec, next, "provision_failed", "3", nowS);
  return next;
}

type Paid = "paid_upgrade" | "not_upgraded" | "unavailable";

/** The sweeper (ADR-0170 T2 level-triggered: every sweep re-applies the rows). Each estate is read again immediately
 *  before it is acted on, and every write is compare-and-swap, so a change made while a port call was out is never
 *  overwritten. One estate's failure never stops the sweep of the others. An unverified or jumped clock refuses the
 *  whole sweep. */
export class ExpirySweeper {
  private last: { wall: number; boot: number } | null = null;
  private running = false;
  private readonly timeoutMs: number;
  private readonly assertionAlerted = new Set<string>(); // one alert per estate while its ready assertion keeps failing

  constructor(private readonly o: {
    db: DatabaseSync; ports: Ports; wall: WallClock; boot: BootClock; config: SweeperConfig; portTimeoutMs?: number; serial?: Serial;
  }) {
    this.timeoutMs = o.portTimeoutMs ?? PORT_TIMEOUT_MS;
  }

  private bounded<T>(name: string, call: () => T | Promise<T>): Promise<T> {
    return bounded(name, this.timeoutMs, call);
  }

  private highWater(): number {
    const row = this.o.db.prepare("SELECT v FROM meta WHERE k = ?").get(HIGH_WATER_KEY);
    return row ? epochS(HIGH_WATER_KEY, Number(row.v)) : 0;
  }

  /** Audited on a process's first good sweep only; later sweeps move the value without a row each time. */
  private saveHighWater(wall: number, audit: boolean): void {
    const { db } = this.o;
    db.exec("BEGIN");
    try {
      db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(HIGH_WATER_KEY, String(wall));
      if (audit) appendAudit(db, HIGH_WATER_KEY, { wall }, new Date(wall * 1000));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Clock check. A new process acts only once an independent time reference agrees with the wall clock. After that:
   *  backward is below the stored high-water mark (kept across restarts); forward is the wall clock moving more than the
   *  boot clock (plus tolerance) since the last good sweep, which would stop a Sandbox early. */
  private async checkClocks(): Promise<number | null> {
    const { ports, config } = this.o;
    try {
      let reference: number | null = null;
      if (!this.last) {
        try { reference = await this.bounded("trustedTime", () => ports.trustedTime()); } catch { reference = null; }
      }
      const wall = epochS("now", this.o.wall.nowEpochS());
      const boot = this.o.boot.nowS();
      const highWater = this.highWater();
      if (wall < highWater) {
        ports.alert("clock_backward", `wall clock ${wall} below ${highWater}: sweep refused`);
        return null;
      }
      if (!this.last) {
        if (!Number.isSafeInteger(reference) || Math.abs(wall - (reference as number)) > config.skewToleranceS) {
          ports.alert("clock_unverified", `wall clock ${wall}, independent reference ${reference}: sweep refused`);
          return null;
        }
      } else {
        const wallMoved = wall - this.last.wall;
        const bootMoved = boot - this.last.boot;
        if (Math.abs(wallMoved - bootMoved) > config.skewToleranceS) {
          // No re-baseline: every later sweep is judged against the last agreeing baseline, so a jump keeps refusing
          // (alerting each sweep) until the wall clock agrees again.
          ports.alert("clock_skew", `wall moved ${wallMoved}s, boot moved ${bootMoved}s: sweep refused`);
          return null;
        }
      }
      this.saveHighWater(wall, this.last === null);
      this.last = { wall, boot };
      return wall;
    } catch (err) {
      ports.alert("clock_refused", errText(err));
      return null;
    }
  }

  /** One sweep at a time: an overlapping call is refused, never interleaved (no duplicate notices or competing writes). */
  async sweep(): Promise<void> {
    if (this.running) {
      this.o.ports.alert("sweep_overlap", "a sweep is still running: this one is refused");
      return;
    }
    this.running = true;
    try {
      await (this.o.serial ?? sweepSerial).run(async () => {
        const now = await this.checkClocks(); // read inside the lock, so it is not stale after a wait
        if (now !== null) await this.eachEstate((id) => this.one(id, now));
        // The answer follows the stored record, not the clock, so it is re-sent even when the clock is refused.
        await this.eachEstate((id) => {
          const stored = load(this.o.db, id);
          return reassertGateway(stored, this.lifetimePorts(stored), alertedFor(this.o.db));
        });
      });
    } finally {
      this.running = false;
    }
  }

  private async eachEstate(act: (id: string) => Promise<void>): Promise<void> {
    for (const id of estateIds(this.o.db)) {
      try {
        await act(id);
      } catch (err) {
        this.o.ports.alert("sweep_estate_failed", errText(err), id);
      }
    }
  }

  private async one(id: string, now: number): Promise<void> {
    const { db, ports } = this.o;
    let rec = load(db, id);
    if (rec.state === "running" && rec.ready_at !== null && rec.ready_asserted === null) {
      const failed = await sendReadyAssertion(db, ports, id, now, this.timeoutMs);
      if (failed === null) this.assertionAlerted.delete(id);
      else if (!this.assertionAlerted.has(id)) {
        this.assertionAlerted.add(id);
        ports.alert("ready_assertion_failed", `${failed}; retried every sweep`, id);
      }
      rec = load(db, id);
    }
    if (rec.stop_intent) return this.converge(rec, now);
    if (rec.state !== "running" || rec.profile !== "sandbox") return;
    const readyAt = epochS("ready_at", rec.ready_at);
    const expiresAt = epochS("expires_at", rec.expires_at);
    if (expiresAt !== readyAt + SANDBOX_SECONDS) {
      ports.alert("timer_mismatch", "expires_at is not ready_at + 30 d: no action", id);
      return;
    }
    if (now >= expiresAt) return this.expire(rec, now);
    // Only inside the window: a late "export now" notice after ready_at + 29 d would be false (fail closed: unsent).
    const inExportWindow = now >= readyAt + EXPORT_WINDOW_START_DAYS * DAY_S && now < readyAt + EXPORT_WINDOW_END_DAYS * DAY_S;
    if (inExportWindow && !noticeRecorded(rec, "export_window")) await this.exportNotice(rec, now);
  }

  /** The paid read before row 7. null: an answer that is not understood, so nothing is stopped (fail closed). */
  private async paid(rec: EstateRecord): Promise<Paid | null> {
    let answer: unknown;
    try {
      answer = await this.bounded("paidState", () => this.o.ports.paidState(rec));
    } catch {
      return "unavailable"; // row 7: billing read unavailable, stop anyway
    }
    if (answer === "paid_upgrade" || answer === "not_upgraded") return answer;
    this.o.ports.alert("paid_state_unknown", `paid state read answered ${String(answer)}: not stopped`, rec.estate_id);
    return null;
  }

  /** Row 7. A fresh paid read showing an upgrade defers to row 6 (C-W4-30), alerting every sweep; an unreadable billing
   *  answer stops anyway. The record is read again after the paid read, and the stop is asked only after the intent to
   *  stop is stored, so a lost answer is found and settled by a later sweep. */
  private async expire(seen: EstateRecord, now: number): Promise<void> {
    const { db, ports } = this.o;
    const billing = await this.paid(seen);
    if (billing === null) return;
    if (billing === "paid_upgrade") {
      ports.alert("expiry_deferred_upgrade", "paid upgrade seen at expiry: row 6 (C-W4-30) applies; not stopped", seen.estate_id);
      return;
    }
    try {
      ports.guardAct();
    } catch (err) {
      ports.alert("expiry_stop_failed", `stop not made, estate keeps running: ${errText(err)}`, seen.estate_id);
      return;
    }
    const rec = load(db, seen.estate_id);
    if (decide(rec, { type: "timer" }, now).row !== "7") return; // it changed while billing answered
    const intent: EstateRecord = { ...rec, stop_intent: { reason: "expired", at: now } };
    commit(db, rec, intent, "stop_intent", "7", now);
    await this.stop(intent, now);
  }

  /** Runs row 7's effects through the lifetime executor and writes its result. Anything short of a written stop leaves
   *  the intent in place for the next sweep. */
  private async stop(rec: EstateRecord, now: number): Promise<void> {
    const { db, ports } = this.o;
    const d = decide(rec, { type: "timer" }, now);
    const applied = await apply(d, this.lifetimePorts(rec), now, alertedFor(db));
    if (!applied.applied) {
      ports.alert("expiry_stop_failed", "stop not confirmed: intent kept, retried next sweep", rec.estate_id);
      return;
    }
    try {
      ports.guardAct();
      writeTransition(db, d, applied.record, { event: "expiry" }, new Date(now * 1000));
    } catch (err) {
      ports.alert("expiry_stop_not_written", `${errText(err)}; intent kept, settled next sweep`, rec.estate_id);
    }
  }

  /** A stored stop intent means a stop may have reached the machine without being written. Still due: finish it. Not due
   *  any more (upgraded, or a paid upgrade is now seen): bring the machine back to what the record says. */
  private async converge(rec: EstateRecord, now: number): Promise<void> {
    const { db, ports } = this.o;
    const id = rec.estate_id;
    if (rec.state !== "running") { // another writer has moved the estate on: that state owns the machine
      ports.guardAct();
      commit(db, rec, { ...rec, stop_intent: null }, "stop_intent_cleared", null, now);
      return;
    }
    if (decide(rec, { type: "timer" }, now).row === "7") {
      const billing = await this.paid(rec);
      if (billing === null) return;
      if (billing !== "paid_upgrade") {
        ports.guardAct();
        const cur = load(db, id);
        if (JSON.stringify(cur) === JSON.stringify(rec)) await this.stop(cur, now);
        return;
      }
    }
    await this.restart(id, now);
  }

  private async restart(id: string, now: number): Promise<void> {
    const { db, ports } = this.o;
    ports.alert("stop_unconfirmed_restarting", "a stop was asked but the estate is to keep running: starting the machine; check add-ons", id);
    try {
      ports.guardAct();
      const rec = load(db, id);
      if (rec.state !== "running") return; // stopped meanwhile: the next sweep clears the intent
      const effects = this.lifetimePorts(rec);
      await restartRunning(effects);
      ports.guardAct();
      let cur = load(db, id);
      if (cur.state !== "running") { // stopped by another writer while starting: the record wins
        await reassertStop(cur.stop_reason, effects);
        cur = load(db, id);
      }
      if (cur.stop_intent) commit(db, cur, { ...cur, stop_intent: null }, "stop_intent_cleared", null, now);
    } catch (err) {
      ports.alert("reconcile_start_failed", `${errText(err)}; retried next sweep`, id);
    }
  }

  private lifetimePorts(rec: EstateRecord): LifetimePorts {
    const { ports } = this.o;
    return boundPorts({
      ...ports.effects(rec),
      leaseHeld: () => { try { ports.guardAct(); return true; } catch { return false; } },
      alert: (message) => ports.alert("lifetime", message, rec.estate_id),
    }, this.timeoutMs);
  }

  /** One-shot informational notice (T7): stamped only with the accepted record; any refusal alerts and is retried with a
   *  new request id next sweep (a duplicate mail is accepted, a missing one is not). */
  private async exportNotice(seen: EstateRecord, now: number): Promise<void> {
    const { db, ports } = this.o;
    const id = seen.estate_id;
    const requestId = ports.newRequestId();
    let accepted: NoticeAccepted;
    try {
      ports.guardAct();
      const rec = load(db, id);
      if (rec.state !== "running" || rec.profile !== "sandbox" || rec.ready_at !== seen.ready_at) return;
      accepted = await this.bounded("notice", () => ports.notice(rec, TEMPLATE_EXPORT_WINDOW, requestId));
    } catch (err) {
      ports.alert("notice_not_sent", `${TEMPLATE_EXPORT_WINDOW}: ${errText(err)}`, id);
      return;
    }
    if (!acceptedMatches(accepted, requestId, TEMPLATE_EXPORT_WINDOW)) {
      ports.alert("notice_not_sent", `${TEMPLATE_EXPORT_WINDOW}: accepted record names ${accepted.template_id} / ${accepted.request_id}`, id);
      return;
    }
    ports.guardAct();
    const cur = load(db, id); // the mail went out: record it on whatever the estate is now
    commit(db, cur, {
      ...cur, notice_export_window_sent_at: now, notice_export_window_accepted: accepted, notice_export_window_request_id: requestId,
    }, "export_window_notice", null, now);
  }
}
