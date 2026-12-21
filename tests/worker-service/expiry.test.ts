// C-W4-27: Sandbox expiry clock, export-window notice and the day-30 stop (ADR-0170 T4, T7, T15, rows 2, 2b, 3, 7;
// FFE C4). The estate table is the real lifetime store; machine, mail and billingd are fakes behind the ports.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyAudit } from "../../worker-service/src/audit";
import type { DatabaseSync } from "../../worker-service/src/db";
import {
  DAY_S, ExpiryRefused, ExpirySweeper, TEMPLATE_EXPORT_WINDOW, loadSweeperConfig, markProvisionFailed, markReady,
  type Ports,
} from "../../worker-service/src/expiry";
import {
  alertedFor, apply, decide, estateIds, reassertStop, restartRunning, gatewayAnswer, loadEstate, noticeRecorded, putEstate, reconcileOnce, TEMPLATE_SANDBOX_EXPIRED,
  type EstateRecord, type NoticeAccepted, type ReconcileDeps,
} from "../../worker-service/src/lifetime/index.ts";
import { start } from "../../worker-service/src/main";
import { Serial } from "../../worker-service/src/serial";
import { openStore } from "../../worker-service/src/store";
import { tempDir } from "./helpers";
import { fakePorts, fixture, fromFixture } from "./lifetime/helpers";

class FakePorts implements Ports {
  machine = "started";
  stops: Array<{ estate: string }> = [];
  starts: string[] = [];
  gateway: string[] = [];
  gatewayReasons: Array<string | null> = [];
  notices: Array<{ template: string; request: string }> = [];
  stopNotices: Array<{ template: string | null }> = [];
  alerts: string[] = [];
  asserted: string[] = [];
  stopFails = false;
  answerLost = false;
  noticeRefusal: string | null = null;
  stopNoticeRefused = false;
  assertFails = false;
  paid: unknown = "not_upgraded";
  paidHook: (() => void) | null = null;
  noticeHook: (() => void) | null = null;
  assertHook: (() => void) | null = null;
  startHook: (() => void) | null = null;
  stopHook: (() => void) | null = null;
  leaseLive = true;
  stopGate: Promise<void> | null = null;
  wrongRequestId = false;
  wrongTemplate: string | null = null;
  trusted: number | null | "wall" = "wall";
  private n = 0;
  constructor(private readonly clocks: Clocks) {}
  private accept(template: string, request: string): NoticeAccepted {
    return { notice_id: `n-${this.notices.length + this.stopNotices.length}`, request_id: this.wrongRequestId ? "req-other" : request,
      template_id: this.wrongTemplate ?? template, recipients: 1, accepted_at: "2027-01-01T00:00:00Z" };
  }
  effects(e: EstateRecord) {
    return {
      ...fakePorts(),
      stopMachine: async () => {
        if (this.stopGate) await this.stopGate;
        if (this.stopFails) throw new Error("fly stop failed");
        this.machine = "stopped";
        this.stops.push({ estate: e.estate_id });
        this.stopHook?.();
        if (this.answerLost) throw new Error("answer lost");
      },
      startMachine: async () => { this.machine = "started"; this.starts.push(e.estate_id); this.startHook?.(); },
      setGatewayAnswer: async (a: { answer: string; reason: string | null }) => {
        this.gateway.push(a.answer);
        this.gatewayReasons.push(a.reason);
      },
      requestNotice: async (_n: "stop", _e: EstateRecord, r: { requestId: string; templateId: string | null }) => {
        if (this.noticeRefusal || this.stopNoticeRefused) throw new Error("refused");
        this.stopNotices.push({ template: r.templateId });
        return this.accept(r.templateId ?? "[fixture] stop", r.requestId);
      },
    };
  }
  async notice(_e: EstateRecord, template: string, request: string): Promise<NoticeAccepted> {
    if (this.noticeRefusal) throw new Error(this.noticeRefusal);
    this.notices.push({ template, request });
    this.noticeHook?.();
    return this.accept(template, request);
  }
  async assertReady(e: EstateRecord) {
    if (this.assertFails) throw new Error("billingd unreachable");
    this.asserted.push(e.estate_id);
    this.assertHook?.();
    return { assertion_id: `a-${e.estate_id}`, accepted_at: "2027-01-01T00:00:00Z" };
  }
  async paidState(): Promise<"paid_upgrade" | "not_upgraded"> {
    this.paidHook?.();
    if (this.paid === "unavailable") throw new Error("billing unreadable");
    return this.paid as "paid_upgrade" | "not_upgraded";
  }
  async trustedTime(): Promise<number | null> { return this.trusted === "wall" ? this.clocks.wall : this.trusted; }
  guardAct(): void { if (!this.leaseLive) throw new Error("lease_expired"); }
  alert(code: string): void { this.alerts.push(code); }
  newRequestId(): string { return `req-${++this.n}`; }
}

class Clocks {
  wall = 0;
  boot = 1000;
  set(t: number): void { this.boot += t - this.wall; this.wall = t; }
}

const fixtureRecord = (id: string): EstateRecord => fromFixture(id);
const asserted = { ready_asserted: { assertion_id: "a", accepted_at: "x" } };
const provisioning = (profile = "sandbox"): EstateRecord => ({
  ...fixtureRecord("r-sandbox-running"), profile, state: "provisioning", ready_at: null, expires_at: null,
});

let tmp: { dir: string; cleanup: () => void };
let db: DatabaseSync;
let ports: FakePorts;
let clocks: Clocks;
let sweeper: ExpirySweeper;

const repo = {
  put: (r: EstateRecord) => putEstate(db, r, new Date(0)),
  get: (id: string) => loadEstate(db, id)!,
  list: () => estateIds(db).map((id) => loadEstate(db, id)!),
  events: () => db.prepare("SELECT body FROM audit_log WHERE kind = 'lifetime_transition' ORDER BY seq").all()
    .map((r) => String(JSON.parse(String(r.body)).event)),
};
const ready = async (r: EstateRecord, nowS: number, removing = false) => {
  repo.put(r);
  return markReady(db, ports, r.estate_id, nowS, removing);
};

const newSweeper = (portTimeoutMs?: number) => new ExpirySweeper({
  db, ports, wall: { nowEpochS: () => clocks.wall }, boot: { nowS: () => clocks.boot },
  config: { intervalS: 60, skewToleranceS: 5 }, portTimeoutMs,
});
const sweepAt = async (t: number) => { clocks.set(t); await sweeper.sweep(); };

beforeEach(() => {
  tmp = tempDir();
  db = openStore(join(tmp.dir, "w.db"));
  clocks = new Clocks();
  ports = new FakePorts(clocks);
  sweeper = newSweeper();
});
afterEach(() => { db.close(); tmp.cleanup(); });

