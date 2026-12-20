// Sandbox expiry clock, its notices and the day-30 stop (C-W4-27; ADR-0170 T1-T4, T7, T15, rows 2, 2b, 3, 7;
// FFE specs/contracts/C4-estate-record-and-stop-contract.md). The worker is the only writer of lifetime state; it moves
// an estate only on its own stored timers here. Every transition writes its audit row through EstateRepo.commit, which
// must write the record and the audit row in one transaction (the SQLite table is C-W4-18's; owed).
//
// Not built here (owed, see README): the estate table (C-W4-18), the real stop path (C-W4-53; reached through the
// StopPath port), the notice signer and the two notice templates (C-W2-30, FFE), the ready-assertion signer, row 2a
// (branch 1b does not exist until Don rules, ADR-0170 row 1b), and wiring into main.ts.

export const DAY_S = 86_400;
export const SANDBOX_DAYS = 30;
export const EXPORT_WINDOW_START_DAYS = 22; // window [ready_at + 22 d, ready_at + 29 d): days 23-29 (ADR-0170 T4)
export const EXPORT_WINDOW_END_DAYS = 29;
export const HOLD_DAYS = 90;
/** Epoch seconds above this are refused as milliseconds misread as seconds (C4 section 0: times are seconds). */
export const MAX_EPOCH_S = 99_999_999_999;

export const TEMPLATE_EXPORT_WINDOW = "estate_export_window_open"; // FFE mail_templates, added in FFE PR 233 (draft); wording [placeholder]
export const TEMPLATE_SANDBOX_EXPIRED = "estate_sandbox_expired"; // FFE mail_templates, added in FFE PR 233 (draft); wording [placeholder]

export type EstateState =
  | "provisioning" | "provision-failed" | "running" | "stopped" | "export-only" | "resuming"
  | "destroy-eligible" | "awaiting-protected-act" | "destroying" | "destroyed";
export type StopReason = "expired" | "failed_renewal" | "reversed_payment" | "capture_failed" | "dispute" | "dispute_lost";
export type Profile = "sandbox" | "individual" | "team" | "enterprise";

/** The mail sender's accepted record (FFE services/frontdoor/mailer.py NoticeAccepted). "Recorded sent" is this record,
 *  stored (ADR-0170 T7). Storing it beside the C4 stamp is a C4 extension (C4 correction owed). */
export interface NoticeAccepted { notice_id: string; request_id: string; template_id: string; recipients: number; accepted_at: string }
/** billingd's answer to the signed ready assertion (row 2). Stored beside the record: C4 extension, owed. */
export interface ReadyAsserted { assertion_id: string; accepted_at: string }

export interface EstateRecord {
  organisation_id: string;
  estate_id: string;
  purchase_key: string;
  profile: Profile;
  state: EstateState;
  stop_reason: StopReason | null;
  ready_at: number | null;
  expires_at: number | null;
  stopped_at: number | null;
  destroy_after: number | null;
  destroy_hold: unknown;
  dispute_open: boolean;
  notice_t14_sent_at: number | null;
  notice_t1_sent_at: number | null;
  notice_stop_sent_at: number | null;
  notice_export_window_sent_at: number | null;
  // C4 extensions (correction owed):
  notice_stop_accepted?: NoticeAccepted | null;
  notice_export_window_accepted?: NoticeAccepted | null;
  ready_asserted?: ReadyAsserted | null;
  [k: string]: unknown;
}

export interface AuditEntry { kind: string; body: Record<string, unknown> }

/** C-W4-18 provides the SQLite implementation; commit writes the record and its audit row in one transaction. */
export interface EstateRepo {
  list(): EstateRecord[];
  commit(next: EstateRecord, audit: AuditEntry, nowS: number): void;
}

/** Wall time in integer epoch seconds. Separate from the lease's boot clock (clock.ts), which is used here only to
 *  cross-check how far the wall clock moved. */
export interface WallClock { nowEpochS(): number }
export interface BootClock { nowS(): number }

