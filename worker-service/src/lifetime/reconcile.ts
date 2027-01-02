// One sweep of the lifetime reconciler (C-W4-53 slice 2). For each estate: hold the lease, load the record, decide()
// from the injected record port, apply() through the injected effect ports, then write the result and its audit row in
// one transaction. DEFAULT OFF: `enabled` must be exactly true (see lifetimeEnabled); anything else sweeps nothing.
// The record pull and its verification are C-W3-17 / C-W4-51 and are not here: the default port answers {type:"none"},
// which only re-applies the record already in force (T2) and never fetches or trusts anything new.
import { classify, decide, STOPPED_LIKE } from "./decide.ts";
import { alertedFor, apply, reassertGateway, type Ports } from "./apply.ts";
import { bounded, boundPorts, PORT_TIMEOUT_MS } from "./bounded.ts";
import { sweepSerial, type Serial } from "../serial";
import { HIGH_WATER_KEY, MAX_EPOCH_S } from "../expiry.ts";
import { estateIds, loadEstate, writeTransition } from "./persist.ts";
import type { DatabaseSync } from "../db";
import type { EstateRecord, Input } from "./types.ts";

export interface LeaseGuard { guardAct(): void } // LeaseManager satisfies this (lease.ts)

export interface ReconcileDeps {
  enabled: boolean;
  db: DatabaseSync;
  lease: LeaseGuard;
  /** Wall time in epoch seconds for expiry and the 90-day hold (T4). The lease clock (clock.ts) is NOT a wall clock. */
  nowS(): number;
  /** The verified record for an estate (C-W3-17 / C-W4-51). Default: none. A throw means no change for that estate. */
  recordFor?(estate: EstateRecord): Promise<Input>;
  /** ADR-0170 T5 per-hold export-window limit, a [placeholder] with no value in source. Unset refuses every export start. */
  exportWindowLimit?: number;
  ports(estate: EstateRecord): Omit<Ports, "leaseHeld">;
  alert(message: string): void;
  /** Shared with the expiry sweeper so the two never run effects at once. Default: the process-wide instance. */
  serial?: Serial;
  portTimeoutMs?: number;
}

export interface Sweep { skipped?: "disabled" | "lease" | "clock"; estates: { estate_id: string; outcome: string }[] }

/** On only for the exact value "on" (fail closed on anything else, including unset). */
export const lifetimeEnabled = (env: Record<string, string | undefined>): boolean => env.WORKER_LIFETIME_RECONCILER === "on";

function leaseHeld(l: LeaseGuard): boolean {
  try { l.guardAct(); return true; } catch { return false; }
}

/** Retry an owed durable stop. Answers the record with the debt cleared, or unchanged (alerted) when not confirmed.
 *  Its port calls are bounded like every other: a stop that never answers must not hold the shared sweep lock. */
async function confirmStop(deps: ReconcileDeps, owed: EstateRecord, timeoutMs: number): Promise<EstateRecord> {
  try {
    const ports = boundPorts({ ...deps.ports(owed), leaseHeld: () => leaseHeld(deps.lease) }, timeoutMs);
    await ports.stopMachine();
    if (owed.stop_reason) await ports.setGatewayAnswer({ answer: "stopped", reason: owed.stop_reason });
    if (!leaseHeld(deps.lease)) throw new Error("lease lost");
    const { stop_owed: _, ...next } = owed;
    writeTransition(deps.db, { prev: owed, next, effects: [{ kind: "stopMachine" }], alerts: [], row: null }, next,
      { event: "owed_stop_confirmed" }, new Date(deps.nowS() * 1000));
    return next;
  } catch {
    deps.alert(`stop still owed for ${owed.estate_id}: not confirmed, retried next sweep`);
    return owed;
  }
}

/** Level-triggered: a stopped-like record whose machine reads as running owes a stop (a start given up on by its port
 *  bound can land after the resume stopped the machine and wrote `stopped`). Reads only; confirmStop then stops it. An
 *  unreadable machine is alerted once and read again every sweep; the record is not changed. */
