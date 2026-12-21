// ADR-0170 T3 row 12 (export-only start), T5 limits, T15; plus prototype-name statuses and sweeper replay.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "../../../worker-service/src/db";
import { openStore } from "../../../worker-service/src/store";
import {
  STATES, apply, decide, loadEstate, putEstate, reconcileOnce, type EstateRecord, type EstateState, type Input, type StopReason,
} from "../../../worker-service/src/lifetime/index.ts";
import { tempDir } from "../helpers";
import { NOW, base, fakePorts, rec } from "./helpers";

const REQ: Input = { type: "export_request" };
const CTX = { exportWindowLimit: 2 };
const stopped = (over: Partial<EstateRecord> = {}): EstateRecord => base({
  state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW - 1000, destroy_after: NOW - 1000 + 7_776_000,
  notice_stop_sent_at: NOW - 1000, notice_t14_sent_at: 7, notice_t1_sent_at: 8, dispute_open: false,
  record: { sequence: 10, issued_at: 1_800_000_000, status: "past_due", expires_at: null }, ...over,
});

describe("row 12: export-only start, through the table", () => {
  for (const state of STATES) it(`${state} x export_request`, () => {
    const e = state === "stopped" ? stopped() : base({ state, stop_reason: state === "running" ? null : "failed_renewal",
      record: { sequence: 10, issued_at: 1, status: "past_due", expires_at: null } });
    const d = decide(e, REQ, NOW, CTX);
    expect(d.row).toBe(state === "stopped" ? "12" : null);
    if (state !== "stopped") { expect(d.next).toBe(e); expect(d.effects).toEqual([]); }
  });

  it("accepts: state export-only, window sequence pinned, window counted, hold clock and stamps untouched", () => {
    const e = stopped();
    const d = decide(e, REQ, NOW, CTX);
    expect(d.next).toMatchObject({ state: "export-only", stop_reason: "failed_renewal", window_record_sequence: 10, export_windows_used: 1,
      stopped_at: e.stopped_at, destroy_after: e.destroy_after, notice_t14_sent_at: 7, notice_t1_sent_at: 8, notice_stop_sent_at: e.notice_stop_sent_at });
    expect(d.effects).toEqual([{ kind: "startMachine", mode: "export-only" }, { kind: "runExportJob" }]);
  });

  for (const r of ["expired", "failed_renewal", "reversed_payment", "capture_failed", "dispute_lost"] as StopReason[]) {
    it(`accepted for stop reason ${r}`, () => expect(decide(stopped({ stop_reason: r }), REQ, NOW, CTX).row).toBe("12"));
  }

  describe("refusals (no change, no effects)", () => {
    const refused = (e: EstateRecord, ctx: object | undefined = CTX) => {
      const d = decide(e, REQ, NOW, ctx); expect(d.row).toBeNull(); expect(d.next).toBe(e); expect(d.effects).toEqual([]);
    };
    it("stop_reason dispute", () => refused(stopped({ stop_reason: "dispute", dispute_open: true })));
    it("stop_reason dispute even if the flag were unset (invariant broken)", () => refused(stopped({ stop_reason: "dispute", dispute_open: false })));
    it("dispute_open flag with a listed reason", () => refused(stopped({ dispute_open: true })));
    it("stop_reason null", () => refused(stopped({ stop_reason: null })));
    it("defence-shield / unknown / empty profile", () => { for (const p of ["defence-shield", "", "mystery"]) refused(stopped({ profile: p })); });
    it("restored store until a fresh pull", () => {
      refused(stopped(), { ...CTX, storeRestored: true });
      expect(decide(stopped(), REQ, NOW, { ...CTX, storeRestored: true, freshPullDone: true }).row).toBe("12");
    });
    it("limit unset (fail closed), zero, negative, fractional, NaN", () => {
      expect(decide(stopped(), REQ, NOW).row).toBeNull(); refused(stopped(), {});
      for (const l of [0, -1, 1.5, NaN]) refused(stopped(), { exportWindowLimit: l });
    });
    it("limit reached", () => { refused(stopped({ export_windows_used: 2 })); refused(stopped({ export_windows_used: 3 })); });
    it("garbage count refuses", () => { refused(stopped({ export_windows_used: -1 })); refused(stopped({ export_windows_used: 0.5 })); });
    it("no record in force to pin", () => refused(stopped({ record: null })));
  });

  it("limit counts windows per hold: second window ok under 2, third refused; a new stop resets the count", () => {
    const e1 = decide(stopped(), REQ, NOW, CTX).next;
    const back = { ...e1, state: "stopped" as EstateState, window_record_sequence: null };
    const e2 = decide(back, REQ, NOW, CTX);
    expect(e2.row).toBe("12"); expect(e2.next.export_windows_used).toBe(2);
    expect(decide({ ...e2.next, state: "stopped" }, REQ, NOW, CTX).row).toBeNull();
    const resumed = decide({ ...back, export_windows_used: 2, record: { ...back.record!, status: "active", expires_at: NOW + 99 } }, rec("active"), NOW);
    expect(resumed.next.export_windows_used).toBe(0);
  });

  describe("execution", () => {
    it("starts export-only, runs the job, stops again; no re-mint, no gateway call, lands in stopped with clock untouched", async () => {
      const e = stopped(); const p = fakePorts();
      const r = await apply(decide(e, REQ, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld", "startMachine:export-only", "exportJob", "stopMachine"]);
      expect(p.calls.join()).not.toMatch(/remint|gateway|waitHealthy|addons|notice/);
      expect(r.applied).toBe(true);
      expect(r.record).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: e.stopped_at, destroy_after: e.destroy_after,
        notice_t14_sent_at: 7, notice_t1_sent_at: 8, window_record_sequence: null, export_windows_used: 1 });
    });
    it("a failing job stops the machine again, alerts, still ends stopped, and the window still counts", async () => {
      const p = fakePorts({ exportFails: true });
      const r = await apply(decide(stopped(), REQ, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld", "startMachine:export-only", "exportJob", "alert", "stopMachine"]);
      expect(r.record).toMatchObject({ state: "stopped", export_windows_used: 1 });
    });
    it("a machine that will not stop alerts (the window still ends in the record)", async () => {
      const p = fakePorts({ stopFails: true });
      const r = await apply(decide(stopped(), REQ, NOW, CTX), p, NOW);
      expect(p.calls.filter((c) => c === "alert").length).toBe(1); expect(r.record.state).toBe("stopped");
    });
    it("lease not held: no port call", async () => {
      const p = fakePorts({ lease: false });
      await apply(decide(stopped(), REQ, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld"]);
    });
  });

  describe("rows 8a and 10 now fire during a window", () => {
    const window = () => decide(stopped(), REQ, NOW, CTX).next; // state export-only, window_record_sequence 10
    it("row 8a: a removing record above the pinned sequence ends the window; the record in force at the open never does", () => {
      expect(decide(window(), rec("unpaid", { sequence: 10 }), NOW).row).toBeNull(); // stale
      expect(decide(window(), { type: "none" }, NOW).row).toBeNull(); // replay of the stopping record
      const d = decide(window(), rec("unpaid", { sequence: 11 }), NOW);
      expect(d.row).toBe("8a"); expect(d.next).toMatchObject({ state: "stopped", stopped_at: NOW - 1000, window_record_sequence: null });
    });
    it("row 10: a dispute record during a window stops it, clears the clock and stamps", () => {
      const d = decide(window(), rec("hold", { sequence: 11 }), NOW);
      expect(d.row).toBe("10");
      expect(d.next).toMatchObject({ state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null, notice_t14_sent_at: null, window_record_sequence: null });
    });
  });

  it("the old bypass helper is not exported", async () => {
    const mod: Record<string, unknown> = await import("../../../worker-service/src/lifetime/index.ts");
    expect(mod.startExportOnly).toBeUndefined();
  });
});

describe("prototype-name statuses are other_status (alert, no change)", () => {
  for (const st of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) it(st, () => {
    const d = decide(base(), rec(st), NOW);
    expect(d.next.state).toBe("running"); expect(d.row).toBeNull();
    expect(d.alerts[0]).toMatch(/OPEN-2\/OPEN-6/);
  });
});

describe("sweeper replay and export through reconcileOnce", () => {
  let t: ReturnType<typeof tempDir>; let db: DatabaseSync;
  beforeEach(() => { t = tempDir(); db = openStore(join(t.dir, "w.sqlite")); });
  afterEach(() => { db.close(); t.cleanup(); });
  const deps = (ports: ReturnType<typeof fakePorts>, input: Input, extra: object = {}) => ({
    enabled: true, db, nowS: () => NOW, alert: () => {}, ports: () => ports, recordFor: async () => input,
    lease: { guardAct: () => {} }, ...extra,
  });

  it("a pull that returns the record already in force still retries a failed stop and a failed notice", async () => {
    const e = base(); putEstate(db, e, new Date(NOW * 1000));
    const same = rec("past_due", { sequence: 11 });
    const failing = fakePorts({ stopFails: true });
    expect((await reconcileOnce(deps(failing, same))).estates[0]!.outcome).toBe("not_applied");
    expect(loadEstate(db, e.estate_id)!.state).toBe("running"); expect(loadEstate(db, e.estate_id)!.record?.sequence).toBe(10); // nothing persisted
    const noNotice = fakePorts({ noticeOk: false }); // the port returns the same record again: still decided (not yet stored)
    expect((await reconcileOnce(deps(noNotice, same))).estates[0]!.outcome).toBe("row_8");
    expect(loadEstate(db, e.estate_id)!).toMatchObject({ state: "stopped", notice_stop_sent_at: null });
    expect(loadEstate(db, e.estate_id)!.record?.sequence).toBe(11); // now stored: the next pull is "unchanged" -> {type:"none"}
    const ok = fakePorts();
    await reconcileOnce(deps(ok, same));
    expect(ok.notices).toBe(1); expect(loadEstate(db, e.estate_id)!.notice_stop_sent_at).toBe(NOW);
    await reconcileOnce(deps(ok, same));
    expect(ok.notices).toBe(1); // one-shot once stamped
  });

  it("a same-sequence record with different content is not treated as unchanged", async () => {
    const e = base(); putEstate(db, e, new Date(NOW * 1000));
    const s = await reconcileOnce(deps(fakePorts(), rec("past_due", { sequence: 10 })));
    expect(s.estates[0]!.outcome).toBe("no_change"); expect(loadEstate(db, e.estate_id)!.state).toBe("running");
  });

  it("export request via the sweeper: needs the configured limit; window runs and ends stopped; gateway never opened", async () => {
    const e = stopped(); putEstate(db, e, new Date(NOW * 1000));
    const p0 = fakePorts();
    expect((await reconcileOnce(deps(p0, REQ))).estates[0]!.outcome).toBe("no_change"); // limit unset
    expect(p0.calls.filter((c) => c !== "leaseHeld")).toEqual([]);
    const p = fakePorts();
    expect((await reconcileOnce(deps(p, REQ, { exportWindowLimit: 1 }))).estates[0]!.outcome).toBe("row_12");
    expect(p.calls.filter((c) => c !== "leaseHeld")).toEqual(["startMachine:export-only", "exportJob", "stopMachine"]);
    expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "stopped", export_windows_used: 1 });
    const p2 = fakePorts();
    await reconcileOnce(deps(p2, REQ, { exportWindowLimit: 1 })); // limit reached
    expect(p2.calls.filter((c) => c !== "leaseHeld")).toEqual([]);
  });
});
