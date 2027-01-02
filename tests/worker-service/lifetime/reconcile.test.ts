import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "../../../worker-service/src/db";
import { openStore } from "../../../worker-service/src/store";
import { verifyAudit } from "../../../worker-service/src/audit";
import {
  estateIds, lifetimeEnabled, loadEstate, putEstate, reconcileOnce, type EstateRecord, type Input, type ReconcileDeps,
} from "../../../worker-service/src/lifetime/index.ts";
import { tempDir } from "../helpers";
import { NOW, base, fakePorts, rec, type Fake } from "./helpers";

let t: ReturnType<typeof tempDir>;
let db: DatabaseSync;
beforeEach(() => { t = tempDir(); db = openStore(join(t.dir, "w.sqlite")); });
afterEach(() => { db.close(); t.cleanup(); });

const audit = (kind = "lifetime_transition") =>
  db.prepare("SELECT body FROM audit_log WHERE kind = ? ORDER BY seq").all(kind).map((r) => JSON.parse(String(r.body)));

function rig(over: Partial<ReconcileDeps> & { input?: Input; leaseHeld?: boolean } = {}) {
  const ports: Fake = fakePorts();
  const alerts: string[] = [];
  let held = over.leaseHeld ?? true;
  const deps: ReconcileDeps = {
    enabled: true, db, nowS: () => NOW, alert: (m) => alerts.push(m), ports: () => ports,
    lease: { guardAct: () => { if (!held) throw new Error("lease_expired"); } },
    recordFor: async () => over.input ?? { type: "none" },
    ...over,
  };
  return { deps, ports, alerts, setLease: (v: boolean) => { held = v; } };
}
const put = (e: EstateRecord = base()) => putEstate(db, e, new Date(NOW * 1000));
const stored = (id = base().estate_id) => loadEstate(db, id)!;