export interface Ports {
  /** C-W4-53's stop path. Must be idempotent: stopping a stopped machine succeeds (ADR-0170 T1 has no "stopping"). */
  stop(estate: EstateRecord, reason: StopReason): Promise<void>;
  /** Signed C-W2-30 notice request with a fresh request id each call. Resolves only with an accepted record; a
   *  refusal (409 replayed, 503 unavailable, anything else) rejects and nothing is stored. */
  notice(estate: EstateRecord, templateId: string, requestId: string): Promise<NoticeAccepted>;
  /** Signed ready assertion to billingd (row 2). Resolves only with billingd's acceptance. */
  assertReady(estate: EstateRecord): Promise<ReadyAsserted>;
  /** Fresh read of paid state: "paid_upgrade" when an Individual subscription is paid for this estate. Rejects when
   *  billing cannot be read (row 7: stop anyway). */
  paidState(estate: EstateRecord): Promise<"paid_upgrade" | "not_upgraded">;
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

/** X2-style open values: the sweep interval and the skew tolerance are [placeholder] (ADR-0170 T4, section 5); an
 *  unset, empty, non-integer or placeholder value refuses, and the sweeper does not start. */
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

/** Rows 2 and 2b, provisioning -> running. Sets ready_at, and for a Sandbox expires_at = ready_at + 30 d, once.
 *  A removing record in force (row 2b) refuses: the clock never starts and no ready assertion is sent; the reconciler
 *  (C-W4-53) applies its stop row. The ready assertion is sent after the commit; if it fails it is retried by the
 *  sweeper (one-shot, level-triggered). */
export async function markReady(repo: EstateRepo, ports: Ports, rec: EstateRecord, nowS: number,
                                removingRecordInForce: boolean): Promise<EstateRecord> {
  epochS("now", nowS);
  if (rec.state !== "provisioning") throw new ExpiryRefused("not_provisioning", `state is ${rec.state}`);
  if (rec.ready_at !== null || rec.expires_at !== null) throw new ExpiryRefused("clock_already_set", "ready_at is set once");
  if (removingRecordInForce) {
    throw new ExpiryRefused("removing_record_in_force", "row 2b: provisioning completes into stopped (C-W4-53); clock not started");
  }
  ports.guardAct(); // the clock start is written only under a live lease
  const next: EstateRecord = {
    ...rec,
    state: "running",
    ready_at: nowS,
    expires_at: rec.profile === "sandbox" ? nowS + SANDBOX_DAYS * DAY_S : null,
  };
  repo.commit(next, { kind: "estate_ready", body: { estate_id: rec.estate_id, ready_at: next.ready_at, expires_at: next.expires_at } }, nowS);
  return sendReadyAssertion(repo, ports, next, nowS);
}

async function sendReadyAssertion(repo: EstateRepo, ports: Ports, rec: EstateRecord, nowS: number): Promise<EstateRecord> {
  try {
    ports.guardAct();
    const accepted = await ports.assertReady(rec);
    const next = { ...rec, ready_asserted: accepted };
    repo.commit(next, { kind: "ready_asserted", body: { estate_id: rec.estate_id, assertion_id: accepted.assertion_id } }, nowS);
    return next;
  } catch (err) {
    ports.alert("ready_assertion_failed", errText(err), rec.estate_id);
    return rec;
  }
}

/** Row 3: final provisioning failure. Terminal; the clock never starts. */
export function markProvisionFailed(repo: EstateRepo, rec: EstateRecord, nowS: number): EstateRecord {
  epochS("now", nowS);
  if (rec.state !== "provisioning") throw new ExpiryRefused("not_provisioning", `state is ${rec.state}`);
  const next: EstateRecord = { ...rec, state: "provision-failed", ready_at: null, expires_at: null };
  repo.commit(next, { kind: "estate_provision_failed", body: { estate_id: rec.estate_id } }, nowS);
  return next;
}

/** The gateway's answer for an estate that is not serving (C4 section 2). null: serving. */
export function gatewayAnswer(rec: EstateRecord): string | null {
  if (rec.state === "running") return null;
  if (rec.state === "stopped" && rec.stop_reason === "expired") return "expired, upgrade to resume";
  if (rec.state === "stopped") return `stopped, ${rec.stop_reason ?? "unknown"}`;
  return `unavailable, ${rec.state}`;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : "unknown error");

/** The sweeper (ADR-0170 T2 level-triggered: every sweep re-applies the rows). One estate's failure never stops the
 *  sweep of the others. Forward and backward wall-clock jumps refuse the whole sweep. */
export class ExpirySweeper {
  private last: { wall: number; boot: number } | null = null;
  private highWater = 0;

  constructor(private readonly o: { repo: EstateRepo; ports: Ports; wall: WallClock; boot: BootClock; config: SweeperConfig }) {}

  /** Clock check. Backward: below the highest wall time this sweeper has acted on. Forward: the wall clock moved more
   *  than the boot clock (plus tolerance) since the last sweep, which would stop a paid Sandbox early. */
  private checkClocks(): number | null {
    const wall = this.o.wall.nowEpochS();
    const boot = this.o.boot.nowS();
    try {
      epochS("now", wall);
    } catch (err) {
      this.o.ports.alert("clock_refused", errText(err));
      return null;
    }
    if (wall < this.highWater) {
      this.o.ports.alert("clock_backward", `wall clock ${wall} below ${this.highWater}: sweep refused`);
      return null;
    }
    if (this.last) {
      const wallMoved = wall - this.last.wall;
      const bootMoved = boot - this.last.boot;
      if (Math.abs(wallMoved - bootMoved) > this.o.config.skewToleranceS) {
        // No re-baseline: every later sweep is judged against the last agreeing baseline, so a jump keeps refusing
        // (alerting each sweep) until the wall clock agrees again. Re-baselining here would accept the jump one interval later.
        this.o.ports.alert("clock_skew", `wall moved ${wallMoved}s, boot moved ${bootMoved}s: sweep refused`);
        return null;
      }
    }
    this.last = { wall, boot };
    this.highWater = wall;
    return wall;
  }

  private running = false;

