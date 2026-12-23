// Executor (ADR-0170 T3 row 22, T5, T6). Effects run through injected ports; fakes only in tests.
// Ordering (simplest correct): lease check first; then effects in decision order, stop before dormant before gateway
// before notice. Every effect is idempotent, so any failure aborts, returns applied:false with the prior state (the
// verified record is carried in the return value, but reconcile.ts persists NOTHING on applied:false) and raises an
// alert; the retry depends on the record port returning the record again on the next sweep. The notice is the exception: a refused or failed
// notice never blocks the stop; its stamp stays unset and it is requested again next sweep (T7).
import { randomUUID } from "node:crypto";
import { acceptedMatches, gatewayAnswer, stopNoticeTemplate } from "./decide.ts";
import type { Decision, EstateRecord, NoticeAccepted, StopReason } from "./types.ts";

export interface Ports {
  leaseHeld(): boolean | Promise<boolean>;
  stopMachine(): Promise<void>; // volume kept; never a destroy (no create/destroy port exists)
  startMachine(opts: { mode: "normal" | "export-only" }): Promise<void>;
  remintSelfAgentTokens(): Promise<void>; // F7: tokens lapse at 30 days
  waitHealthy(): Promise<boolean>;
  runExportJob(): Promise<void>; // stub here; the bundle is C-W4-28. Only outbound traffic allowed in an export-only window (T5)
  addonsDormant(): Promise<void>;
  setGatewayAnswer(a: { answer: "stopped" | "open"; reason: StopReason | null }): Promise<void>;
  /** Signed notice request. Resolves with the mail sender's accepted record, or null / throws when not accepted.
   *  `templateId` null: the adapter picks the template for the stop reason (never the expiry one). */
  requestNotice(notice: "stop", estate: EstateRecord, request: { requestId: string; templateId: string | null }): Promise<NoticeAccepted | null>;
  alert(message: string): void | Promise<void>;
  /** Optional per-call bounds (ms) for the start side of a resume, declared by the adapter that knows its own internal
   *  waits (fly-ports.ts). bounded.ts honours them up to a finite cap; every other call keeps the sweep's bound. */
  boundsMs?: Partial<Record<LongPort, number>>;
  /** Optional read: is the machine anything but stopped? Lets a sweep find a stopped-like estate whose machine runs. */
  machineRunning?(): Promise<boolean>;
}

/** The ports whose adapter may declare a longer bound than the sweep's (their own polls and waits are longer). */
export type LongPort = "startMachine" | "remintSelfAgentTokens" | "waitHealthy";

export interface Applied { record: EstateRecord; applied: boolean }

// Lasting failures already alerted (stop notice, gateway re-assert), per store: the call is repeated every sweep, the
// alert is not. In memory only, so a restart alerts once more.
const alertsByStore = new WeakMap<object, Set<string>>();
export function alertedFor(store: object): Set<string> {
  let seen = alertsByStore.get(store);
  if (!seen) alertsByStore.set(store, (seen = new Set()));
  return seen;
}

/** Level-triggered (ADR-0170 T2): sends the gateway the answer the STORED record calls for, so a call that timed out and
 *  landed late does not stand. Every sweep of either loop does this for every running or stopped-like estate; the port
 *  is idempotent. A failure alerts once and is retried next sweep. */
export async function reassertGateway(e: EstateRecord, ports: Ports, alerted: Set<string>): Promise<void> {
  if (e.state === "running") { // the stop is over: its notice key will not be asked about again
    for (const key of alerted) if (key.startsWith(`${e.estate_id}:stop:`)) alerted.delete(key);
  }
  const stopped = gatewayAnswer(e) !== null;
  if (!stopped && e.state !== "running") return;
  if (!(await ports.leaseHeld())) return; // row 22: an outside effect
  const failing = `${e.estate_id}:gateway`;
  try {
    await ports.setGatewayAnswer(stopped ? { answer: "stopped", reason: e.stop_reason } : { answer: "open", reason: null });
    alerted.delete(failing);
  } catch (err) {
    if (alerted.has(failing)) return;
    alerted.add(failing);
    await ports.alert(`gateway answer not re-sent for ${e.estate_id}: ${(err as Error).message}; retried every sweep`);
  }
}

/** After a stop that was asked but never written, for a record that still says `running` (row 7): start the machine
 *  and reopen the gateway. Throws unless all of it worked. */
export async function restartRunning(ports: Ports): Promise<void> {
  await ports.startMachine({ mode: "normal" });
  await ports.remintSelfAgentTokens();
  if (!(await ports.waitHealthy())) throw new Error("not healthy");
  await ports.setGatewayAnswer({ answer: "open", reason: null });
}

/** Puts machine and gateway back in line with a stored stop. */
export async function reassertStop(reason: StopReason | null, ports: Ports): Promise<void> {
  await ports.stopMachine();
  await ports.setGatewayAnswer({ answer: "stopped", reason });
}