async function owedIfRunning(deps: ReconcileDeps, e: EstateRecord, timeoutMs: number): Promise<EstateRecord> {
  const ports = boundPorts({ ...deps.ports(e), leaseHeld: () => leaseHeld(deps.lease) }, timeoutMs);
  if (!ports.machineRunning) return e;
  const alerted = alertedFor(deps.db);
  const unread = `${e.estate_id}:machine_read`;
  let running: boolean;
  try { running = await ports.machineRunning(); alerted.delete(unread); } catch (err) {
    if (!alerted.has(unread)) {
      alerted.add(unread);
      deps.alert(`machine not read for stopped ${e.estate_id}: ${(err as Error).message}; read again every sweep`);
    }
    return e;
  }
  if (running === false || !leaseHeld(deps.lease)) return e;
  const owed = { ...e, stop_owed: true };
  deps.alert(`machine found running for stopped ${e.estate_id}: stop owed`);
  try {
    writeTransition(deps.db, { prev: e, next: owed, effects: [], alerts: [], row: null }, owed,
      { event: "machine_found_running" }, new Date(deps.nowS() * 1000));
  } catch (err) {
    deps.alert(`write failed for ${e.estate_id}: ${(err as Error).message}; stopping it anyway`);
  }
  return owed; // stopped below even if the write failed (fail closed); that sweep then skips the estate as changed
}

export async function reconcileOnce(deps: ReconcileDeps): Promise<Sweep> {
  if (deps.enabled !== true) return { estates: [], skipped: "disabled" };
  return (deps.serial ?? sweepSerial).run(() => sweepAll(deps));
}

/** meta row: the highest wall time this reconciler has accepted. Its own key, because this clock is not checked against a
 *  time reference: a wrong time here must not move the sweeper's verified mark. */
export const RECONCILE_HIGH_WATER_KEY = "reconcile_high_water";

/** The wall clock as integer epoch seconds, not below `floor` nor either stored high-water mark (the sweeper's, or this
 *  reconciler's own, which it raises here before anything acts on the time); else null.
 *  A clock that is unset, in milliseconds, fractional or going backwards stamps nothing and starts no effect; nor does
 *  one whose mark cannot be read or written. Without the lease nothing acts, so the mark is not written. */
function checkedNow(deps: ReconcileDeps, floor: number): number | null {
  try {
    const now = deps.nowS();
    if (!Number.isSafeInteger(now) || now < 0 || now > MAX_EPOCH_S || now < floor) return null;
    for (const key of [HIGH_WATER_KEY, RECONCILE_HIGH_WATER_KEY]) {
      const row = deps.db.prepare("SELECT v FROM meta WHERE k = ?").get(key);
      const highWater = row ? Number(row.v) : 0;
      if (!Number.isSafeInteger(highWater) || now < highWater) return null;
    }
    if (leaseHeld(deps.lease)) {
      deps.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(RECONCILE_HIGH_WATER_KEY, String(now));
    }
    return now;
  } catch { return null; }
}