describe("lifetime persistence and reconcileOnce (C-W4-53 slice 2)", () => {
  it("migrates a version-1 store in place and refuses a newer one", () => {
    const p = join(t.dir, "old.sqlite");
    const o = openStore(p); o.exec("DROP TABLE estate_lifetime; UPDATE meta SET v='1' WHERE k='schema_version'"); o.close();
    const u = openStore(p);
    expect(u.prepare("SELECT v FROM meta WHERE k='schema_version'").get()?.v).toBe("4");
    expect(estateIds(u)).toEqual([]);
    u.exec("UPDATE meta SET v='5' WHERE k='schema_version'"); u.close();
    expect(() => openStore(p)).toThrow(/refusing/);
  });

  it("round-trips a record and refuses an unreadable one", () => {
    const e = base({ state: "stopped", stop_reason: "failed_renewal", stopped_at: 5, destroy_after: 5 + 7_776_000 });
    put(e);
    expect(loadEstate(db, e.estate_id)).toEqual(e);
    expect(loadEstate(db, "nope")).toBeNull();
    db.prepare("UPDATE estate_lifetime SET body = '{\"estate_id\":\"x\"}'").run();
    expect(() => loadEstate(db, e.estate_id)).toThrow(/not a valid/);
  });

  it("a failed-renewal record stops the estate end to end, through the store, with an audit row", async () => {
    put();
    const r = rig({ input: rec("unpaid") });
    const s = await reconcileOnce(r.deps);
    expect(s.estates[0]!.outcome).toBe("row_8");
    const e = stored();
    expect(e).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW, notice_stop_sent_at: NOW });
    expect(e.destroy_after).toBe(NOW + 7_776_000);
    expect(r.ports.calls).toEqual(expect.arrayContaining(["stopMachine", "addonsDormant", "gateway:stopped:failed_renewal", "notice"]));
    const [a] = audit();
    expect(a).toMatchObject({ estate_id: e.estate_id, prior_state: "running", event: "failed_renewal", row: "8",
      next_state: "stopped", stop_reason: "failed_renewal", alerts: [] });
    expect(a.effects).toEqual(["stopMachine", "addonsDormant", "gatewayAnswer", "requestNotice"]);
    verifyAudit(db);
  });

  it("an unverified or stale record changes nothing and writes no transition", async () => {
    put();
    const before = JSON.stringify(stored());
    for (const input of [rec("unpaid", { verified: false }), rec("unpaid", { sequence: 10 }), rec("unpaid", { issued_at: 1 }),
      rec("unpaid", { organisation_id: "someone-else" })]) {
      const r = rig({ input });
      await reconcileOnce(r.deps);
      expect(r.ports.calls.filter((c) => c !== "leaseHeld")).toEqual(["gateway:open:null"]) /* only the stored answer, re-sent */;
    }
    expect(JSON.stringify(stored())).toBe(before);
    expect(audit()).toEqual([]);
  });

  it("a record port that throws, or the default port, changes nothing", async () => {
    put();
    const r = rig({ recordFor: async () => { throw new Error("feed down"); } });
    await reconcileOnce(r.deps);
    const d = rig(); delete d.deps.recordFor;
    await reconcileOnce(d.deps);
    expect(stored().state).toBe("running");
    expect(audit()).toEqual([]);
    expect(r.alerts[0]).toMatch(/no change/);
  });

  it("lease lost: no effect, no write; lease lost during effects: no write", async () => {
    put();
    const r = rig({ input: rec("unpaid"), leaseHeld: false });
    expect((await reconcileOnce(r.deps)).skipped).toBe("lease");
    expect(r.ports.calls).toEqual([]);
    const mid = rig({ input: rec("unpaid") });
    mid.deps.ports = () => ({ ...mid.ports, stopMachine: async () => { mid.setLease(false); } });
    await reconcileOnce(mid.deps);
    expect(stored().state).toBe("running");
    expect(audit()).toEqual([]);
    expect(mid.alerts.join()).toMatch(/lease lost/);
  });

  it("a crash between decide and write leaves the prior state (one transaction)", async () => {
    put();
    const before = JSON.stringify(stored());
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON audit_log WHEN NEW.kind = 'lifetime_transition' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const r = rig({ input: rec("unpaid") });
    expect((await reconcileOnce(r.deps)).estates[0]!.outcome).toBe("write_failed");
    expect(JSON.stringify(stored())).toBe(before);
    db.exec("DROP TRIGGER boom");
    expect(audit()).toEqual([]);
    // the effects are idempotent: the next sweep retries and succeeds
    await reconcileOnce(rig({ input: rec("unpaid") }).deps);
    expect(stored().state).toBe("stopped");
  });

  it("replay is idempotent: a second sweep sends no second notice and writes no second transition", async () => {
    put();
    const r = rig({ input: rec("unpaid") });
    await reconcileOnce(r.deps);
    const seq = audit().length;
    const again = rig(); // default port: level-triggered re-apply of the stored record
    await reconcileOnce(again.deps);
    await reconcileOnce(rig({ input: rec("unpaid") }).deps); // same record again: stale sequence
    expect(r.ports.notices).toBe(1);
    expect(again.ports.notices).toBe(0);
    expect(again.ports.calls.filter((c) => c !== "leaseHeld")).toEqual(["gateway:stopped:failed_renewal"]);
    expect(audit().length).toBe(seq);
  });

  it("a failed notice stays unstamped and is retried once, never twice", async () => {
    put();
    const r = rig({ input: rec("unpaid") });
    r.deps.ports = () => ({ ...r.ports, requestNotice: async () => null });
    await reconcileOnce(r.deps);
    expect(stored()).toMatchObject({ state: "stopped", notice_stop_sent_at: null });
    const retry = rig();
    await reconcileOnce(retry.deps);
    await reconcileOnce(retry.deps);
    expect(retry.ports.notices).toBe(1);
    expect(stored().notice_stop_sent_at).toBe(NOW);
  });

  it("an effect that fails persists nothing", async () => {
    put();
    const r = rig({ input: rec("unpaid") });
    r.deps.ports = () => ({ ...r.ports, stopMachine: async () => { throw new Error("fly down"); } });
    expect((await reconcileOnce(r.deps)).estates[0]!.outcome).toBe("not_applied");
    expect(stored().state).toBe("running");
    expect(audit()).toEqual([]);
  });

  it("is off unless enabled is exactly true; the env switch is exact", async () => {
    put();
    const r = rig({ input: rec("unpaid"), enabled: false });
    expect((await reconcileOnce(r.deps)).skipped).toBe("disabled");
    expect(r.ports.calls).toEqual([]);
    expect(stored().state).toBe("running");
    expect([{}, { WORKER_LIFETIME_RECONCILER: "ON" }, { WORKER_LIFETIME_RECONCILER: "1" }].map(lifetimeEnabled)).toEqual([false, false, false]);
    expect(lifetimeEnabled({ WORKER_LIFETIME_RECONCILER: "on" })).toBe(true);
  });
});