  /** One sweep at a time: an overlapping call is refused, never interleaved (no duplicate notices or competing commits). */
  async sweep(): Promise<void> {
    if (this.running) {
      this.o.ports.alert("sweep_overlap", "a sweep is still running: this one is refused");
      return;
    }
    this.running = true;
    try {
      const now = this.checkClocks();
      if (now === null) return;
      for (const rec of this.o.repo.list()) {
        try {
          await this.one(rec, now);
        } catch (err) {
          this.o.ports.alert("sweep_estate_failed", errText(err), rec.estate_id);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async one(rec: EstateRecord, now: number): Promise<void> {
    const { repo, ports } = this.o;
    if (rec.state === "running" && rec.ready_at !== null && !rec.ready_asserted) {
      rec = await sendReadyAssertion(repo, ports, rec, now);
    }
    if (rec.state === "running" && rec.profile === "sandbox") {
      const readyAt = epochS("ready_at", rec.ready_at);
      const expiresAt = epochS("expires_at", rec.expires_at);
      if (expiresAt !== readyAt + SANDBOX_DAYS * DAY_S) {
        ports.alert("timer_mismatch", "expires_at is not ready_at + 30 d: no action", rec.estate_id);
        return;
      }
      if (now >= expiresAt) {
        await this.expire(rec, now);
        return;
      }
      // Only inside the window: a late "export now" notice after ready_at + 29 d would be false (fail closed: unsent).
      const inExportWindow = now >= readyAt + EXPORT_WINDOW_START_DAYS * DAY_S && now < readyAt + EXPORT_WINDOW_END_DAYS * DAY_S;
      if (inExportWindow && rec.notice_export_window_sent_at === null) {
        await this.notify(rec, now, TEMPLATE_EXPORT_WINDOW, "notice_export_window_sent_at", "notice_export_window_accepted");
      }
      return;
    }
    if (rec.state === "stopped" && rec.stop_reason === "expired" && rec.notice_stop_sent_at === null) {
      await this.notify(rec, now, TEMPLATE_SANDBOX_EXPIRED, "notice_stop_sent_at", "notice_stop_accepted");
    }
  }

  /** Row 7. A fresh paid read showing an upgrade defers to row 6 (C-W4-30), alerting every sweep; an unreadable billing
   *  answer stops anyway; a failed stop keeps the estate running and is retried next sweep. */
  private async expire(rec: EstateRecord, now: number): Promise<void> {
    const { repo, ports } = this.o;
    let paid: "paid_upgrade" | "not_upgraded" | "unavailable";
    try {
      paid = await ports.paidState(rec);
    } catch {
      paid = "unavailable";
    }
    if (paid === "paid_upgrade") {
      ports.alert("expiry_deferred_upgrade", "paid upgrade seen at expiry: row 6 (C-W4-30) applies; not stopped", rec.estate_id);
      return;
    }
    try {
      ports.guardAct();
      await ports.stop(rec, "expired");
    } catch (err) {
      ports.alert("expiry_stop_failed", `stop not made, estate keeps running: ${errText(err)}`, rec.estate_id);
      return;
    }
    const next: EstateRecord = {
      ...rec,
      state: "stopped",
      stop_reason: "expired",
      stopped_at: now,
      destroy_after: now + HOLD_DAYS * DAY_S,
      notice_t14_sent_at: null, // cleared whenever destroy_after changes (T4)
      notice_t1_sent_at: null,
      notice_stop_sent_at: null, // cleared in the write that sets stopped_at (T7)
      notice_stop_accepted: null,
    };
    repo.commit(next, {
      kind: "estate_expired",
      body: { estate_id: rec.estate_id, stopped_at: next.stopped_at, destroy_after: next.destroy_after, billing: paid },
    }, now);
    await this.notify(next, now, TEMPLATE_SANDBOX_EXPIRED, "notice_stop_sent_at", "notice_stop_accepted");
  }

  /** One-shot informational notice (T7): stamped only on an accepted record; any refusal alerts and is retried with a
   *  new request id next sweep (a duplicate mail is accepted, a missing one is not). */
  private async notify(rec: EstateRecord, now: number, templateId: string,
                       stamp: "notice_stop_sent_at" | "notice_export_window_sent_at",
                       store: "notice_stop_accepted" | "notice_export_window_accepted"): Promise<void> {
    const { repo, ports } = this.o;
    let accepted: NoticeAccepted;
    const requestId = ports.newRequestId();
    try {
      ports.guardAct();
      accepted = await ports.notice(rec, templateId, requestId);
    } catch (err) {
      ports.alert("notice_not_sent", `${templateId}: ${errText(err)}`, rec.estate_id);
      return;
    }
    if (accepted.template_id !== templateId || accepted.request_id !== requestId) {
      ports.alert("notice_not_sent", `${templateId}: accepted record names ${accepted.template_id} / ${accepted.request_id}`, rec.estate_id);
      return;
    }
    const next: EstateRecord = { ...rec, [stamp]: now, [store]: accepted };
    repo.commit(next, { kind: "notice_sent", body: { estate_id: rec.estate_id, template_id: templateId, notice_id: accepted.notice_id } }, now);
  }
}
