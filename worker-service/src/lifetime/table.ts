// ADR-0170 T3 rows owned by C-W4-53, as DATA so a change is a table edit (T3, C-W4-53).
// Any (state, event) pair not listed here is "refuse, no change" (T15).
// Left out on purpose:
//  - row 11 (dispute won/lost): a record cannot tell won/lost/operator hold apart (C4 OPEN-6); it is operator entry.
//  - row 12's "Sandbox whose window build failed" arm: no field records a failed build yet (C-W4-28); refused.
//  - row 8c (export-only + granting record): not in this slice's brief; refused (fails closed) until built.
//  - rows 14-16 (notices, destroy): C-W4-29. Rows 1-6, 17-21: other items.
// Row 7 (C-W4-27) is here; its timer input and the paid-state read before it are in ../expiry.ts.
import type { EstateState, EventKind } from "./types.ts";

export type GuardName = "none" | "sandbox_expired" | "no_dispute_and_not_replayed_expiry" | "sequence_above_window" | "export_allowed";
export type ActionName = "stop" | "expire" | "dispute" | "resume" | "end_window" | "mark_pending_stop" | "stop_at_ready" | "export_window" | "start_job" | "end_window_idle";

export interface Row {
  id: string;
  from: readonly EstateState[];
  events: readonly EventKind[];
  guard: GuardName;
  action: ActionName;
}

const REMOVING: readonly EventKind[] = ["failed_renewal", "reversed_payment"];
const NON_DESTROYED_BEFORE_DESTROY: readonly EstateState[] = [
  "running", "stopped", "export-only", "resuming", "destroy-eligible", "awaiting-protected-act",
];

export const ROWS: readonly Row[] = [
  { id: "7", from: ["running"], events: ["timer"], guard: "sandbox_expired", action: "expire" },
  { id: "8", from: ["running"], events: ["failed_renewal"], guard: "none", action: "stop" },
  // Row 9 is present but unreachable until C4 OPEN-6: no record status maps to `reversed_payment`.
  { id: "9", from: ["running"], events: ["reversed_payment"], guard: "none", action: "stop" },
  { id: "8a", from: ["export-only"], events: REMOVING, guard: "sequence_above_window", action: "end_window" },
  { id: "8b", from: ["resuming"], events: REMOVING, guard: "none", action: "stop" },
  { id: "10", from: NON_DESTROYED_BEFORE_DESTROY, events: ["dispute"], guard: "none", action: "dispute" },
  // Row 12 (owner ruling 2026-12-20): export-only start, from `stopped` only, on an explicit request.
  { id: "12", from: ["stopped"], events: ["export_request"], guard: "export_allowed", action: "export_window" },
  // Rows 12a/12b: the two later steps of an export-only window. Their events come from the record's own window markers
  // (decide.ts windowStep), not from an input. 12b is also the crash/restart convergence: any window found with a start
  // marker (done or not) is ended with a machine stop.
  { id: "12a", from: ["export-only"], events: ["window_start"], guard: "none", action: "start_job" },
  { id: "12b", from: ["export-only"], events: ["window_end"], guard: "none", action: "end_window_idle" },
  { id: "13", from: ["stopped", "destroy-eligible", "awaiting-protected-act"], events: ["grant"],
    guard: "no_dispute_and_not_replayed_expiry", action: "resume" },
  { id: "2b", from: ["provisioning"], events: [...REMOVING, "dispute"], guard: "none", action: "mark_pending_stop" },
  { id: "2b-done", from: ["provisioning"], events: ["provisioned"], guard: "none", action: "stop_at_ready" },
];

// C4 OPEN-6 fail-closed default (also a table). L1: past_due is NOT a grant for a platform estate.
// Owner ruling 2026-12-20 (C4 OPEN-2, PR 70): the known non-payment statuses stop like a failed renewal
// (row 8, same 90-day window). T1 has no distinct reason for a cancellation, so it is recorded as
// failed_renewal until an ADR-0170 amendment adds one.
// Any other status (incomplete, paused, trialing, unknown) -> other_status: no change and an alert.
// A trial status is not a grant: it never starts or resumes a platform estate (ADR-0161 GR1).
export const STATUS_EVENT: Readonly<Record<string, EventKind>> = {
  active: "grant", comp: "grant",
  past_due: "failed_renewal",
  unpaid: "failed_renewal", canceled: "failed_renewal", incomplete_expired: "failed_renewal",
  hold: "dispute", // stricter reading; dispute vs operator hold is OPEN-6
};

export function findRow(state: EstateState, event: EventKind): Row | null {
  return ROWS.find((r) => r.from.includes(state) && r.events.includes(event)) ?? null;
}

/** Own-property lookup only: `constructor`, `toString`, `__proto__` must not read as known statuses. */
export function eventOfStatus(status: string): EventKind {
  return Object.hasOwn(STATUS_EVENT, status) ? STATUS_EVENT[status]! : "other_status";
}
