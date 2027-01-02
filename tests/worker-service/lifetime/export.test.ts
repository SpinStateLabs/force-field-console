// ADR-0170 T3 row 12 (export-only start), T5 limits, T15; plus prototype-name statuses and sweeper replay.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "../../../worker-service/src/db";
import { openStore } from "../../../worker-service/src/store";
import {
  STATES, apply, decide, loadEstate, putEstate, reconcileOnce, type EstateRecord, type EstateState, type Input, type StopReason,
} from "../../../worker-service/src/lifetime/index.ts";
import { tempDir } from "../helpers";
import { NOW, base, fakePorts, rec , recordedStopNotice } from "./helpers";

const REQ: Input = { type: "export_request" };
const CTX = { exportWindowLimit: 2 };
const stopped = (over: Partial<EstateRecord> = {}): EstateRecord => base({
  state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW - 1000, destroy_after: NOW - 1000 + 7_776_000,
  notice_stop_sent_at: NOW - 1000, ...recordedStopNotice(), notice_t14_sent_at: 7, notice_t1_sent_at: 8, dispute_open: false,
  record: { sequence: 10, issued_at: 1_800_000_000, status: "past_due", expires_at: null }, ...over,
});

describe("row 12: export-only start, through the table", () => {
  for (const state of STATES) it(`${state} x export_request`, () => {
    const e = state === "stopped" ? stopped() : base({ state, stop_reason: state === "running" ? null : "failed_renewal",
      record: { sequence: 10, issued_at: 1, status: "past_due", expires_at: null } });
    const d = decide(e, REQ, NOW, CTX);
    expect(d.row).toBe(state === "stopped" ? "12" : state === "export-only" ? "12b" : null); // an open window just moves on (no window sequence: ended, not started)
    if (state !== "stopped" && state !== "export-only") { expect(d.next).toBe(e); expect(d.effects).toEqual([]); }
  });

  it("accepts: state export-only, window sequence pinned, window counted, hold clock and stamps untouched", () => {
    const e = stopped();
    const d = decide(e, REQ, NOW, CTX);
    expect(d.next).toMatchObject({ state: "export-only", stop_reason: "failed_renewal", window_record_sequence: 10, export_windows_used: 1,
      stopped_at: e.stopped_at, destroy_after: e.destroy_after, notice_t14_sent_at: 7, notice_t1_sent_at: 8, notice_stop_sent_at: e.notice_stop_sent_at });
    expect(d.effects).toEqual([]); // write only: no machine call until this state is committed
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
    it("limit set but invalid: zero, negative, fractional, NaN", () => {
      for (const l of [0, -1, 1.5, NaN]) refused(stopped(), { exportWindowLimit: l });
    });
    it("limit unset = the T5 floor of one window per hold: first accepted, second refused", () => {
      expect(decide(stopped(), REQ, NOW).row).toBe("12");
      expect(decide(stopped({ export_windows_used: 0 }), REQ, NOW, {}).row).toBe("12");
      refused(stopped({ export_windows_used: 1 }), {});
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

  describe("execution (rows 12a, 12b)", () => {
    const open = (over: Partial<EstateRecord> = {}) => ({ ...decide(stopped(), REQ, NOW, CTX).next, ...over });
    it("12a: starts export-only and runs the job; no re-mint, no gateway, no notice, no stop; marks done", async () => {
      const e = open(); const d = decide(e, { type: "none" }, NOW, CTX); expect(d.row).toBe("12a");
      expect(d.next.export_started_at).toBe(NOW);
      const p = fakePorts();
      const r = await apply(d, p, NOW + 5);
      expect(p.calls).toEqual(["leaseHeld", "startMachine:export-only", "leaseHeld", "exportJob"]);
      expect(r.record).toMatchObject({ state: "export-only", export_started_at: NOW, export_done_at: NOW + 5 });
    });
    it("a failing job alerts and is still marked done", async () => {
      const p = fakePorts({ exportFails: true });
      const r = await apply(decide(open(), { type: "none" }, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld", "startMachine:export-only", "leaseHeld", "exportJob", "alert"]);
      expect(r.record.export_done_at).toBe(NOW);
    });
    it("lease lost between start and job (ADR-0165 D5d): job skipped, alert, marked done so 12b ends the window", async () => {
      const p = fakePorts(); let n = 0; p.leaseHeld = () => { p.calls.push("leaseHeld"); return ++n < 2; };
      const r = await apply(decide(open(), { type: "none" }, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld", "startMachine:export-only", "leaseHeld", "alert"]);
      expect(r.record.export_done_at).toBe(NOW);
      expect(decide(r.record, { type: "none" }, NOW + 1, CTX).row).toBe("12b");
    });
    it("a window with a dispute open is ended, never started (mayStart dispute arm)", () => {
      expect(decide(open({ dispute_open: true }), { type: "none" }, NOW, CTX).row).toBe("12b");
      expect(decide(open({ window_record_sequence: null }), { type: "none" }, NOW, CTX).row).toBe("12b");
    });
    it("12b: job done (or started with no done marker) ends the window: stopMachine only, clock and stamps untouched", async () => {
      for (const over of [{ export_started_at: NOW, export_done_at: NOW + 1 }, { export_started_at: NOW }]) {
        const e = open(over); const d = decide(e, { type: "none" }, NOW + 9, CTX); expect(d.row).toBe("12b");
        const p = fakePorts(); const r = await apply(d, p, NOW + 9);
        expect(p.calls).toEqual(["leaseHeld", "stopMachine"]);
        expect(r.record).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: e.stopped_at, destroy_after: e.destroy_after,
          notice_t14_sent_at: 7, notice_t1_sent_at: 8, window_record_sequence: null, export_started_at: null, export_done_at: null });
      }
    });
    it("12b with an unset stamp requests no notice", () => {
      const d = decide(open({ export_started_at: NOW, notice_stop_sent_at: null }), { type: "none" }, NOW, CTX);
      expect(d.effects).toEqual([{ kind: "stopMachine" }]);
    });
    it("12b: a machine that will not stop persists nothing and alerts every sweep", async () => {
      const e = open({ export_started_at: NOW, export_done_at: NOW });
      const p = fakePorts({ stopFails: true });
      const r = await apply(decide(e, { type: "none" }, NOW, CTX), p, NOW);
      expect(r.applied).toBe(false); expect(r.record.state).toBe("export-only"); expect(p.calls).toContain("alert");
    });
    it("a window with an unknown profile or an unfresh restored store is ended, never started", () => {
      expect(decide(open({ profile: "defence-shield" }), { type: "none" }, NOW, CTX).row).toBe("12b");
      expect(decide(open(), { type: "none" }, NOW, { ...CTX, storeRestored: true }).row).toBe("12b");
    });
    it("lease not held: no port call", async () => {
      const p = fakePorts({ lease: false });
      await apply(decide(open(), { type: "none" }, NOW, CTX), p, NOW);
      expect(p.calls).toEqual(["leaseHeld"]);
    });
  });

  describe("rows 8a and 10 now fire during a window", () => {
    const window = () => decide(stopped(), REQ, NOW, CTX).next; // state export-only, window_record_sequence 10
    it("row 8a: a removing record above the pinned sequence ends the window; the record in force at the open never does", () => {
      expect(decide(window(), rec("unpaid", { sequence: 10 }), NOW).row).not.toBe("8a"); // stale
      expect(decide(window(), { type: "none" }, NOW).row).not.toBe("8a"); // replay of the stopping record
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

  const ops = (p: { calls: string[] }) => p.calls.filter((c) => c !== "leaseHeld");

  it("export request via the sweeper, three sweeps: accept (write only), job, end; limit unset = floor of one", async () => {
    const e = stopped(); putEstate(db, e, new Date(NOW * 1000));
    const p0 = fakePorts();
    expect((await reconcileOnce(deps(p0, REQ, { exportWindowLimit: 0 }))).estates[0]!.outcome).toBe("no_change"); // invalid limit
    expect(ops(p0)).toEqual(["gateway:stopped:failed_renewal"]) /* only the stored answer, re-sent */;
    const lim = {}; // unset: the T5 floor of 1
    const a = fakePorts();
    expect((await reconcileOnce(deps(a, REQ, lim))).estates[0]!.outcome).toBe("row_12");
    expect(ops(a)).toEqual(["gateway:stopped:failed_renewal"]); // persisted, no machine call yet
    expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "export-only", window_record_sequence: 10, export_windows_used: 1 });
    const b = fakePorts();
    expect((await reconcileOnce(deps(b, { type: "none" }, lim))).estates[0]!.outcome).toBe("row_12a");
    expect(ops(b)).toEqual(["startMachine:export-only", "exportJob", "gateway:stopped:failed_renewal"]);
    expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "export-only", export_started_at: NOW, export_done_at: NOW });
    const c = fakePorts();
    expect((await reconcileOnce(deps(c, { type: "none" }, lim))).estates[0]!.outcome).toBe("row_12b");
    expect(ops(c)).toEqual(["stopMachine", "gateway:stopped:failed_renewal"]);
    expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "stopped", export_windows_used: 1, export_started_at: null, window_record_sequence: null,
      stopped_at: e.stopped_at, destroy_after: e.destroy_after });
    const d = fakePorts();
    await reconcileOnce(deps(d, REQ, lim)); // limit reached
    expect(ops(d)).toEqual(["gateway:stopped:failed_renewal"]);
    expect([a, b, c, d].some((x) => x.calls.some((y) => /remint|gateway:open|notice/.test(y)))).toBe(false);
  });

  it("lease lost before the start marker: nothing written, no machine call", async () => {
    putEstate(db, decide(stopped(), REQ, NOW, CTX).next, new Date(NOW * 1000));
    const before = JSON.stringify(loadEstate(db, stopped().estate_id));
    let n = 0; const p = fakePorts();
    // sweep-start check passes; the check before the marker write fails
    const s = await reconcileOnce(deps(p, { type: "none" }, { lease: { guardAct: () => { if (++n > 1) throw new Error("lease_expired"); } } }));
    expect(s.estates[0]!.outcome).toBe("lease"); expect(ops(p)).toEqual([]);
    expect(JSON.stringify(loadEstate(db, stopped().estate_id))).toBe(before);
  });

  it("persist-before-start: if the start marker cannot be written, no machine call is made", async () => {
    putEstate(db, decide(stopped(), REQ, NOW, CTX).next, new Date(NOW * 1000));
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON audit_log WHEN NEW.kind = 'lifetime_transition' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const p = fakePorts();
    expect((await reconcileOnce(deps(p, { type: "none" }))).estates[0]!.outcome).toBe("write_failed");
    expect(ops(p)).toEqual(["gateway:stopped:failed_renewal"]);
    db.exec("DROP TRIGGER boom");
  });

  it("crash after the start marker (job started, no done marker): the next sweep converges to stopped with a machine stop", async () => {
    const e = stopped(); putEstate(db, e, new Date(NOW * 1000));
    await reconcileOnce(deps(fakePorts(), REQ, { exportWindowLimit: 1 }));
    // the job step: marker commits, then the done write crashes
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON audit_log WHEN NEW.kind = 'lifetime_transition' AND NEW.body LIKE '%window_job_done%' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const crashed = fakePorts();
    const body = (await reconcileOnce(deps(crashed, { type: "none" }))).estates[0]!.outcome;
    db.exec("DROP TRIGGER boom");
    const mid = loadEstate(db, e.estate_id)!;
    expect(body).toBe("write_failed");
    expect(crashed.calls.filter((c) => c !== "leaseHeld")).toEqual(["startMachine:export-only", "exportJob", "gateway:stopped:failed_renewal"]); // machine was started
    expect(mid).toMatchObject({ state: "export-only", export_started_at: NOW }); expect(mid.export_done_at ?? null).toBeNull(); // started, not done
    // simulate restart: only the stop may run, the gateway stays closed
    const after = fakePorts();
    for (let i = 0; i < 3; i++) await reconcileOnce(deps(after, { type: "none" }));
    expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "stopped", export_started_at: null, window_record_sequence: null });
    expect(ops(after).filter((c) => c === "stopMachine").length).toBeGreaterThanOrEqual(1);
    expect(after.calls.join()).not.toMatch(/remint|gateway:open|notice|startMachine:normal/);
  });

  it("a crash found after the machine started but before the done write is ended by 12b even with no new record", async () => {
    const e = stopped({ state: "export-only", window_record_sequence: 10, export_windows_used: 1, export_started_at: NOW - 50 });
    putEstate(db, e, new Date(NOW * 1000));
    const p = fakePorts();
    expect((await reconcileOnce(deps(p, { type: "none" }))).estates[0]!.outcome).toBe("row_12b");
    expect(ops(p)).toEqual(["stopMachine", "gateway:stopped:failed_renewal"]);
    expect(loadEstate(db, e.estate_id)!.state).toBe("stopped");
  });

  it("an unstartable window (job never started) found at sweep start is stopped, not started, when the profile is unknown", async () => {
    const e = stopped({ state: "export-only", window_record_sequence: 10, profile: "defence-shield" });
    putEstate(db, e, new Date(NOW * 1000));
    const p = fakePorts(); await reconcileOnce(deps(p, { type: "none" }));
    expect(ops(p)).toEqual(["stopMachine", "gateway:stopped:failed_renewal"]);
  });

  it("re-stop is retried: a failing stopMachine persists nothing, alerts, and the next sweep ends the window", async () => {
    const e = stopped({ state: "export-only", window_record_sequence: 10, export_started_at: NOW - 5, export_done_at: NOW - 4 });
    putEstate(db, e, new Date(NOW * 1000));
    const alerts: string[] = [];
    const bad = fakePorts({ stopFails: true });
    for (let i = 0; i < 2; i++) {
      expect((await reconcileOnce(deps(bad, { type: "none" }, { alert: (m: string) => alerts.push(m) }))).estates[0]!.outcome).toBe("not_applied");
      expect(loadEstate(db, e.estate_id)!.state).toBe("export-only");
    }
    expect(bad.calls.filter((c) => c === "alert").length).toBe(2);
    const good = fakePorts();
    expect((await reconcileOnce(deps(good, { type: "none" }))).estates[0]!.outcome).toBe("row_12b");
    expect(loadEstate(db, e.estate_id)!.state).toBe("stopped");
  });

  it("rows 8a and 10 end a live window at once with a stop and no job", async () => {
    for (const [st, row] of [["hold", "row_10"], ["unpaid", "row_8a"]] as const) {
      const e = stopped({ state: "export-only", window_record_sequence: 10, export_started_at: NOW - 5 });
      db.exec("DELETE FROM estate_lifetime"); putEstate(db, e, new Date(NOW * 1000));
      const p = fakePorts();
      expect((await reconcileOnce(deps(p, rec(st, { sequence: 11, organisation_id: e.organisation_id })))).estates[0]!.outcome).toBe(row);
      expect(ops(p)).toContain("stopMachine"); expect(p.calls.join()).not.toMatch(/exportJob|startMachine|remint|gateway:open/);
      expect(loadEstate(db, e.estate_id)).toMatchObject({ state: "stopped", export_started_at: null, window_record_sequence: null });
    }
  });
});