describe("C4 cases c1 and c2 (row 7)", () => {
  for (const c of fixture.cases.filter((x: { case: string }) => x.case.startsWith("c1") || x.case.startsWith("c2"))) {
    it(c.case, async () => {
      const rec = { ...fixtureRecord(c.record), ...asserted };
      repo.put(rec);
      await sweepAt(c.now);
      const got = repo.get(rec.estate_id);
      expect(got.state).toBe(c.expect.state);
      if (c.expect.change === false) {
        // Whole record: at c2's `now` (ready_at + 29 d + 86399 s) the export window [22 d, 29 d) is closed, so no notice.
        expect(got).toEqual(rec);
        expect(ports.stops).toHaveLength(0);
        expect(ports.notices).toHaveLength(0);
      } else {
        expect(got.stop_reason).toBe(c.expect.stop_reason);
        expect(got.stopped_at).toBe(c.expect.stopped_at);
        expect(got.destroy_after).toBe(c.expect.destroy_after);
        expect([got.notice_t14_sent_at, got.notice_t1_sent_at]).toEqual([null, null]);
        expect(gatewayAnswer(got)).toBe("expired, upgrade to resume");
      }
    });
  }
});

describe("rows 2, 2b, 3: the clock starts once, at ready, for a Sandbox only", () => {
  it("ready sets ready_at and expires_at = ready_at + 30 d, sends the ready assertion and writes audit rows", async () => {
    const r = provisioning();
    const got = await ready(r, 1_800_000_000);
    expect(got.state).toBe("running");
    expect(got.ready_at).toBe(1_800_000_000);
    expect(got.expires_at).toBe(1_800_000_000 + 30 * DAY_S);
    expect(ports.asserted).toEqual([r.estate_id]);
    expect(repo.events()).toEqual(["ready", "ready_asserted"]);
  });
  it("an Individual gets ready_at but no expiry clock", async () => {
    const got = await ready(provisioning("individual"), 1_800_000_000);
    expect(got.expires_at).toBeNull();
  });
  it("a second ready never moves the clock", async () => {
    const got = await ready(provisioning(), 1_800_000_000);
    await expect(ready({ ...got, state: "provisioning" }, 1_900_000_000))
      .rejects.toMatchObject({ code: "clock_already_set" });
  });
  it("row 2b: a removing record in force refuses; no clock, no assertion, nothing written", async () => {
    await expect(ready(provisioning(), 1_800_000_000, true)).rejects.toMatchObject({ code: "removing_record_in_force" });
    await expect(ready({ ...provisioning(), pending_stop_reason: "failed_renewal" }, 1_800_000_000))
      .rejects.toMatchObject({ code: "removing_record_in_force" });
    expect(ports.asserted).toHaveLength(0);
    expect(repo.events()).toHaveLength(0);
  });
  it("markReady without a live lease writes no clock start", async () => {
    ports.leaseLive = false;
    await expect(ready(provisioning(), 1_800_000_000)).rejects.toThrow("lease_expired");
    expect(repo.list().filter((r) => r.ready_at !== null)).toHaveLength(0);
    expect(ports.asserted).toHaveLength(0);
  });
  it("row 3: a provisioning failure never starts the clock and the sweeper never stops it", async () => {
    repo.put(provisioning());
    const got = markProvisionFailed(db, provisioning().estate_id, 1_800_000_000);
    expect([got.state, got.ready_at, got.expires_at]).toEqual(["provision-failed", null, null]);
    await sweepAt(1_800_000_000 + 400 * DAY_S);
    expect(ports.stops).toHaveLength(0);
    expect(ports.notices).toHaveLength(0);
    expect(repo.events()).toEqual(["provision_failed"]);
  });
  it("a failed ready assertion alerts and is retried by the next sweep, once", async () => {
    ports.assertFails = true;
    const got = await ready(provisioning(), 1_800_000_000);
    expect(got.ready_asserted).toBeNull();
    expect(ports.alerts).toContain("ready_assertion_failed");
    ports.assertFails = false;
    await sweepAt(1_800_000_060);
    await sweepAt(1_800_000_120);
    expect(ports.asserted).toHaveLength(1);
  });
  it("times in milliseconds are refused", async () => {
    await expect(ready(provisioning(), 1_800_000_000_000)).rejects.toBeInstanceOf(ExpiryRefused);
  });
});

describe("T4/T7 boundaries: one second before and at", () => {
  const READY = 1_800_000_000;
  const start = async () => { await ready(provisioning(), READY); clocks.set(READY); await sweeper.sweep(); };
  const id = () => provisioning().estate_id;

  it("export-window notice: not at ready + 22 d - 1 s, once at ready + 22 d", async () => {
    await start();
    await sweepAt(READY + 22 * DAY_S - 1);
    expect(ports.notices).toHaveLength(0);
    await sweepAt(READY + 22 * DAY_S);
    await sweepAt(READY + 22 * DAY_S + 60);
    expect(ports.notices.map((n) => n.template)).toEqual([TEMPLATE_EXPORT_WINDOW]);
    const got = repo.get(id());
    expect(got.notice_export_window_sent_at).toBe(READY + 22 * DAY_S);
    expect(got.notice_export_window_accepted?.template_id).toBe(TEMPLATE_EXPORT_WINDOW);
  });
  it("export-window notice: sent at ready + 29 d - 1 s, never at or after ready + 29 d (window closed)", async () => {
    await start();
    await sweepAt(READY + 29 * DAY_S - 1);
    expect(ports.notices.map((n) => n.template)).toEqual([TEMPLATE_EXPORT_WINDOW]);
  });
  it("export-window notice missed (worker down days 22-29): not sent late; the record is unchanged", async () => {
    await start();
    const before = repo.get(id());
    await sweepAt(READY + 29 * DAY_S);
    await sweepAt(READY + 30 * DAY_S - 1);
    expect(ports.notices).toHaveLength(0);
    expect(repo.get(id())).toEqual(before);
  });
  it("stop: not at ready + 30 d - 1 s, at ready + 30 d, once, with its notice once", async () => {
    await start();
    await sweepAt(READY + 30 * DAY_S - 1);
    expect(ports.stops).toHaveLength(0);
    await sweepAt(READY + 30 * DAY_S);
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.stops).toEqual([{ estate: id() }]);
    expect(repo.get(id()).stop_reason).toBe("expired");
    expect(ports.stopNotices).toEqual([{ template: TEMPLATE_SANDBOX_EXPIRED }]);
    const got = repo.get(id());
    expect(got.stopped_at).toBe(READY + 30 * DAY_S);
    expect(got.destroy_after).toBe(READY + 120 * DAY_S);
    expect(got.notice_stop_sent_at).toBe(READY + 30 * DAY_S);
  });
});

