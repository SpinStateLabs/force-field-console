// Executor (ADR-0170 T3 row 22, T5, T6). Effects run through injected ports; fakes only in tests.
// Ordering (simplest correct): lease check first; then effects in decision order, stop before dormant before gateway
// before notice. Every effect is idempotent, so any failure aborts, returns applied:false with the prior state (the
// verified record is carried in the return value, but reconcile.ts persists NOTHING on applied:false) and raises an
// alert; the retry depends on the record port returning the record again on the next sweep. The notice is the exception: a refused or failed
// notice never blocks the stop; its stamp stays unset and it is requested again next sweep (T7).
import type { Decision, EstateRecord, StopReason } from "./types.ts";

export interface Ports {
  leaseHeld(): boolean | Promise<boolean>;
  stopMachine(): Promise<void>; // volume kept; never a destroy (no create/destroy port exists)
  startMachine(opts: { mode: "normal" | "export-only" }): Promise<void>;
  remintSelfAgentTokens(): Promise<void>; // F7: tokens lapse at 30 days
  waitHealthy(): Promise<boolean>;
  runExportJob(): Promise<void>; // stub here; the bundle is C-W4-28. Only outbound traffic allowed in an export-only window (T5)
  addonsDormant(): Promise<void>;
  setGatewayAnswer(a: { answer: "stopped" | "open"; reason: StopReason | null }): Promise<void>;
  requestNotice(notice: "stop", estate: EstateRecord): Promise<boolean>; // true = mail sender accepted
  alert(message: string): void | Promise<void>;
}

export interface Applied { record: EstateRecord; applied: boolean }

export async function apply(d: Decision, ports: Ports, now: number): Promise<Applied> {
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
          let ok = false;
          try { ok = await ports.requestNotice(e.notice, record); } catch { ok = false; }
          if (ok) record = { ...record, notice_stop_sent_at: now };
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
  try {
    await ports.startMachine({ mode: "normal" });
    await ports.remintSelfAgentTokens(); // before ready (T6)
    healthy = await ports.waitHealthy();
    if (healthy) await ports.setGatewayAnswer({ answer: "open", reason: null }); // a throw here fails the resume
  } catch { healthy = false; }
  if (healthy) {
    const { stop_owed: _, ...next } = d.next;
    // Only the marker this failure path sets (below) is lifted; a hold set for any other reason stays.
    const ours = next.destroy_hold?.reason === "resume failed" && next.destroy_hold.set_by === "worker";
    return { record: { ...next, destroy_hold: ours ? null : next.destroy_hold, state: "running", stop_reason: null }, applied: true };
  }
  // T6: back to stopped (same reason, same clock), hold set, alert; never destroyed. The record watermark is not
  // advanced, so the same granting record is re-evaluated next sweep (back-off is a placeholder, C-W4-53 row 13).
  // A stop that is not confirmed is recorded as owed: reconcile.ts retries it every sweep.
  let owed = false;
  try { await ports.stopMachine(); } catch { owed = true; }
  await ports.alert(owed ? `resume failed for ${d.prev.estate_id}: the stop is NOT confirmed and is owed, destroy_hold set`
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