async function sweepAll(deps: ReconcileDeps): Promise<Sweep> {
  const out: Sweep = { estates: [] };
  const timeoutMs = deps.portTimeoutMs ?? PORT_TIMEOUT_MS;
  const start = checkedNow(deps, 0);
  if (start === null) {
    deps.alert("clock refused: the wall clock is unset, invalid or behind a high-water mark, or the mark is unusable; no estate acted on");
    out.skipped = "clock";
    await reassertGateways(deps, timeoutMs);
    return out;
  }
  let floor = start;
  for (const id of estateIds(deps.db)) {
    const note = (outcome: string) => out.estates.push({ estate_id: id, outcome });
    if (!leaseHeld(deps.lease)) { out.skipped = "lease"; note("lease"); continue; }
    let estate: EstateRecord | null;
    try { estate = loadEstate(deps.db, id); } catch (err) { deps.alert((err as Error).message); note("unreadable"); continue; }
    if (!estate) { note("gone"); continue; }
    if (!estate.stop_owed && STOPPED_LIKE.includes(estate.state)) estate = await owedIfRunning(deps, estate, timeoutMs);
    if (estate.stop_owed) estate = await confirmStop(deps, estate, timeoutMs);
    let input: Input;
    const loaded = estate;
    try {
      input = deps.recordFor ? await bounded("recordFor", timeoutMs, () => deps.recordFor!(loaded)) : { type: "none" };
    } catch {
      deps.alert(`record port failed for ${id}: no change`); note("no_record"); continue;
    }
    // T2 level-triggered: a pull that returns the record already in force is not "stale", it is a sweep with nothing new.
    // Re-apply the stored record ({type:"none"}) so a failed stop or a refused notice is retried. NOTE (kept by design):
    // a granting record whose resume failed is NOT stored (apply() returns the state before it), so the same grant is
    // only retried while the recordFor port keeps returning it; a pull that returns nothing new would not retry it.
    if (input.type === "record" && estate.record && input.sequence === estate.record.sequence &&
        input.issued_at === estate.record.issued_at && input.status === estate.record.status) input = { type: "none" };
    const now = checkedNow(deps, floor);
    if (now === null) { deps.alert(`clock refused for ${id}: no change`); note("clock_refused"); continue; }
    floor = now;
    const d = decide(estate, input, now, { exportWindowLimit: deps.exportWindowLimit });
    // Nothing is started (resume, export window) while a stop is still owed.
    if (estate.stop_owed && (d.row === "12" || d.row === "13")) { note("stop_owed"); continue; }
    const ports = boundPorts({ ...deps.ports(estate), leaseHeld: () => leaseHeld(deps.lease) }, timeoutMs);
    // Effects are decided from the record as loaded. If it moved while the record port was out, run none of them.
    let current: EstateRecord | null = null;
    try { current = loadEstate(deps.db, id); } catch { /* unreadable now: skipped below */ }
    if (JSON.stringify(current) !== JSON.stringify(estate)) { note("changed"); continue; }
    // Row 12a (export-only job step): commit the start marker BEFORE any machine call, so a crash after this point is
    // found as "started, not done" and converged by row 12b; a crash before it leaves the machine untouched.
    let dd = d;
    if (d.row === "12a") {
      if (!leaseHeld(deps.lease)) { note("lease"); continue; }
      try { writeTransition(deps.db, d, d.next, { event: "window_start" }, new Date(now * 1000)); } catch (err) {
        deps.alert(`write failed for ${id}: ${(err as Error).message}; window not started`); note("write_failed"); continue;
      }
      dd = { ...d, prev: d.next };
    }
    // Row 13: the record reads `stopped` while the machine runs, until the resume is written. Owe the stop BEFORE the
    // start, so a crash, a lost lease or a failed write is found by the next sweep and the machine stopped again.
    if (d.row === "13") {
      if (!leaseHeld(deps.lease)) { note("lease"); continue; }
      const marked = { ...d.prev, stop_owed: true };
      try { writeTransition(deps.db, d, marked, { event: "resume_start" }, new Date(now * 1000)); } catch (err) {
        deps.alert(`write failed for ${id}: ${(err as Error).message}; resume not started`); note("write_failed"); continue;
      }
      dd = { ...d, prev: marked };
    }
    const applied = await apply(dd, ports, now, alertedFor(deps.db));
    // A failed effect persists nothing (by design, tested): the retry therefore depends on the record port returning the
    // same verified record again, which is higher than the stored watermark and so is decided afresh.
    if (!applied.applied) { note("not_applied"); continue; }
    if (JSON.stringify(applied.record) === JSON.stringify(dd.prev)) { note("no_change"); continue; }
    // The lease can lapse while effects ran: re-check before writing (fencing). Effects are idempotent; next sweep retries.
    if (!leaseHeld(deps.lease)) { deps.alert(`lease lost before writing ${id}: not persisted`); note("lease"); continue; }
    try {
      writeTransition(deps.db, dd, applied.record, {
        event: d.row === "12a" ? "window_job_done" : d.row === "12b" ? "window_end" : classify(estate, input, now).kind,
      }, new Date(now * 1000));
      note(d.row ? `row_${d.row}` : "recorded");
    } catch (err) {
      deps.alert(`write failed for ${id}: ${(err as Error).message}; prior state kept`); note("write_failed");
    }
  }
  await reassertGateways(deps, timeoutMs);
  return out;
}

/** After the transitions, from what is now stored: covers every estate the loop above left early. */
async function reassertGateways(deps: ReconcileDeps, timeoutMs: number): Promise<void> {
  for (const id of estateIds(deps.db)) {
    try {
      const stored = loadEstate(deps.db, id);
      if (!stored) continue;
      const ports = boundPorts({ ...deps.ports(stored), leaseHeld: () => leaseHeld(deps.lease) }, timeoutMs);
      await reassertGateway(stored, ports, alertedFor(deps.db));
    } catch (err) {
      deps.alert(`gateway not re-asserted for ${id}: ${(err as Error).message}`);
    }
  }
}