describe("guards, each negated", () => {
  const READY = 1_800_000_000;
  const running = async () => { await ready(provisioning(), READY); clocks.set(READY); await sweeper.sweep(); };
  const id = () => provisioning().estate_id;

  it("a failed stop keeps the estate running, alerts, and is retried next sweep", async () => {
    await running();
    ports.stopFails = true;
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id()).state).toBe("running");
    expect(ports.alerts).toContain("expiry_stop_failed");
    ports.stopFails = false;
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(repo.get(id()).state).toBe("stopped");
    expect(repo.get(id()).stopped_at).toBe(READY + 30 * DAY_S + 60); // later stopped_at moves destroy_after later: safe
  });
  it("a paid upgrade seen at expiry defers to row 6 and alerts every sweep", async () => {
    await running();
    ports.paid = "paid_upgrade";
    await sweepAt(READY + 30 * DAY_S);
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.stops).toHaveLength(0);
    expect(ports.alerts.filter((a) => a === "expiry_deferred_upgrade")).toHaveLength(2);
  });
  it("billing unavailable at expiry stops anyway (row 7)", async () => {
    await running();
    ports.paid = "unavailable";
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id()).state).toBe("stopped");
  });
  it("no lease: no stop and no notice (row 22)", async () => {
    await running();
    ports.leaseLive = false;
    await sweepAt(READY + 22 * DAY_S);
    await sweepAt(READY + 30 * DAY_S);
    expect(ports.stops).toHaveLength(0);
    expect(ports.notices).toHaveLength(0);
    expect(repo.get(id()).state).toBe("running");
  });
  for (const refusal of ["409 replayed", "503 mail unavailable"]) {
    it(`a notice refusal (${refusal}) is never stored as sent; the retry uses a new request id`, async () => {
      await running();
      ports.noticeRefusal = refusal;
      await sweepAt(READY + 22 * DAY_S);
      expect(repo.get(id()).notice_export_window_sent_at).toBeNull();
      ports.noticeRefusal = null;
      await sweepAt(READY + 22 * DAY_S + 60);
      expect(repo.get(id()).notice_export_window_sent_at).toBe(READY + 22 * DAY_S + 60);
      expect(ports.notices[0].request).not.toBe("req-1");
    });
  }
  it("a refused stop notice never blocks the stop; the lifetime row asks again until it is recorded", async () => {
    await running();
    ports.noticeRefusal = "503";
    await sweepAt(READY + 30 * DAY_S);
    const got = repo.get(id());
    expect([got.state, got.notice_stop_sent_at, noticeRecorded(got, "stop")]).toEqual(["stopped", null, false]);
    ports.noticeRefusal = null;
    const again = await apply(decide(got, { type: "none" }, READY + 30 * DAY_S + 60),
      { ...ports.effects(got), leaseHeld: () => true }, READY + 30 * DAY_S + 60);
    expect(again.record.notice_stop_sent_at).toBe(READY + 30 * DAY_S + 60);
    expect(ports.stopNotices).toEqual([{ template: TEMPLATE_SANDBOX_EXPIRED }]);
  });
  it("the stop write clears t14, t1 and the stop stamp (T4, T7)", async () => {
    await running();
    repo.put({ ...repo.get(id()), notice_t14_sent_at: 1, notice_t1_sent_at: 2, notice_stop_sent_at: 3 });
    ports.stopNoticeRefused = true; // keep the stop stamp cleared after the write
    await sweepAt(READY + 30 * DAY_S);
    const got = repo.get(id());
    expect([got.notice_t14_sent_at, got.notice_t1_sent_at, got.notice_stop_sent_at]).toEqual([null, null, null]);
  });
  it("forward wall-clock jump against the boot clock refuses the sweep", async () => {
    await running();
    clocks.wall = READY + 30 * DAY_S; // wall jumps 30 days, boot moves 0
    await sweeper.sweep();
    expect(ports.alerts).toContain("clock_skew");
    expect(ports.stops).toHaveLength(0);
  });
  it("a forward jump keeps refusing on later sweeps (no re-baseline) until the wall clock agrees again", async () => {
    await running();
    const agreed = { wall: clocks.wall, boot: clocks.boot };
    clocks.wall = READY + 30 * DAY_S; // wall jumps 30 days, boot moves 0
    await sweeper.sweep();
    for (let i = 0; i < 3; i++) { clocks.wall += 300; clocks.boot += 300; await sweeper.sweep(); } // normal intervals after the jump
    expect(ports.alerts.filter((a) => a === "clock_skew")).toHaveLength(4);
    expect(ports.stops).toHaveLength(0);
    expect(repo.get(id()).state).toBe("running");
    clocks.wall = agreed.wall + (clocks.boot - agreed.boot); // the wall clock is corrected
    await sweeper.sweep();
    expect(ports.alerts.filter((a) => a === "clock_skew")).toHaveLength(4);
    expect(ports.stops).toHaveLength(0);
  });
  it("an overlapping sweep is refused while one is in flight; no second stop", async () => {
    await running();
    let release!: () => void;
    ports.stopGate = new Promise<void>((r) => { release = r; });
    clocks.set(READY + 30 * DAY_S);
    const first = sweeper.sweep();
    await new Promise((r) => setTimeout(r, 5));
    await sweeper.sweep();
    expect(ports.alerts).toContain("sweep_overlap");
    release();
    await first;
    expect(ports.stops).toHaveLength(1);
  });
  it("an accepted record for another request id is not stored as sent", async () => {
    await running();
    ports.wrongRequestId = true;
    await sweepAt(READY + 22 * DAY_S);
    expect(repo.get(id()).notice_export_window_sent_at).toBeNull();
    expect(repo.get(id()).notice_export_window_accepted ?? null).toBeNull();
    expect(ports.alerts).toContain("notice_not_sent");
  });
  it("backward wall clock refuses the sweep", async () => {
    await running();
    await sweepAt(READY + 100);
    clocks.wall = READY + 50; clocks.boot += 10;
    await sweeper.sweep();
    expect(ports.alerts).toContain("clock_backward");
  });
  it("expires_at that is not ready_at + 30 d is not acted on", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), expires_at: 1_800_000_000 + 10 * DAY_S, ...asserted });
    await sweepAt(1_800_000_000 + 10 * DAY_S);
    expect(ports.stops).toHaveLength(0);
    expect(ports.alerts).toContain("timer_mismatch");
  });
  it("one estate's failure does not stop the sweep of the others", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), estate_id: "est-bad", ready_at: 1.5 }); // not an integer
    repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });
    await sweepAt(1_802_592_000);
    expect(ports.alerts).toContain("sweep_estate_failed");
    expect(ports.stops.map((s) => s.estate)).toEqual(["est-test0001"]);
  });
  it("Individual, stopped and other states are never expired or mailed (no expiry mail for another stop reason)", async () => {
    for (const [n, id] of ["r-individual-running", "r-individual-stopped-failed-renewal", "r-dispute-lost", "r-enterprise-held"].entries()) {
      repo.put({ ...fixtureRecord(id), estate_id: `est-${n}`, notice_stop_sent_at: null, ...asserted });
    }
    await sweepAt(1_900_000_000);
    expect(ports.stops).toHaveLength(0);
    expect(ports.notices).toHaveLength(0);
    expect(ports.stopNotices).toHaveLength(0);
  });
});

