// C-W4-27: Sandbox expiry clock, notices and the day-30 stop (ADR-0170 T4, T7, T15, rows 2, 2b, 3, 7; FFE C4).
// Fakes only: the estate table (C-W4-18), stop path (C-W4-53), notice signer (C-W2-30) and billingd are ports here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendAudit, verifyAudit } from "../../worker-service/src/audit";
import type { DatabaseSync } from "../../worker-service/src/db";
import {
  DAY_S, ExpiryRefused, ExpirySweeper, TEMPLATE_EXPORT_WINDOW, TEMPLATE_SANDBOX_EXPIRED, gatewayAnswer,
  loadSweeperConfig, markProvisionFailed, markReady,
  type AuditEntry, type EstateRecord, type EstateRepo, type NoticeAccepted, type Ports, type StopReason,
} from "../../worker-service/src/expiry";
import { openStore } from "../../worker-service/src/store";
import { tempDir } from "./helpers";

const ROOT = resolve(__dirname, "../..");
const FIXTURE = resolve(ROOT, "vendor/C4-estate-records.json");
const PIN = resolve(ROOT, "vendor/C4-estate-records.json.sha256");

class Repo implements EstateRepo {
  recs = new Map<string, EstateRecord>();
  audit: AuditEntry[] = [];
  constructor(private readonly db: DatabaseSync) {}
  put(r: EstateRecord): void { this.recs.set(r.estate_id, structuredClone(r)); }
  get(id: string): EstateRecord { return structuredClone(this.recs.get(id)!); }
  list(): EstateRecord[] { return [...this.recs.values()].map((r) => structuredClone(r)); }
  commit(next: EstateRecord, a: AuditEntry, nowS: number): void {
    this.db.exec("BEGIN");
    appendAudit(this.db, a.kind, a.body, new Date(nowS * 1000));
    this.db.exec("COMMIT");
    this.recs.set(next.estate_id, structuredClone(next));
    this.audit.push(a);
  }
}

class FakePorts implements Ports {
  stops: Array<{ estate: string; reason: StopReason }> = [];
  notices: Array<{ template: string; request: string }> = [];
  alerts: string[] = [];
  asserted: string[] = [];
  stopFails = false;
  noticeRefusal: string | null = null;
  assertFails = false;
  paid: "paid_upgrade" | "not_upgraded" | "unavailable" = "not_upgraded";
  leaseLive = true;
  stopGate: Promise<void> | null = null;
  wrongRequestId = false;
  private n = 0;
  async stop(e: EstateRecord, reason: StopReason): Promise<void> {
    if (this.stopGate) await this.stopGate;
    if (this.stopFails) throw new Error("fly stop failed");
    this.stops.push({ estate: e.estate_id, reason });
  }
  async notice(e: EstateRecord, template: string, request: string): Promise<NoticeAccepted> {
    if (this.noticeRefusal) throw new Error(this.noticeRefusal);
    this.notices.push({ template, request });
    return { notice_id: `n-${this.notices.length}`, request_id: this.wrongRequestId ? "req-other" : request, template_id: template, recipients: 1, accepted_at: "2027-01-01T00:00:00Z" };
  }
  async assertReady(e: EstateRecord) {
    if (this.assertFails) throw new Error("billingd unreachable");
    this.asserted.push(e.estate_id);
    return { assertion_id: `a-${e.estate_id}`, accepted_at: "2027-01-01T00:00:00Z" };
  }
  async paidState(): Promise<"paid_upgrade" | "not_upgraded"> {
    if (this.paid === "unavailable") throw new Error("billing unreadable");
    return this.paid;
  }
  guardAct(): void { if (!this.leaseLive) throw new Error("lease_expired"); }
  alert(code: string): void { this.alerts.push(code); }
  newRequestId(): string { return `req-${++this.n}`; }
}

class Clocks {
  wall = 0;
  boot = 1000;
  set(t: number): void { this.boot += t - this.wall; this.wall = t; }
}

const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
const fixtureRecord = (id: string): EstateRecord => {
  const r = structuredClone(fixture.records.find((x: { id: string }) => x.id === id));
  delete r.id;
  return r as EstateRecord;
};
const provisioning = (profile: EstateRecord["profile"] = "sandbox"): EstateRecord => ({
  ...fixtureRecord("r-sandbox-running"), profile, state: "provisioning", ready_at: null, expires_at: null,
});

let tmp: { dir: string; cleanup: () => void };
let db: DatabaseSync;
let repo: Repo;
let ports: FakePorts;
let clocks: Clocks;
let sweeper: ExpirySweeper;

const newSweeper = () => new ExpirySweeper({
  repo, ports, wall: { nowEpochS: () => clocks.wall }, boot: { nowS: () => clocks.boot },
  config: { intervalS: 60, skewToleranceS: 5 },
});
const sweepAt = async (t: number) => { clocks.set(t); await sweeper.sweep(); };

