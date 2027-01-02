// Pure decision core (ADR-0170 T2, T3). No I/O; the executor is apply.ts.
import { eventOfStatus, findRow, type Row } from "./table.ts";
import {
  HOLD_SECONDS, PROFILES, SANDBOX_SECONDS, TEMPLATE_SANDBOX_EXPIRED, type NoticeAccepted, type Ctx, type Decision, type Effect, type EstateRecord, type EventKind,
  type Input, type RecordInForce, type StopReason,
} from "./types.ts";

export const STOPPED_LIKE = ["stopped", "destroy-eligible", "awaiting-protected-act"];

export function gatewayAnswer(e: EstateRecord): string | null {
  // T13 / W4:578: "stopped, reason" while stopped, export-only or resuming (also destroy-eligible, awaiting: still stopped).
  // C4 section 2 (W4:589): an expired Sandbox answers "expired, upgrade to resume".
  if (![...STOPPED_LIKE, "export-only", "resuming"].includes(e.state) || !e.stop_reason) return null;
  return e.stop_reason === "expired" ? "expired, upgrade to resume" : `stopped, ${e.stop_reason}`;
}

/** C4 section 0 correction 5: a notice is recorded sent only when the stamp AND the mail sender's accepted record for
 *  the request that was made are both stored. A stamp alone counts as unsent. */
export function noticeRecorded(e: EstateRecord, notice: "stop" | "export_window"): boolean {
  const stamp = notice === "stop" ? e.notice_stop_sent_at : e.notice_export_window_sent_at;
  const accepted = notice === "stop" ? e.notice_stop_accepted : e.notice_export_window_accepted;
  const requestId = notice === "stop" ? e.notice_stop_request_id : e.notice_export_window_request_id;
  return stamp !== null && !!requestId && accepted?.request_id === requestId;
}

/** The template of the stop notice: only an `expired` stop has one; null leaves the choice to the mail adapter. */
export const stopNoticeTemplate = (reason: StopReason | null): string | null =>
  reason === "expired" ? TEMPLATE_SANDBOX_EXPIRED : null;

/** Does the sender's record answer this request? With no template asked, the expiry template is never accepted. */
export function acceptedMatches(a: NoticeAccepted, requestId: string, templateId: string | null): boolean {
  return a.request_id === requestId &&
    (templateId === null ? !!a.template_id && a.template_id !== TEMPLATE_SANDBOX_EXPIRED : a.template_id === templateId);
}

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

/** Gate a record input against T2. Returns the event kind and the record to store as watermark (or null). */
export function classify(e: EstateRecord, input: Input, now: number): { kind: EventKind; watermark: RecordInForce | null; replay: boolean } {
  const none = { watermark: null, replay: false };
  if (input.type === "timer") return { kind: "timer", ...none };
  if (input.type === "provisioned") return { kind: "provisioned", ...none };
  if (input.type === "export_request") return { kind: "export_request", ...none };
  let rec: RecordInForce; let replay = false;
  if (input.type === "none") {
    if (!e.record) return { kind: "none", ...none };
    rec = e.record; replay = true; // stored record, already verified and accepted when stored
  } else {
    if (input.verified !== true || !isInt(input.sequence) || !isInt(input.issued_at) ||
        input.organisation_id !== e.organisation_id || typeof input.status !== "string" ||
        !(input.expires_at === null || isInt(input.expires_at))) return { kind: "unverified", ...none };
    if (e.record) {
      if (!(input.sequence > e.record.sequence)) return { kind: "stale_sequence", ...none };
      if (!(input.issued_at >= e.record.issued_at)) return { kind: "older_issued", ...none };
    }
    rec = { sequence: input.sequence, issued_at: input.issued_at, status: input.status, expires_at: input.expires_at };
  }
  const mapped: EventKind = eventOfStatus(rec.status); // own properties only
  // A granting record past expiry never grants (T2); null expiry on a granting record fails closed (unknown). A removing record never expires.
  if (mapped === "grant" && (rec.expires_at === null || now >= rec.expires_at)) {
    return { kind: "expired_grant", watermark: replay ? null : rec, replay };
  }
  return { kind: mapped, watermark: replay ? null : rec, replay };
}

const noChange = (prev: EstateRecord, row: string | null = null, alerts: string[] = []): Decision =>
  ({ prev, next: prev, effects: [], alerts, row });

/** Stop write shared by rows 8, 9, 8b, 2b-done, 10 (T4, T7). */
function stopWrite(e: EstateRecord, reason: StopReason, now: number): EstateRecord {
  return {
    ...e, state: "stopped", stop_reason: reason, stopped_at: now,
    destroy_after: reason === "dispute" ? null : now + HOLD_SECONDS,
    notice_t14_sent_at: null, notice_t1_sent_at: null, notice_stop_sent_at: null, // same write (T7)
    notice_stop_accepted: null, notice_stop_request_id: null, stop_intent: null,
    dispute_open: reason === "dispute", window_record_sequence: null, pending_stop_reason: null,
    export_windows_used: 0, // a new hold: the T5 count restarts
    export_started_at: null, export_done_at: null,
  };
}