describe("T15: exhaustive (state, event) table for the rows this item owns", () => {
  const states = ["provisioning", "provision-failed", "running", "stopped", "export-only", "resuming", "destroy-eligible",
    "awaiting-protected-act", "destroying", "destroyed"] as const;
  for (const state of states) {
    it(`timer at expiry on a Sandbox in '${state}' stops only when running`, async () => {
      repo.put({ ...fixtureRecord("r-sandbox-running"), state, stop_reason: state === "stopped" ? "failed_renewal" : null,
        notice_stop_sent_at: state === "stopped" ? 1 : null, ...asserted });
      await sweepAt(1_802_592_000);
      expect(ports.stops).toHaveLength(state === "running" ? 1 : 0);
    });
    it(`ready in '${state}' is refused unless provisioning`, async () => {
      const r = { ...provisioning(), state };
      if (state === "provisioning") await expect(ready(r, 1_800_000_000)).resolves.toBeTruthy();
      else await expect(ready(r, 1_800_000_000)).rejects.toMatchObject({ code: "not_provisioning" });
    });
  }
});

describe("sweeper config: open values fail closed", () => {
  it("unset, empty and placeholder values refuse", () => {
    for (const v of [undefined, "", "[placeholder]", "0", "1.5"]) {
      expect(() => loadSweeperConfig({ WORKER_SWEEP_INTERVAL_S: v, WORKER_SWEEP_SKEW_TOLERANCE_S: "5" })).toThrow(ExpiryRefused);
    }
    expect(loadSweeperConfig({ WORKER_SWEEP_INTERVAL_S: "60", WORKER_SWEEP_SKEW_TOLERANCE_S: "5" })).toEqual({ intervalS: 60, skewToleranceS: 5 });
  });
});

describe("gate rehearsal (fakes): purchase to stop under a compressed clock", () => {
  it("walks provisioning -> ready -> day 23 notice -> day 30 stop -> gateway answer, audit chain intact", async () => {
    const READY = 1_800_000_000;
    const rec = provisioning(); // a paid one-off verified (C-W3-17) is the provisioning record's purchase_key
    repo.put(rec);
    clocks.set(READY - 600);
    await sweeper.sweep(); // provisioning: nothing to do
    await markReady(db, ports, rec.estate_id, READY, false);
    expect(gatewayAnswer(repo.get(rec.estate_id))).toBeNull();
    for (let day = 1; day <= 31; day++) await sweepAt(READY + day * DAY_S - 1);
    for (let t = READY + 30 * DAY_S - 1; t <= READY + 30 * DAY_S + 1; t++) await sweepAt(t);
    const got = repo.get(rec.estate_id);
    expect(got.state).toBe("stopped");
    expect(gatewayAnswer(got)).toBe("expired, upgrade to resume");
    expect(ports.notices.map((n) => n.template)).toEqual([TEMPLATE_EXPORT_WINDOW]);
    expect(ports.stopNotices).toEqual([{ template: TEMPLATE_SANDBOX_EXPIRED }]);
    expect(ports.stops).toHaveLength(1);
    expect(repo.events()).toEqual(["ready", "ready_asserted", "export_window_notice", "stop_intent", "expiry"]);
    verifyAudit(db);
  });
});

describe("a change made while a port call is out is never overwritten", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const running = async () => { await ready(provisioning(), READY); clocks.set(READY); await sweeper.sweep(); };
  const upgrade = () => repo.put({ ...repo.get(id()), profile: "individual", expires_at: null });
  const dispute = () => repo.put({ ...decide(repo.get(id()), { type: "record", verified: true, sequence: 11, issued_at: READY + 30 * DAY_S,
    status: "hold", expires_at: null, organisation_id: "org-test0001" }, READY + 30 * DAY_S).next });

  it("an upgrade during the paid read: no stop asked, none persisted", async () => {
    await running();
    ports.paidHook = upgrade;
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id())).toMatchObject({ profile: "individual", state: "running", expires_at: null });
    expect(repo.get(id()).stop_intent ?? null).toBeNull();
    expect(ports.stops).toHaveLength(0);
  });
  it("an unrelated change during the paid read: the stop is made on the current record in the same sweep", async () => {
    await running();
    ports.paidHook = () => repo.put({ ...repo.get(id()), display_name: "renamed" });
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id())).toMatchObject({ state: "stopped", display_name: "renamed" });
    expect(ports.alerts).not.toContain("sweep_estate_failed");
  });
  it("a change during the export-window notice is kept, and the sent notice is still recorded", async () => {
    await running();
    ports.noticeHook = upgrade;
    await sweepAt(READY + 22 * DAY_S);
    expect(repo.get(id())).toMatchObject({ profile: "individual", expires_at: null, notice_export_window_sent_at: READY + 22 * DAY_S });
    expect(ports.alerts).not.toContain("sweep_estate_failed");
  });
  it("a dispute seen while settling a lost stop: the machine is not started", async () => {
    await running();
    ports.answerLost = true;
    await sweepAt(READY + 30 * DAY_S);
    ports.paid = "paid_upgrade";
    ports.paidHook = dispute;
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.starts).toHaveLength(0);
    expect(repo.get(id())).toMatchObject({ state: "stopped", dispute_open: true });
  });
  it("an upgrade during the stop call: no stop persisted, then the machine is started again", async () => {
    await running();
    ports.stopHook = () => { ports.stopHook = null; upgrade(); };
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id())).toMatchObject({ profile: "individual", state: "running", stopped_at: null });
    expect(ports.alerts).toContain("expiry_stop_not_written");
    await sweepAt(READY + 30 * DAY_S + 60);
    expect([repo.get(id()).state, ports.machine]).toEqual(["running", "started"]);
    expect(repo.get(id()).stop_intent).toBeNull();
  });
  it("a dispute during the paid read or the stop call keeps dispute_open", async () => {
    for (const hook of ["paidHook", "stopHook"] as const) {
      db.exec("DELETE FROM estate_lifetime");
      ports.paidHook = ports.stopHook = null;
      sweeper = newSweeper();
      await running();
      ports[hook] = () => { ports[hook] = null; dispute(); };
      await sweepAt(READY + 30 * DAY_S);
      await sweepAt(READY + 30 * DAY_S + 60);
      expect(repo.get(id())).toMatchObject({ state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null });
      db.exec("DELETE FROM meta WHERE k = 'sweep_high_water'");
      clocks = new Clocks(); ports = new FakePorts(clocks); sweeper = newSweeper();
    }
  });
  it("lost stop answer, then an upgrade: the next sweep brings the machine back and alerts", async () => {
    await running();
    ports.answerLost = true;
    await sweepAt(READY + 30 * DAY_S);
    expect([repo.get(id()).state, ports.machine]).toEqual(["running", "stopped"]);
    expect(repo.get(id()).stop_intent).toEqual({ reason: "expired", at: READY + 30 * DAY_S });
    upgrade();
    await sweepAt(READY + 30 * DAY_S + 60);
    expect([repo.get(id()).state, ports.machine]).toEqual(["running", "started"]);
    expect(repo.get(id()).stop_intent).toBeNull();
    expect(ports.gateway.at(-1)).toBe("open");
    expect(ports.alerts).toContain("stop_unconfirmed_restarting");
  });
  it("lost stop answer, nothing changed: the next sweep finishes the stop", async () => {
    await running();
    ports.answerLost = true;
    await sweepAt(READY + 30 * DAY_S);
    ports.answerLost = false;
    await sweepAt(READY + 30 * DAY_S + 60);
    expect([repo.get(id()).state, ports.machine]).toEqual(["stopped", "stopped"]);
    expect(repo.get(id()).stop_intent).toBeNull();
  });
  it("lost stop answer, then a paid upgrade not yet in the record: the machine is started, row 6 applies", async () => {
    await running();
    ports.answerLost = true;
    await sweepAt(READY + 30 * DAY_S);
    ports.paid = "paid_upgrade";
    await sweepAt(READY + 30 * DAY_S + 60);
    expect([repo.get(id()).state, ports.machine]).toEqual(["running", "started"]);
  });
  it("the intent is stored before the machine is asked to stop", async () => {
    await running();
    let seen: unknown;
    ports.stopHook = () => { seen = repo.get(id()).stop_intent; };
    await sweepAt(READY + 30 * DAY_S);
    expect(seen).toEqual({ reason: "expired", at: READY + 30 * DAY_S });
  });
});

