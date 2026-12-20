// Executor (ADR-0170 T3 row 22, T5, T6). Effects run through injected ports; fakes only in tests.
// Ordering (simplest correct): lease check first; then effects in decision order, stop before dormant before gateway
// before notice. Every effect is idempotent, so any failure aborts and persists NOTHING (the decided state is not
// recorded as stopped; the next sweep retries) and raises an alert. The notice is the exception: a refused or failed
// notice never blocks the stop; its stamp stays unset and it is requested again next sweep (T7).
import type { Decision, EstateRecord, StopReason } from "./types.ts";

export interface Ports {
  leaseHeld(): boolean | Promise<boolean>;
  stopMachine(): Promise<void>; // volume kept; never a destroy (no create/destroy port exists)
  startMachine(opts: { mode: "normal" | "export-only" }): Promise<void>;
  remintSelfAgentTokens(): Promise<void>; // F7: tokens lapse at 30 days
  waitHealthy(): Promise<boolean>;
  addonsDormant(): Promise<void>;
  setGatewayAnswer(a: { answer: "stopped" | "open"; reason: StopReason | null }): Promise<void>;
  requestNotice(notice: "stop", estate: EstateRecord): Promise<boolean>; // true = mail sender accepted
  runExportJob(): Promise<void>; // stub: building the bundle is C-W4-28
  alert(message: string): void | Promise<void>;
}

export interface Applied { record: EstateRecord; applied: boolean }

export async function apply(d: Decision, ports: Ports, now: number): Promise<Applied> {
  // Row 22: lease not held, no outside effect (and no write, no alert).
  if (!(await ports.leaseHeld())) return { record: d.prev, applied: false };
  for (const a of d.alerts) await ports.alert(a);
  if (d.row === "13") return resume(d, ports);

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
    return { record: d.prev, applied: false };
  }
  return { record, applied: true };
}

async function resume(d: Decision, ports: Ports): Promise<Applied> {
  let healthy = false;
  try {
    await ports.startMachine({ mode: "normal" });
    await ports.remintSelfAgentTokens(); // before ready (T6)
    healthy = await ports.waitHealthy();
  } catch { healthy = false; }
  if (healthy) {
    await ports.setGatewayAnswer({ answer: "open", reason: null });
    return { record: { ...d.next, state: "running", stop_reason: null }, applied: true };
  }
  // T6: back to stopped (same reason, same clock), hold set, alert; never destroyed. The record watermark is not
  // advanced, so the same granting record is re-evaluated next sweep (back-off is a placeholder, C-W4-53 row 13).
  try { await ports.stopMachine(); } catch { /* alert below covers it */ }
  await ports.alert(`resume failed for ${d.prev.estate_id}: back to stopped, destroy_hold set`);
  return { record: { ...d.prev, destroy_hold: d.prev.destroy_hold ?? { reason: "resume failed", set_by: "worker", until: null } }, applied: true };
}

/** T5, decision C: row 12 start path. Not a T3 row of this item; the bundle is C-W4-28 (port stub). */
export async function startExportOnly(e: EstateRecord, ports: Ports): Promise<Applied> {
  const eligible: readonly (StopReason | null)[] = ["expired", "failed_renewal", "reversed_payment", "capture_failed", "dispute_lost"];
  if (e.state !== "stopped" || e.dispute_open || e.stop_reason === "dispute" || !eligible.includes(e.stop_reason)) {
    return { record: e, applied: false };
  }
  if (!(await ports.leaseHeld())) return { record: e, applied: false };
  try {
    // Gateway keeps answering "stopped, reason"; no token re-mint; no agent traffic admitted.
    await ports.startMachine({ mode: "export-only" });
    await ports.runExportJob();
  } catch (err) {
    await ports.alert(`export-only failed for ${e.estate_id}: ${(err as Error).message}`);
  }
  try { await ports.stopMachine(); } catch (err) {
    await ports.alert(`export-only stop failed for ${e.estate_id}: ${(err as Error).message}`);
  }
  return { record: e, applied: true };
}