const REASON_OF: Partial<Record<EventKind, StopReason>> = {
  failed_renewal: "failed_renewal", reversed_payment: "reversed_payment", dispute: "dispute",
};

// T5 stop reasons that allow an export-only start (never `dispute`).
const EXPORT_REASONS: readonly StopReason[] = ["expired", "failed_renewal", "reversed_payment", "capture_failed", "dispute_lost"];

function guardPasses(row: Row, e: EstateRecord, replay: boolean, rec: RecordInForce | null, ctx: Ctx, now: number): boolean {
  switch (row.guard) {
    case "none": return true;
    case "sandbox_expired": // row 7: the stored T4 timers only, and only if they agree with each other
      return e.profile === "sandbox" && isInt(e.ready_at) && isInt(e.expires_at) &&
        e.expires_at === e.ready_at + SANDBOX_SECONDS && now >= e.expires_at;
    case "no_dispute_and_not_replayed_expiry":
      // T12: never resume under an open dispute. A standing granting record must not undo a timer stop (`expired`):
      // that resume needs a NEW higher record.
      return !e.dispute_open && e.stop_reason !== "dispute" && !(replay && e.stop_reason === "expired");
    case "sequence_above_window":
      return rec !== null && e.window_record_sequence !== null && rec.sequence > e.window_record_sequence;
    case "export_allowed": { // T5: no dispute, a listed reason, a record in force to pin, and a set limit not yet reached
      // ADR-0170 T5: "at least one export-only window per hold (floor); at most [placeholder] windows per hold ... (fail
      // closed means no launch, never zero windows)". The maximum is a [placeholder], so unset means the T5 floor of 1.
      // A value that is set but not a positive integer (0, negative, fractional, NaN) is invalid and refuses.
      const limit = ctx.exportWindowLimit === undefined ? 1 : ctx.exportWindowLimit;
      const used = e.export_windows_used ?? 0;
      return !e.dispute_open && e.stop_reason !== null && EXPORT_REASONS.includes(e.stop_reason) && e.record !== null &&
        typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && Number.isInteger(used) && used >= 0 && used < limit;
    }
  }
}

const STOP_EFFECTS = (reason: StopReason): Effect[] => [
  { kind: "stopMachine" }, { kind: "addonsDormant" }, { kind: "gatewayAnswer", answer: "stopped", reason },
];

/** Table step once the event is known. Exported so a test can drive row 9 (unreachable from a record, OPEN-6). */
export function decideEvent(e: EstateRecord, kind: EventKind, rec: RecordInForce | null, replay: boolean, now: number, ctx: Ctx = {}): Decision {
  const row = findRow(e.state, kind);
  if (!row || !guardPasses(row, e, replay, rec, ctx, now)) return noChange(e);
  // T6 / ADR-0174 TR2b: a Sandbox resumes only on an Individual-or-higher subscription. The record carries no plan,
  // so any grant cannot be told from one: refused with an alert until the record says (fail closed; C-W4-30 owns row 6).
  if (row.action === "resume" && e.profile === "sandbox") {
    return noChange(e, null, ["sandbox resume refused: the record does not say the grant is Individual or higher (T6, TR2b)"]);
  }
  const reason = REASON_OF[kind] ?? null;
  switch (row.action) {
    case "stop": // rows 8, 9, 8b
      return { prev: e, next: stopWrite(e, reason!, now), effects: STOP_EFFECTS(reason!), alerts: [], row: row.id };
    case "expire": // row 7
      return { prev: e, next: stopWrite(e, "expired", now), effects: STOP_EFFECTS("expired"), alerts: [], row: row.id };
    case "dispute": { // row 10
      const wasStopped = STOPPED_LIKE.includes(e.state);
      if (e.state === "stopped" && e.stop_reason === "dispute" && e.dispute_open) return noChange(e); // one-shot: no re-clear
      const next: EstateRecord = wasStopped
        ? { ...e, state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null,
            notice_t14_sent_at: null, notice_t1_sent_at: null, window_record_sequence: null,
            export_started_at: null, export_done_at: null }
        : stopWrite(e, "dispute", now);
      const effects = STOP_EFFECTS("dispute").filter((x) => !(wasStopped && x.kind === "stopMachine"));
      return { prev: e, next, effects, alerts: [], row: row.id };
    }
    case "end_window": // row 8a: hold clock and stamps untouched, no new stop notice
      return { prev: e, next: { ...e, state: "stopped", stop_reason: reason, window_record_sequence: null,
        export_started_at: null, export_done_at: null },
        effects: STOP_EFFECTS(reason!), alerts: [], row: row.id };
    case "mark_pending_stop": // row 2b: no ready assertion, stop at completion
      // T12: a pending dispute is never replaced by a later non-dispute reason (only won/lost clears a dispute).
      if (e.pending_stop_reason === "dispute") return noChange(e);
      return { prev: e, next: { ...e, pending_stop_reason: reason }, effects: [], alerts: [], row: row.id };
    case "stop_at_ready": { // row 2b completion
      if (!e.pending_stop_reason) return noChange(e);
      return { prev: e, next: stopWrite(e, e.pending_stop_reason, now), effects: STOP_EFFECTS(e.pending_stop_reason), alerts: [], row: row.id };
    }
    case "export_window": // row 12: window opens (state only)
      // Write only: the machine is not touched until this state is committed (row 12a runs on a later step).
      return { prev: e, effects: [], alerts: [], row: row.id,
        next: { ...e, state: "export-only", window_record_sequence: e.record!.sequence, export_windows_used: (e.export_windows_used ?? 0) + 1 } };
    case "start_job": // row 12a: persisted marker first (reconcile writes it before the effects run)
      return { prev: e, effects: [{ kind: "startMachine", mode: "export-only" }, { kind: "runExportJob" }], alerts: [], row: row.id,
        next: { ...e, export_started_at: now } };
    case "end_window_idle": // row 12b: stop again (idempotent); hold clock and stamps untouched; no notice, no gateway call
      return { prev: e, effects: [{ kind: "stopMachine" }], alerts: [], row: row.id,
        next: { ...e, state: "stopped", window_record_sequence: null, export_started_at: null, export_done_at: null } };
    case "resume": // row 13, T6: stop_reason kept until running (gateway text, failure restore)
      return { prev: e, effects: [
        { kind: "startMachine", mode: "normal" }, { kind: "remintSelfAgentTokens" }, { kind: "waitHealthy" },
      ], alerts: [], row: row.id,
        next: { ...e, state: "resuming", stopped_at: null, destroy_after: null,
          notice_t14_sent_at: null, notice_t1_sent_at: null, export_windows_used: 0 } };
  }
}