describe("a notice is recorded sent only with its accepted record (C4 correction 5)", () => {
  const at = 1_800_000_000 + 22 * DAY_S;
  const stamped = (over: Partial<EstateRecord> = {}): EstateRecord =>
    ({ ...fixtureRecord("r-sandbox-running"), ...asserted, notice_export_window_sent_at: at, ...over });
  const accepted = { notice_id: "n", request_id: "r1", template_id: TEMPLATE_EXPORT_WINDOW, recipients: 1, accepted_at: "x" };

  for (const [name, over] of Object.entries({
    "no accepted record": {},
    "no request id": { notice_export_window_accepted: accepted },
    "another request's record": { notice_export_window_accepted: accepted, notice_export_window_request_id: "r2" },
  })) {
    it(`export window, stamp with ${name}: sent again`, async () => {
      repo.put(stamped(over));
      await sweepAt(at + 60);
      expect(ports.notices.map((n) => n.template)).toEqual([TEMPLATE_EXPORT_WINDOW]);
      expect(noticeRecorded(repo.get(provisioning().estate_id), "export_window")).toBe(true);
    });
  }
  it("export window, stamp with its accepted record: not sent again", async () => {
    repo.put(stamped({ notice_export_window_accepted: accepted, notice_export_window_request_id: "r1" }));
    await sweepAt(at + 60);
    expect(ports.notices).toHaveLength(0);
  });
  it("stop notice, stamp without its accepted record: asked again", () => {
    const e = fixtureRecord("r-individual-stopped-failed-renewal");
    const bare = { ...e, notice_stop_accepted: null };
    expect(decide(e, { type: "none" }, at).effects.some((x) => x.kind === "requestNotice")).toBe(false);
    expect(decide(bare, { type: "none" }, at).effects.some((x) => x.kind === "requestNotice")).toBe(true);
  });
  it("an accepted record for another template is not stored as sent (export window)", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });
    ports.wrongTemplate = TEMPLATE_SANDBOX_EXPIRED;
    await sweepAt(at);
    expect(repo.get(provisioning().estate_id).notice_export_window_sent_at).toBeNull();
    expect(ports.alerts).toContain("notice_not_sent");
  });
  it("stop notice: another template or request id is not stored; the expiry mail is for `expired` only", async () => {
    const run = async (rec: EstateRecord, set: () => void) => {
      set();
      const r = await apply(decide(rec, { type: "none" }, at), { ...ports.effects(rec), leaseHeld: () => true }, at);
      return r.record.notice_stop_sent_at;
    };
    const expired = { ...fixtureRecord("r-sandbox-running"), state: "stopped" as const, stop_reason: "expired" as const, stopped_at: at };
    const renewal = { ...fixtureRecord("r-individual-stopped-failed-renewal"), notice_stop_sent_at: null, notice_stop_accepted: null };
    expect(await run(expired, () => { ports.wrongTemplate = TEMPLATE_EXPORT_WINDOW; })).toBeNull();
    expect(await run(expired, () => { ports.wrongTemplate = null; ports.wrongRequestId = true; })).toBeNull();
    expect(await run(renewal, () => { ports.wrongRequestId = false; ports.wrongTemplate = TEMPLATE_SANDBOX_EXPIRED; })).toBeNull();
    ports.wrongTemplate = null;
    ports.stopNotices = [];
    expect(await run(renewal, () => {})).toBe(at);
    expect(ports.stopNotices).toEqual([{ template: null }]);
  });
  it("gateway answer for `expired` comes from the lifetime module, in every stopped-like state", () => {
    for (const state of ["stopped", "destroy-eligible", "awaiting-protected-act", "export-only", "resuming"] as const) {
      expect(gatewayAnswer({ ...fixtureRecord("r-sandbox-running"), state, stop_reason: "expired" })).toBe("expired, upgrade to resume");
    }
  });
});

describe("the clock is verified before anything is done", () => {
  const READY = 1_800_000_000;
  const due = () => repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });
  const late = READY + 30 * DAY_S;

  it("a new process with a wrong wall clock and no agreeing reference stops nothing", async () => {
    due();
    for (const trusted of [null, READY + DAY_S]) {
      ports.trusted = trusted;
      await sweepAt(late);
    }
    expect(ports.stops).toHaveLength(0);
    expect(ports.alerts.filter((a) => a === "clock_unverified")).toHaveLength(2);
    ports.trusted = "wall";
    await sweepAt(late + 60);
    expect(ports.stops).toHaveLength(1);
  });
  it("a reference that fails is no reference", async () => {
    due();
    ports.trustedTime = async () => { throw new Error("unreachable"); };
    await sweepAt(late);
    expect(ports.alerts).toContain("clock_unverified");
    expect(ports.stops).toHaveLength(0);
  });
  it("reference tolerance: exactly at it agrees, one second beyond does not", async () => {
    due();
    ports.trusted = late - 6;
    await sweepAt(late);
    expect(ports.stops).toHaveLength(0);
    ports.trusted = late - 5;
    await sweepAt(late);
    expect(ports.stops).toHaveLength(1);
  });
  it("skew tolerance: exactly at it is accepted, one second beyond is refused", async () => {
    await sweepAt(READY);
    clocks.wall += 65; clocks.boot += 60;
    await sweeper.sweep();
    expect(ports.alerts).not.toContain("clock_skew");
    clocks.wall += 66; clocks.boot += 60;
    await sweeper.sweep();
    expect(ports.alerts).toContain("clock_skew");
  });
  it("the high-water mark outlives a restart: an earlier clock is refused even with an agreeing reference", async () => {
    await sweepAt(late);
    sweeper = newSweeper();
    due();
    await sweepAt(late - 1);
    expect(ports.alerts).toContain("clock_backward");
    expect(ports.stops).toHaveLength(0);
  });
  it("a restart does not re-baseline on a jumped clock", async () => {
    await sweepAt(READY);
    sweeper = newSweeper();
    ports.trusted = READY + 60;
    due();
    clocks.wall = late;
    await sweeper.sweep();
    expect(ports.alerts).toContain("clock_unverified");
    expect(ports.stops).toHaveLength(0);
  });
});