beforeEach(() => {
  tmp = tempDir();
  db = openStore(join(tmp.dir, "w.db"));
  repo = new Repo(db);
  ports = new FakePorts();
  clocks = new Clocks();
  sweeper = newSweeper();
});
afterEach(() => { db.close(); tmp.cleanup(); });

describe("C4 fixture vendoring", () => {
  it("the vendored fixture matches its sha256 pin", () => {
    const pinned = readFileSync(PIN, "utf8").trim().split(/\s+/)[0];
    expect(createHash("sha256").update(readFileSync(FIXTURE)).digest("hex")).toBe(pinned);
  });
});

describe("C4 cases c1 and c2 (row 7)", () => {
  for (const c of fixture.cases.filter((x: { case: string }) => x.case.startsWith("c1") || x.case.startsWith("c2"))) {
    it(c.case, async () => {
      const rec = { ...fixtureRecord(c.record), ready_asserted: { assertion_id: "a", accepted_at: "x" } };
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
    const got = await markReady(repo, ports, r, 1_800_000_000, false);
    expect(got.state).toBe("running");
    expect(got.ready_at).toBe(1_800_000_000);
    expect(got.expires_at).toBe(1_800_000_000 + 30 * DAY_S);
    expect(ports.asserted).toEqual([r.estate_id]);
    expect(repo.audit.map((a) => a.kind)).toEqual(["estate_ready", "ready_asserted"]);
  });
  it("an Individual gets ready_at but no expiry clock", async () => {
    const got = await markReady(repo, ports, provisioning("individual"), 1_800_000_000, false);
    expect(got.expires_at).toBeNull();
  });
  it("a second ready never moves the clock", async () => {
    const got = await markReady(repo, ports, provisioning(), 1_800_000_000, false);
    await expect(markReady(repo, ports, { ...got, state: "provisioning" }, 1_900_000_000, false))
      .rejects.toMatchObject({ code: "clock_already_set" });
  });
  it("row 2b: a removing record in force refuses; no clock, no assertion, nothing written", async () => {
    await expect(markReady(repo, ports, provisioning(), 1_800_000_000, true)).rejects.toMatchObject({ code: "removing_record_in_force" });
    expect(ports.asserted).toHaveLength(0);
    expect(repo.audit).toHaveLength(0);
  });
  it("markReady without a live lease writes no clock start", async () => {
    ports.leaseLive = false;
    await expect(markReady(repo, ports, provisioning(), 1_800_000_000, false)).rejects.toThrow("lease_expired");
    expect(repo.list().filter((r) => r.ready_at !== null)).toHaveLength(0);
    expect(ports.asserted).toHaveLength(0);
  });
  it("row 3: a provisioning failure never starts the clock and the sweeper never stops it", async () => {
    const got = markProvisionFailed(repo, provisioning(), 1_800_000_000);
    expect([got.state, got.ready_at, got.expires_at]).toEqual(["provision-failed", null, null]);
    await sweepAt(1_800_000_000 + 400 * DAY_S);
    expect(ports.stops).toHaveLength(0);
    expect(ports.notices).toHaveLength(0);
    expect(repo.audit.map((a) => a.kind)).toEqual(["estate_provision_failed"]);
  });
  it("a failed ready assertion alerts and is retried by the next sweep, once", async () => {
    ports.assertFails = true;
    const got = await markReady(repo, ports, provisioning(), 1_800_000_000, false);
    expect(got.ready_asserted).toBeUndefined();
    expect(ports.alerts).toContain("ready_assertion_failed");
    ports.assertFails = false;
    await sweepAt(1_800_000_060);
    await sweepAt(1_800_000_120);
    expect(ports.asserted).toHaveLength(1);
  });
  it("times in milliseconds are refused", async () => {
    await expect(markReady(repo, ports, provisioning(), 1_800_000_000_000, false)).rejects.toBeInstanceOf(ExpiryRefused);
  });
});

describe("T4/T7 boundaries: one second before and at", () => {
  const READY = 1_800_000_000;
  const start = async () => { await markReady(repo, ports, provisioning(), READY, false); clocks.set(READY); await sweeper.sweep(); };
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
    expect(ports.stops).toEqual([{ estate: id(), reason: "expired" }]);
    expect(ports.notices.filter((n) => n.template === TEMPLATE_SANDBOX_EXPIRED)).toHaveLength(1);
    const got = repo.get(id());
    expect(got.stopped_at).toBe(READY + 30 * DAY_S);
    expect(got.destroy_after).toBe(READY + 120 * DAY_S);
    expect(got.notice_stop_sent_at).toBe(READY + 30 * DAY_S);
  });
});