export async function apply(d: Decision, ports: Ports, now: number, alerted: Set<string> = new Set()): Promise<Applied> {
  // Row 22: lease not held, no outside effect (and no write, no alert).
  if (!(await ports.leaseHeld())) return { record: d.prev, applied: false };
  for (const a of d.alerts) await ports.alert(a);
  if (d.row === "13") return resume(d, ports);
  if (d.row === "12a") return exportJob(d, ports, now);

  let record = d.next;
  try {
    for (const e of d.effects) {
      switch (e.kind) {
        case "stopMachine": await ports.stopMachine(); break;
        case "addonsDormant": await ports.addonsDormant(); break;
        case "gatewayAnswer": await ports.setGatewayAnswer({ answer: e.answer, reason: e.reason }); break;
        case "requestNotice": {
          const requestId = randomUUID();
          const templateId = stopNoticeTemplate(record.stop_reason);
          let accepted: NoticeAccepted | null = null;
          try { accepted = await ports.requestNotice(e.notice, record, { requestId, templateId }); } catch { accepted = null; }
          // Stamp and accepted record go in together, or neither (C4 correction 5). A new request id each time.
          const outage = `${d.prev.estate_id}:stop:${record.stopped_at}`;
          if (accepted && acceptedMatches(accepted, requestId, templateId)) {
            alerted.delete(outage);
            record = { ...record, notice_stop_sent_at: now, notice_stop_accepted: accepted, notice_stop_request_id: requestId };
          } else if (!alerted.has(outage)) {
            alerted.add(outage);
            await ports.alert(`stop notice not recorded for ${d.prev.estate_id}: requested again every sweep`);
          }
          break;
        }
        default: throw new Error(`effect ${e.kind} is not valid outside a resume`);
      }
    }
  } catch (err) {
    await ports.alert(`effect failed for ${d.prev.estate_id}: ${(err as Error).message}; not persisted, retried next sweep`);
    // The state is not advanced, but the verified record IS kept, so the next sweep replays it and retries (row 8).
    return { record: { ...d.prev, record: d.next.record }, applied: false };
  }
  return { record, applied: true };
}

async function resume(d: Decision, ports: Ports): Promise<Applied> {
  let healthy = false;
  let callFailed = false; // a start-side call that threw, or was given up on by its bound and may still land
  try {
    await ports.startMachine({ mode: "normal" });
    await ports.remintSelfAgentTokens(); // before ready (T6)
    healthy = await ports.waitHealthy();
    if (healthy) await ports.setGatewayAnswer({ answer: "open", reason: null }); // a throw here fails the resume
  } catch { healthy = false; callFailed = true; }
  if (healthy) {
    const { stop_owed: _, ...next } = d.next;
    // Only the marker this failure path sets (below) is lifted; a hold set for any other reason stays.
    const ours = next.destroy_hold?.reason === "resume failed" && next.destroy_hold.set_by === "worker";
    return { record: { ...next, destroy_hold: ours ? null : next.destroy_hold, state: "running", stop_reason: null }, applied: true };
  }
  // T6: back to stopped (same reason, same clock), hold set, alert; never destroyed. The record watermark is not
  // advanced, so the same granting record is re-evaluated next sweep (back-off is a placeholder, C-W4-53 row 13).
  // A stop that is not confirmed is recorded as owed: reconcile.ts retries it every sweep. So is one after a start-side
  // call that failed or was given up on (bounded.ts): it may still land and start the machine after this stop, so every
  // later sweep stops it again until a stop is confirmed (reconcile.ts confirmStop; and owedIfRunning after that).
  let stopFailed = false;
  try { await ports.stopMachine(); } catch { stopFailed = true; }
  const owed = stopFailed || callFailed;
  await ports.alert(stopFailed ? `resume failed for ${d.prev.estate_id}: the stop is NOT confirmed and is owed, destroy_hold set`
    : owed ? `resume failed for ${d.prev.estate_id}: back to stopped, a start call did not complete so the stop stays owed, destroy_hold set`
      : `resume failed for ${d.prev.estate_id}: back to stopped, destroy_hold set`);
  // From destroy-eligible or awaiting-protected-act too: the state goes to `stopped` (row 13 failure answer, T6).
  const { stop_owed: _, ...prev } = d.prev;
  return { record: { ...prev, state: "stopped", ...(owed ? { stop_owed: true } : {}),
    destroy_hold: d.prev.destroy_hold ?? { reason: "resume failed", set_by: "worker", until: null } }, applied: true };
}

// Row 12a (T5): the job step of an export-only window. The caller has already persisted `export_started_at`
// (reconcile.ts does, before calling this). Start in export-only (no token re-mint, gateway untouched so it keeps
// "stopped, reason"), run the job, mark it done. Success or failure, the marker is set; a failure alerts. The machine
// is stopped by row 12b on the next sweep, never here, so a crash anywhere in this step converges the same way.
async function exportJob(d: Decision, ports: Ports, now: number): Promise<Applied> {
  // A failed bundle build is not retried here: "build fails: retried in the window" (row 12) is C-W4-28's, with the bundle.
  try {
    await ports.startMachine({ mode: "export-only" });
    // ADR-0165 D5d: re-check the lease before the job. Lost: skip the job; row 12b ends the window and stops the machine.
    if (!(await ports.leaseHeld())) throw new Error("lease lost after start; job skipped, window ends on the next sweep");
    await ports.runExportJob();
  } catch (err) { await ports.alert(`export window job failed for ${d.prev.estate_id}: ${(err as Error).message}`); }
  return { record: { ...d.next, export_done_at: now }, applied: true };
}