describe("guards and fail-closed edges", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const due = () => repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });

  it("row 3 is refused unless provisioning", () => {
    due();
    expect(() => markProvisionFailed(db, id(), READY)).toThrow(ExpiryRefused);
    expect(repo.get(id()).state).toBe("running");
  });
  it("no lease: the retried ready assertion is not sent", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), ready_asserted: null });
    ports.leaseLive = false;
    await sweepAt(READY + 60);
    expect(ports.asserted).toHaveLength(0);
  });
  for (const answer of [undefined, null, "", "upgraded"]) {
    it(`a paid read answering ${JSON.stringify(answer)} stops nothing and alerts`, async () => {
      due();
      ports.paid = answer;
      await sweepAt(READY + 30 * DAY_S);
      expect(ports.stops).toHaveLength(0);
      expect(repo.get(id()).state).toBe("running");
      expect(ports.alerts).toContain("paid_state_unknown");
    });
  }
  it("a hung port fails that estate and the next sweep still runs", async () => {
    due();
    sweeper = newSweeper(10);
    ports.stopGate = new Promise<void>(() => {});
    await sweepAt(READY + 30 * DAY_S);
    expect(ports.alerts).toContain("expiry_stop_failed");
    expect(repo.get(id()).state).toBe("running");
    ports.stopGate = null;
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.alerts).not.toContain("sweep_overlap");
    expect(repo.get(id()).state).toBe("stopped");
  });
  it("a hung trusted-time read does not block later sweeps", async () => {
    due();
    sweeper = newSweeper(10);
    ports.trustedTime = () => new Promise<number>(() => {});
    await sweepAt(READY + 30 * DAY_S);
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.alerts).toEqual(["clock_unverified", "clock_unverified"]);
  });
  it("main.ts refuses start-up on unset sweeper values only when the sweeper is on", async () => {
    const key = (c: string) => Buffer.alloc(32, c).toString("base64");
    const env = { WORKER_SEALING_KEY: key("a"), WORKER_BACKUP_KEY: key("b"), WORKER_STORE_PATH: join(tmp.dir, "m.db"),
      WORKER_HEALTH_HOST: "127.0.0.1", WORKER_HEALTH_PORT: "0" };
    await expect(start({ ...env, WORKER_EXPIRY_SWEEPER: "on" }, () => {}, "22.23.5")).rejects.toMatchObject({ code: "open_value_unset" });
    await (await start(env, () => {}, "22.23.5")).close();
  });
});

