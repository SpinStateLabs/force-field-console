// C-W4-53 lifetime reconciler: types. Sources: ADR-0170 T1 (states, stop reasons), C4 section 1 (record), T2 (inputs).

export const STATES = [
  "provisioning", "provision-failed", "running", "stopped", "export-only", "resuming",
  "destroy-eligible", "awaiting-protected-act", "destroying", "destroyed",
] as const;
export type EstateState = (typeof STATES)[number];

export const STOP_REASONS = [
  "expired", "failed_renewal", "reversed_payment", "capture_failed", "dispute", "dispute_lost",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

// C4 section 1 and OPEN-1: `defence-shield` is refused until ruled (fails closed).
export const PROFILES = ["sandbox", "individual", "team", "enterprise"] as const;

/** 90 x 86400 (ADR-0170 T4). Integer epoch seconds (C4 OPEN-3). */
export const HOLD_SECONDS = 7_776_000;

/** The record in force (the watermark T2 compares against). Extension to C4 section 1: kept on the estate. */
export interface RecordInForce {
  sequence: number;
  issued_at: number;
  status: string;
  expires_at: number | null;
}

/** Timer durations (ADR-0170 T4). */
export const SANDBOX_SECONDS = 30 * 86_400;

/** Mail template for the stop of an `expired` Sandbox (FFE mail_templates, FFE PR 233; wording [placeholder]). No
 *  other stop reason has a template yet, and none may use this one. */
export const TEMPLATE_SANDBOX_EXPIRED = "estate_sandbox_expired";

/** The mail sender's accepted record (FFE services/frontdoor/mailer.py NoticeAccepted). "Recorded sent" is this record
 *  stored beside its stamp (ADR-0170 T7; C4 section 0 correction 5). */
export interface NoticeAccepted { notice_id: string; request_id: string; template_id: string; recipients: number; accepted_at: string }
/** billingd's answer to the signed ready assertion (T3 row 2). */
export interface ReadyAsserted { assertion_id: string; accepted_at: string }
/** A stop that was asked of the machine and whose result is not yet written (T3 row 7). */
export interface StopIntent { reason: StopReason; at: number }

export interface DestroyHold { reason: string; set_by: string; until: number | null }

export interface EstateRecord {
  organisation_id: string;
  estate_id: string;
  purchase_key: string;
  profile: string;
  display_name: string;
  host: string;
  state: EstateState;
  stop_reason: StopReason | null;
  ready_at: number | null;
  expires_at: number | null;
  stopped_at: number | null;
  destroy_after: number | null;
  destroy_hold: DestroyHold | null;
  dispute_open: boolean;
  notice_t14_sent_at: number | null;
  notice_t1_sent_at: number | null;
  notice_stop_sent_at: number | null;
  notice_export_window_sent_at: number | null;
  export: { state: string; built_at: number | null };
  tombstone: object | null;
  custom_address: boolean;
  // Worker-side extensions (not in the C4 fixture; absent means null). See README of this module.
  record: RecordInForce | null;
  /** Sequence in force when an export-only window opened (T3 row 8a). */
  window_record_sequence: number | null;
  /** Row 2b: a removing record arrived during provisioning; stop when provisioning completes. */
  pending_stop_reason: StopReason | null;
  /** Export-only windows opened in the current hold (T5 limit; row 12). Absent means 0. Reset by a new stop write and by a resume. */
  export_windows_used?: number | null;
  /** Row 12a: set (and persisted) BEFORE the machine is started for an export window. Null/absent = job not started. */
  export_started_at?: number | null;
  /** Row 12a: set when the job step ended (success or failure). A window with a start but no done marker is a crash. */
  export_done_at?: number | null;
  /** A durable stop is not confirmed: set before a resume starts the machine, cleared when the resume succeeds or the
   *  stop is confirmed. While set, every sweep retries the stop and nothing is started. */
  stop_owed?: boolean;
  /** C4 section 0 correction 5: the accepted record and the request id it answered, written with each stamp. */
  notice_stop_accepted?: NoticeAccepted | null;
  notice_stop_request_id?: string | null;
  notice_export_window_accepted?: NoticeAccepted | null;
  notice_export_window_request_id?: string | null;
  /** null: still owed. Absent: the estate was made ready before this field existed and is not asserted again. */
  ready_asserted?: ReadyAsserted | null;
  /** Set (and persisted) BEFORE the machine is stopped by the expiry timer; cleared by the write that records the stop,
   *  or once the machine is brought back in line with the record. */
  stop_intent?: StopIntent | null;
}

/** T2 input. `verified` is C-W4-51's job; here anything not exactly `true` is no change. */
export type Input =
  | { type: "record"; verified: boolean; sequence: number; issued_at: number; status: string;
      expires_at: number | null; organisation_id: string }
  | { type: "timer" }
  | { type: "export_request" } // customer export request (T3 row 12); a hint that can only open one bounded window
  | { type: "none" } // level-triggered sweep: re-apply the record in force (T2)
  | { type: "provisioned" }; // provisioning completed (row 2b completion)

export interface Ctx {
  storeRestored?: boolean; freshPullDone?: boolean;
  /** T5 "at most [placeholder] windows per hold". Unset = the T5 floor of 1 window per hold; set but not a positive integer refuses. */
  exportWindowLimit?: number;
}

export type EventKind =
  | "grant" | "failed_renewal" | "reversed_payment" | "dispute"
  | "other_status" | "unverified" | "stale_sequence" | "older_issued" | "expired_grant"
  | "timer" | "none" | "provisioned" | "export_request" | "window_start" | "window_end";

export type Effect =
  | { kind: "stopMachine" }
  | { kind: "startMachine"; mode: "normal" | "export-only" }
  | { kind: "runExportJob" }
  | { kind: "remintSelfAgentTokens" }
  | { kind: "waitHealthy" }
  | { kind: "addonsDormant" }
  | { kind: "gatewayAnswer"; answer: "stopped" | "open"; reason: StopReason | null }
  | { kind: "requestNotice"; notice: "stop" };

export interface Decision {
  prev: EstateRecord;
  next: EstateRecord;
  effects: Effect[];
  alerts: string[];
  row: string | null; // T3 row id, null = refuse / no change
}