describe("guards, each negated", () => {
  const READY = 1_800_000_000;
  const running = async () => { await markReady(repo, ports, provisioning(), READY, false); clocks.set(READY); await sweeper.sweep(); };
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
  it("a stop notice that fails is resent by a later sweep, and the estate stays stopped", async () => {
    await running();
    ports.noticeRefusal = "503";
    await sweepAt(READY + 30 * DAY_S);
    expect(repo.get(id()).state).toBe("stopped");
    expect(repo.get(id()).notice_stop_sent_at).toBeNull();
    ports.noticeRefusal = null;
    await sweepAt(READY + 30 * DAY_S + 60);
    expect(repo.get(id()).notice_stop_sent_at).toBe(READY + 30 * DAY_S + 60);
  });
  it("the stop write clears t14, t1 and the stop stamp (T4, T7)", async () => {
    await running();
    repo.put({ ...repo.get(id()), notice_t14_sent_at: 1, notice_t1_sent_at: 2, notice_stop_sent_at: 3 });
    ports.noticeRefusal = "503"; // keep the stop stamp cleared after the write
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
    repo.put({ ...fixtureRecord("r-sandbox-running"), expires_at: 1_800_000_000 + 10 * DAY_S, ready_asserted: { assertion_id: "a", accepted_at: "x" } });
    await sweepAt(1_800_000_000 + 10 * DAY_S);
    expect(ports.stops).toHaveLength(0);
    expect(ports.alerts).toContain("timer_mismatch");
  });
  it("one estate's failure does not stop the sweep of the others", async () => {
    repo.put({ ...fixtureRecord("r-sandbox-running"), estate_id: "est-bad", ready_at: 1.5 }); // not an integer
    repo.put({ ...fixtureRecord("r-sandbox-running"), ready_asserted: { assertion_id: "a", accepted_at: "x" } });
    await sweepAt(1_802_592_000);
    expect(ports.alerts).toContain("sweep_estate_failed");
    expect(ports.stops.map((s) => s.estate)).toEqual(["est-test0001"]);
  });
  it("Individual, stopped and other states are never expired", async () => {
    for (const id of ["r-individual-running", "r-individual-stopped-failed-renewal", "r-dispute-lost", "r-enterprise-held"]) {
      repo.put({ ...fixtureRecord(id), ready_asserted: { assertion_id: "a", accepted_at: "x" } });
    }
    await sweepAt(1_900_000_000);
    expect(ports.stops).toHaveLength(0);
    expect(ports.notices).toHaveLength(0);
  });
});

describe("T15: exhaustive (state, event) table for the rows this item owns", () => {
  const states = ["provisioning", "provision-failed", "running", "stopped", "export-only", "resuming", "destroy-eligible",
    "awaiting-protected-act", "destroying", "destroyed"] as const;
  for (const state of states) {
    it(`timer at expiry on a Sandbox in '${state}' stops only when running`, async () => {
      repo.put({ ...fixtureRecord("r-sandbox-running"), state, stop_reason: state === "stopped" ? "failed_renewal" : null,
        notice_stop_sent_at: state === "stopped" ? 1 : null, ready_asserted: { assertion_id: "a", accepted_at: "x" } });
      await sweepAt(1_802_592_000);
      expect(ports.stops).toHaveLength(state === "running" ? 1 : 0);
    });
    it(`ready in '${state}' is refused unless provisioning`, async () => {
      const r = { ...provisioning(), state };
      if (state === "provisioning") await expect(markReady(repo, ports, r, 1_800_000_000, false)).resolves.toBeTruthy();
      else await expect(markReady(repo, ports, r, 1_800_000_000, false)).rejects.toMatchObject({ code: "not_provisioning" });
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
    await markReady(repo, ports, repo.get(rec.estate_id), READY, false);
    expect(gatewayAnswer(repo.get(rec.estate_id))).toBeNull();
    for (let day = 1; day <= 31; day++) await sweepAt(READY + day * DAY_S - 1);
    for (let t = READY + 30 * DAY_S - 1; t <= READY + 30 * DAY_S + 1; t++) await sweepAt(t);
    const got = repo.get(rec.estate_id);
    expect(got.state).toBe("stopped");
    expect(gatewayAnswer(got)).toBe("expired, upgrade to resume");
    expect(ports.notices.map((n) => n.template)).toEqual([TEMPLATE_EXPORT_WINDOW, TEMPLATE_SANDBOX_EXPIRED]);
    expect(ports.stops).toHaveLength(1);
    expect(repo.audit.map((a) => a.kind)).toEqual(["estate_ready", "ready_asserted", "notice_sent", "estate_expired", "notice_sent"]);
    expect(verifyAudit(db).seq).toBe(5);
  });
});