describe("the reconciler's wall clock is checked before any effect (fail closed)", () => {
  const effects = (calls: string[]) => calls.filter((c) => !c.startsWith("gateway:open"));
  const BAD: [string, () => number][] = [
    ["unset (NaN)", () => NaN], ["unset (undefined)", () => undefined as unknown as number],
    ["milliseconds", () => NOW * 1000], ["negative", () => -5], ["fractional", () => NOW + 0.5],
    ["a clock that throws", () => { throw new Error("no clock"); }],
  ];
  it.each(BAD)("%s: no stop, no notice, no write; alerted", async (_n, nowS) => {
    put();
    const r = rig({ input: rec("unpaid"), nowS });
    const s = await reconcileOnce(r.deps);
    expect(s.estates.map((e) => e.outcome)).not.toContain("row_8");
    expect(effects(r.ports.calls)).toEqual([]);
    expect(stored().state).toBe("running");
    expect(audit()).toEqual([]);
    expect(r.alerts.join()).toMatch(/clock/);
  });

  it("going backwards below the stored high-water mark: no stop, no notice, no write", async () => {
    put();
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('sweep_high_water', ?)").run(String(NOW + 60));
    const r = rig({ input: rec("unpaid") });
    await reconcileOnce(r.deps);
    expect(effects(r.ports.calls)).toEqual([]);
    expect(stored().state).toBe("running");
    expect(r.alerts.join()).toMatch(/clock/);
  });

  it("a clock that goes backwards during the sweep stops acting from that estate on", async () => {
    put();
    put(base({ estate_id: "est-test0004", organisation_id: "org-test0003" }));
    const reads = [NOW, NOW, NOW - 100]; // sweep start, first estate, second estate
    const r = rig({ input: rec("unpaid"), nowS: () => reads.shift() ?? NOW - 100 });
    await reconcileOnce(r.deps);
    expect(r.ports.calls.filter((c) => c === "stopMachine")).toHaveLength(1);
    expect(r.alerts.join()).toMatch(/clock/);
  });

  it("the control: a good clock at the high-water mark stops as row 8", async () => {
    put();
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('sweep_high_water', ?)").run(String(NOW));
    const r = rig({ input: rec("unpaid") });
    expect((await reconcileOnce(r.deps)).estates[0]!.outcome).toBe("row_8");
  });
});

// Sweeper off (the default): nothing but the reconciler itself can record how far its clock had got.
describe("a clock behind an earlier reconciler sweep is refused with the sweeper off", () => {
  const BACK = NOW - 10 * 86_400;
  const effects = (calls: string[]) => calls.filter((c) => c === "stopMachine" || c === "addonsDormant" || c === "notice");
  const mark = (k: string) => db.prepare("SELECT v FROM meta WHERE k = ?").get(k)?.v;
  const behind = async () => {
    const r = rig({ input: rec("unpaid"), nowS: () => BACK });
    const s = await reconcileOnce(r.deps);
    expect(s.skipped).toBe("clock");
    expect(effects(r.ports.calls)).toEqual([]);
    expect(stored()).toMatchObject({ state: "running", stopped_at: null, destroy_after: null });
    expect(audit()).toEqual([]);
    expect(r.alerts.join()).toMatch(/clock refused/);
  };

  it("two sweeps, the second 10 days behind: no stop, no early dates, alerted; a good clock then stops on time", async () => {
    put();
    expect((await reconcileOnce(rig().deps)).skipped).toBeUndefined(); // nothing to do, but the clock was accepted
    await behind();
    await reconcileOnce(rig({ input: rec("unpaid") }).deps);
    expect(stored()).toMatchObject({ state: "stopped", stopped_at: NOW, destroy_after: NOW + 7_776_000 });
  });

  it("the same across a restart", async () => {
    put();
    await reconcileOnce(rig().deps);
    db.close();
    db = openStore(join(t.dir, "w.sqlite"));
    await behind();
  });

  it("a time first reached part-way through a sweep counts too", async () => {
    put();
    const reads = [BACK - 60, NOW]; // sweep start, then the estate
    await reconcileOnce(rig({ nowS: () => reads.shift() ?? NOW }).deps);
    await behind();
  });

  it("the reconciler's unverified time never moves the sweeper's own mark", async () => {
    put();
    await reconcileOnce(rig().deps);
    expect(mark("sweep_high_water")).toBeUndefined();
    expect(mark("reconcile_high_water")).toBe(String(NOW));
  });

  it("without the lease the mark is not written", async () => {
    put();
    await reconcileOnce(rig({ leaseHeld: false }).deps);
    expect(mark("reconcile_high_water")).toBeUndefined();
  });

  it("a mark that cannot be written or read refuses the sweep", async () => {
    put();
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const r = rig({ input: rec("unpaid") });
    expect((await reconcileOnce(r.deps)).skipped).toBe("clock");
    expect(effects(r.ports.calls)).toEqual([]);
    db.exec("DROP TRIGGER boom");
    db.prepare("INSERT INTO meta (k, v) VALUES ('reconcile_high_water', 'x')").run();
    expect((await reconcileOnce(rig({ input: rec("unpaid") }).deps)).skipped).toBe("clock");
    expect(stored().state).toBe("running");
  });
});