/** An export-only estate that no record row moved: start the job (once, if safe) or end the window. A stop is always safe. */
function windowStep(e: EstateRecord, now: number, ctx: Ctx, open: Decision): Decision {
  const restored = ctx.storeRestored === true && ctx.freshPullDone !== true;
  const mayStart = e.export_started_at == null && e.window_record_sequence !== null && (PROFILES as readonly string[]).includes(e.profile) && !restored && !e.dispute_open;
  const kind: EventKind = mayStart ? "window_start" : "window_end";
  const d = decideEvent(open.next, kind, open.next.record, true, now, ctx);
  return d.row === null ? open : { ...d, prev: open.prev, alerts: [...open.alerts, ...d.alerts] };
}

export function decide(estate: EstateRecord, input: Input, now: number, ctx: Ctx = {}): Decision {
  const d = decideCore(estate, input, now, ctx);
  // Rows 8a and 10 (record-driven) win; otherwise an open window always moves on: never left standing (T5, T15).
  return estate.state === "export-only" && d.row === null && d.next.state === "export-only" ? windowStep(estate, now, ctx, d) : d;
}

function decideCore(estate: EstateRecord, input: Input, now: number, ctx: Ctx): Decision {
  // C4 section 1: unknown/missing profile is refused everywhere (defence-shield: OPEN-1).
  if (!(PROFILES as readonly string[]).includes(estate.profile)) return noChange(estate);
  // T2 restored store: refuse every record-driven transition until a fresh pull.
  if (ctx.storeRestored === true && ctx.freshPullDone !== true) return noChange(estate);

  const { kind, watermark, replay } = classify(estate, input, now);
  let d: Decision;
  if (kind === "other_status") {
    // No stop_reason exists for it (C4 OPEN-2/OPEN-6): no state change, alert, watermark advances so an older grant cannot replay past it.
    const rec = watermark ?? estate.record;
    d = { prev: estate, next: watermark ? { ...estate, record: watermark } : estate, effects: [], row: null,
      alerts: [`record status "${rec?.status}" has no stop_reason: nothing stopped (C4 OPEN-2/OPEN-6)`] };
  } else if (kind === "unverified" || kind === "stale_sequence" || kind === "older_issued") {
    d = noChange(estate);
  } else {
    d = decideEvent(estate, kind, watermark ?? estate.record, replay, now, ctx);
    if (watermark) d = { ...d, next: { ...d.next, record: watermark } };
  }
  // One-shot stop notice (T7): requested while it is not recorded sent on a stopped estate, never once it is.
  if (d.next.state === "stopped" && d.next.stop_reason && !noticeRecorded(d.next, "stop") &&
      !d.effects.some((x) => x.kind === "requestNotice")) {
    d = { ...d, effects: [...d.effects, { kind: "requestNotice", notice: "stop" }] };
  }
  return d;
}