describe("the reconciler and the sweeper never act on one estate at the same time", () => {
  const due = 1_802_592_000;
  const unpaid = (rec: EstateRecord) => async () => ({ type: "record" as const, verified: true, sequence: 11, issued_at: due,
    status: "unpaid", expires_at: null, organisation_id: rec.organisation_id });
  const reconciler = (over: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
    enabled: true, db, nowS: () => due, lease: ports, alert: () => {}, ports: (e) => ports.effects(e), ...over,
  });
  const dueRecord = () => {
    const rec = { ...fixtureRecord("r-sandbox-running"), ...asserted };
    repo.put(rec);
    clocks.set(due);
    return rec;
  };
  const tick = () => new Promise((r) => setTimeout(r, 10));


  it("an unpaid record being applied at expiry: one stop mail, and the gateway agrees with the record", async () => {
    const rec = { ...fixtureRecord("r-sandbox-running"), ...asserted };
    repo.put(rec);
    clocks.set(due);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inStop = new Promise<void>((r) => { entered = r; });
    const reconciling = reconcileOnce({
      enabled: true, db, nowS: () => due, lease: ports, alert: () => {},
      recordFor: async () => ({ type: "record", verified: true, sequence: 11, issued_at: due, status: "unpaid",
        expires_at: null, organisation_id: rec.organisation_id }),
      ports: (e) => {
        const effects = ports.effects(e);
        return { ...effects, stopMachine: async () => { entered(); await gate; await effects.stopMachine(); } };
      },
    });
    await inStop;
    const sweeping = sweeper.sweep();
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([reconciling, sweeping]);
    const got = repo.get(rec.estate_id);
    expect(got.state).toBe("stopped");
    expect(ports.stopNotices).toHaveLength(1);
    expect(ports.gatewayReasons.at(-1)).toBe(got.stop_reason);
  });

  it("an unpaid record arriving while the sweep's stop is out: the reconciler waits", async () => {
    const rec = dueRecord();
    let release!: () => void;
    ports.stopGate = new Promise<void>((r) => { release = r; });
    const sweeping = sweeper.sweep();
    await tick();
    const reconciling = reconcileOnce(reconciler({ recordFor: unpaid(rec) }));
    await tick();
    release();
    await Promise.all([sweeping, reconciling]);
    const got = repo.get(rec.estate_id);
    expect([got.state, got.stop_reason]).toEqual(["stopped", "expired"]);
    expect(ports.stopNotices).toHaveLength(1);
    expect(ports.gatewayReasons.at(-1)).toBe("expired");
  });

  it("a record that changes while the record port is out runs no effect", async () => {
    const rec = dueRecord();
    const sweep = await reconcileOnce(reconciler({
      recordFor: async () => { repo.put({ ...rec, display_name: "changed elsewhere" }); return unpaid(rec)(); },
    }));
    expect(sweep.estates).toEqual([{ estate_id: rec.estate_id, outcome: "changed" }]);
    expect(ports.stops).toHaveLength(0);
    expect(ports.gateway).toEqual(["open"]); // only the stored record's answer
    expect(ports.stopNotices).toHaveLength(0);
  });

  it("a hung reconciler port does not hold the lock for ever", async () => {
    const rec = dueRecord();
    const serial = new Serial();
    ports.stopGate = new Promise<void>(() => {});
    const hung = reconcileOnce(reconciler({ recordFor: unpaid(rec), serial, portTimeoutMs: 10 }));
    await tick();
    const hungRecord = reconcileOnce(reconciler({ recordFor: () => new Promise(() => {}), serial, portTimeoutMs: 10 }));
    await Promise.all([hung, hungRecord]);
    ports.stopGate = null;
    sweeper = new ExpirySweeper({ db, ports, serial, wall: { nowEpochS: () => clocks.wall }, boot: { nowS: () => clocks.boot },
      config: { intervalS: 60, skewToleranceS: 5 } });
    await sweeper.sweep();
    expect(repo.get(rec.estate_id).state).toBe("stopped");
  });

  for (const loop of ["sweeper", "reconciler"] as const) {
    it(`a timed-out gateway call that lands late is put right by the next ${loop} sweep`, async () => {
      const rec = dueRecord();
      let land!: () => void;
      const late = new Promise<void>((r) => { land = r; });
      let landed: Promise<void> | undefined; // only the transition's own call is held back
      await reconcileOnce(reconciler({
        recordFor: unpaid(rec), portTimeoutMs: 10,
        ports: (e) => {
          const effects = ports.effects(e);
          return { ...effects, setGatewayAnswer: (a: Parameters<typeof effects.setGatewayAnswer>[0]) =>
            landed ? effects.setGatewayAnswer(a) : (landed = late.then(() => effects.setGatewayAnswer(a))) };
        },
      }));
      await sweeper.sweep();
      expect(repo.get(rec.estate_id).stop_reason).toBe("expired");
      land();
      await landed;
      expect(ports.gatewayReasons.at(-1)).toBe("failed_renewal"); // the late call did land
      if (loop === "sweeper") await sweepAt(due + 60);
      else await reconcileOnce(reconciler());
      expect([ports.gateway.at(-1), ports.gatewayReasons.at(-1)]).toEqual(["stopped", "expired"]);
    });
  }

  it("the export job is not held to the short port limit", async () => {
    repo.put({ ...fixtureRecord("r-individual-stopped-failed-renewal"), state: "export-only", window_record_sequence: 10 });
    const alerts: string[] = [];
    let finished = false;
    await reconcileOnce(reconciler({
      portTimeoutMs: 10,
      ports: (e) => ({ ...ports.effects(e), alert: (m: string) => { alerts.push(m); },
        runExportJob: async () => { await new Promise((r) => setTimeout(r, 40)); finished = true; } }),
    }));
    expect([finished, alerts]).toEqual([true, []]);
  });

  it("a failed turn does not block the next one", async () => {
    const serial = new Serial();
    await expect(serial.run(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(serial.run(async () => 1)).resolves.toBe(1);
  });
});

describe("the ready assertion", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const owed = () => repo.put({ ...fixtureRecord("r-sandbox-running"), ready_asserted: null });

  it("lease lost while billingd answers: not written (row 22)", async () => {
    owed();
    ports.assertHook = () => { ports.leaseLive = false; };
    await sweepAt(READY + 60);
    expect(ports.asserted).toHaveLength(1);
    expect(repo.get(id()).ready_asserted).toBeNull();
    expect(ports.alerts).toContain("ready_assertion_failed");
  });
  it("a change made while billingd answers is kept, and the assertion is still written", async () => {
    owed();
    ports.assertHook = () => repo.put({ ...repo.get(id()), display_name: "renamed" });
    await sweepAt(READY + 60);
    expect(repo.get(id())).toMatchObject({ display_name: "renamed", ready_asserted: { assertion_id: `a-${id()}` } });
    expect(ports.alerts).toEqual([]);
  });
  it("an estate made ready before the field existed is not asserted again", async () => {
    repo.put(fixtureRecord("r-sandbox-running"));
    expect("ready_asserted" in repo.get(id())).toBe(false);
    await sweepAt(READY + 60);
    expect(ports.asserted).toHaveLength(0);
  });
  it("a lasting failure alerts once, and again only after it has succeeded in between", async () => {
    owed();
    ports.assertFails = true;
    for (let i = 1; i <= 3; i++) await sweepAt(READY + 60 * i);
    expect(ports.alerts.filter((a) => a === "ready_assertion_failed")).toHaveLength(1);
    ports.assertFails = false;
    await sweepAt(READY + 240);
    owed();
    ports.assertFails = true;
    await sweepAt(READY + 300);
    expect(ports.alerts.filter((a) => a === "ready_assertion_failed")).toHaveLength(2);
  });
});

describe("settling a stop intent when the record has already moved on", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const stoppedByAnother = (): EstateRecord => ({
    ...repo.get(id()), state: "stopped", stop_reason: "failed_renewal", stopped_at: READY + 30 * DAY_S, stop_intent: null,
  });

  it("not running any more: the intent is cleared and nothing is started", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted, state: "stopped", stop_reason: "failed_renewal",
      stopped_at: READY, stop_intent: { reason: "expired", at: READY } });
    await sweepAt(READY + 60);
    expect(repo.get(id()).stop_intent).toBeNull();
    expect(ports.starts).toHaveLength(0);
    expect(ports.stops).toHaveLength(0);
  });
  it("stopped by another writer while the machine was starting: machine and gateway follow the record", async () => {
    await ready(provisioning(), READY);
    clocks.set(READY);
    await sweeper.sweep();
    ports.answerLost = true;
    await sweepAt(READY + 30 * DAY_S);
    ports.answerLost = false;
    ports.paid = "paid_upgrade";
    ports.startHook = () => repo.put(stoppedByAnother());
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(ports.starts).toHaveLength(1);
    expect(ports.machine).toBe("stopped");
    expect([ports.gateway.at(-1), ports.gatewayReasons.at(-1)]).toEqual(["stopped", "failed_renewal"]);
    expect(repo.get(id()).state).toBe("stopped");
  });
});

describe("audit rows and alerts do not grow with every sweep", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const rows = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = 'sweep_high_water'").get()?.n;
  const mark = () => db.prepare("SELECT v FROM meta WHERE k = 'sweep_high_water'").get()?.v;

  it("the high-water mark is audited on a process's first good sweep only, and stored on every one", async () => {
    for (let i = 0; i < 3; i++) await sweepAt(READY + 60 * i);
    expect([rows(), mark()]).toEqual([1, String(READY + 120)]);
    sweeper = newSweeper();
    await sweepAt(READY + 180);
    expect(rows()).toBe(2);
  });
  it("a refused stop notice alerts once per stop, not once per sweep, across both loops", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });
    ports.stopNoticeRefused = true;
    const alerts: string[] = [];
    let asked = 0;
    await sweepAt(READY + 30 * DAY_S);
    const deps: ReconcileDeps = {
      enabled: true, db, nowS: () => READY + 30 * DAY_S + 60, lease: ports, alert: () => {},
      ports: (e) => {
        const effects = ports.effects(e);
        return { ...effects, alert: (m: string) => { alerts.push(m); }, requestNotice: async (...a) => { asked++; return effects.requestNotice(...a); } };
      },
    };
    await reconcileOnce(deps);
    await reconcileOnce(deps);
    expect(asked).toBe(2);
    expect(ports.alerts.filter((a) => a === "lifetime")).toHaveLength(1);
    expect(alerts).toEqual([]);
    // Recorded, then a new stop whose notice is refused: that one is alerted again.
    ports.stopNoticeRefused = false;
    await reconcileOnce(deps);
    expect(noticeRecorded(repo.get(id()), "stop")).toBe(true);
    ports.stopNoticeRefused = true;
    repo.put({ ...repo.get(id()), stopped_at: READY + 40 * DAY_S, notice_stop_sent_at: null });
    await reconcileOnce(deps);
    await reconcileOnce(deps);
    expect(alerts).toHaveLength(1);
    // Another stop while that one is still unrecorded is its own outage.
    repo.put({ ...repo.get(id()), stopped_at: READY + 50 * DAY_S });
    await reconcileOnce(deps);
    expect(alerts).toHaveLength(2);
  });
});

describe("a hung billing or mail port fails that call only", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const due = () => repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });

  it("paid-state read: taken as unavailable, so row 7 stops", async () => {
    due();
    sweeper = newSweeper(10);
    ports.paidState = () => new Promise(() => {});
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id()).state).toBe("stopped");
  });
  it("export-window notice: not recorded, and the next sweep sends it", async () => {
    due();
    sweeper = newSweeper(10);
    const send = ports.notice.bind(ports);
    ports.notice = () => new Promise(() => {});
    await sweepAt(READY + 22 * DAY_S);
    expect(ports.alerts).toContain("notice_not_sent");
    ports.notice = send;
    await sweepAt(READY + 22 * DAY_S + 60);
    expect(noticeRecorded(repo.get(id()), "export_window")).toBe(true);
  });
});

describe("the gateway answer is re-sent from the stored record (level-triggered)", () => {
  const READY = 1_800_000_000;
  const id = () => provisioning().estate_id;
  const sandbox = (over: Partial<EstateRecord> = {}) => repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted, ...over });
  const stopped = (state: EstateRecord["state"]) => sandbox({ state, stop_reason: "failed_renewal", stopped_at: READY });
  const sent = () => ports.gateway.map((answer, i) => [answer, ports.gatewayReasons[i]]);
  const deps = (over: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
    enabled: true, db, nowS: () => READY + 60, lease: ports, alert: (m) => { ports.alert(m); }, ports: (e) => ports.effects(e), ...over,
  });

  for (const loop of ["sweeper", "reconciler"] as const) {
    const run = async () => { if (loop === "sweeper") await sweepAt(READY + 60); else await reconcileOnce(deps()); };
    for (const state of ["stopped", "destroy-eligible", "awaiting-protected-act", "resuming"] as const) {
      it(`${loop}: '${state}' is sent stopped with the stored reason`, async () => {
        stopped(state);
        await run();
        expect(sent()).toEqual([["stopped", "failed_renewal"]]);
      });
    }
    it(`${loop}: running is sent open`, async () => {
      sandbox();
      await run();
      expect(sent()).toEqual([["open", null]]);
    });
    it(`${loop}: an estate that is not serving or stopped is sent nothing`, async () => {
      sandbox({ state: "provisioning", ready_at: null, expires_at: null });
      await run();
      expect(sent()).toEqual([]);
    });
    it(`${loop}: nothing is sent without the lease`, async () => {
      stopped("stopped");
      ports.leaseLive = false;
      await run();
      expect(sent()).toEqual([]);
    });
  }

  it("is re-sent even when the sweeper refuses the clock", async () => {
    stopped("stopped");
    ports.trusted = null;
    await sweepAt(READY + 60);
    expect(ports.alerts).toContain("clock_unverified");
    expect(sent()).toEqual([["stopped", "failed_renewal"]]);
  });
  it("follows what is stored after the transition, not what was loaded before it", async () => {
    sandbox();
    await reconcileOnce(deps({ recordFor: async (e) => ({ type: "record", verified: true, sequence: 11, issued_at: READY + 60,
      status: "unpaid", expires_at: null, organisation_id: e.organisation_id }) }));
    expect(sent()).toEqual([["stopped", "failed_renewal"], ["stopped", "failed_renewal"]]);
  });
  it("a failure alerts once per estate across both loops, goes on to the others, and alerts again after a success", async () => {
    stopped("stopped");
    repo.put({ ...fixtureRecord("r-individual-running"), ...asserted });
    const alerts: string[] = [];
    const answered: string[] = [];
    let failing = true;
    const flaky = deps({ ports: (e) => ({ ...ports.effects(e), alert: (m: string) => { alerts.push(m); },
      setGatewayAnswer: async () => { if (failing && e.estate_id === id()) throw new Error("gateway down"); answered.push(e.estate_id); } }) });
    await reconcileOnce(flaky);
    await reconcileOnce(flaky);
    expect(alerts).toHaveLength(1);
    expect(answered).toHaveLength(2); // the other estate, on both sweeps
    failing = false;
    await reconcileOnce(flaky);
    failing = true;
    await reconcileOnce(flaky);
    expect(alerts).toHaveLength(2);
  });
  it("a hung re-send is bounded", async () => {
    stopped("stopped");
    sweeper = newSweeper(10);
    const effects = ports.effects.bind(ports);
    ports.effects = (e) => ({ ...effects(e), setGatewayAnswer: () => new Promise<void>(() => {}) });
    await sweepAt(READY + 60);
    await reconcileOnce(deps({ portTimeoutMs: 10 }));
    expect(ports.alerts).toEqual(["lifetime"]); // once, whichever loop saw it
  });
});

describe("alert de-duplication keys are cleared", () => {
  const at = 1_800_000_000;
  const stoppedExpired = (): EstateRecord => ({ ...fixtureRecord("r-sandbox-running"), state: "stopped", stop_reason: "expired", stopped_at: at });

  it("a notice recorded for a stop re-arms its alert", async () => {
    const e = stoppedExpired();
    const alerts: string[] = [];
    const alerted = new Set<string>();
    const ask = () => apply(decide(e, { type: "none" }, at), { ...ports.effects(e), leaseHeld: () => true,
      alert: (m: string) => { alerts.push(m); } }, at, alerted);
    for (const refused of [true, true, false, true]) { ports.stopNoticeRefused = refused; await ask(); }
    expect(alerts).toHaveLength(2);
  });
  it("an estate running again drops its stop keys", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), ...asserted });
    alertedFor(db).add(`${provisioning().estate_id}:stop:5`).add("est-other:stop:5");
    await sweepAt(at + 60);
    expect([...alertedFor(db)]).toEqual(["est-other:stop:5"]);
  });
});

describe("the restart functions set the gateway themselves, not only the end-of-sweep re-send", () => {
  const portsFor = () => ({ ...ports.effects(fixtureRecord("r-sandbox-running")), leaseHeld: () => true });

  it("restartRunning starts the machine and then opens the gateway", async () => {
    await restartRunning(portsFor());
    expect([ports.starts.length, ports.gateway]).toEqual([1, ["open"]]);
  });
  it("reassertStop stops the machine and answers stopped with the reason", async () => {
    await reassertStop("dispute", portsFor());
    expect([ports.stops.length, ports.gateway, ports.gatewayReasons]).toEqual([1, ["stopped"], ["dispute"]]);
  });
});
