// Fail-closed on the stop paths: nothing is ever deleted or destroyed. Structural (no port, no table row, no decision
// reaches a destroy state) and the cases of the fail-closed matrix that no other test covered: an unset clock in the
// sweeper, an unreadable or unknown-state row in either loop, and a broken audit chain at start. Every value is a
// [fixture].
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "../../worker-service/src/audit";
import { DatabaseSync } from "../../worker-service/src/db";
import { ExpirySweeper, type Ports as ExpiryPorts } from "../../worker-service/src/expiry";
import {
  ROWS, STATES, decide, loadEstate, putEstate, reconcileOnce, type EstateRecord, type Input,
} from "../../worker-service/src/lifetime/index.ts";
import { start } from "../../worker-service/src/main";
import { openStore } from "../../worker-service/src/store";
import { tempDir } from "./helpers";
import { NOW, base, fakePorts, fromFixture, rec } from "./lifetime/helpers";

const SRC = new URL("../../worker-service/src/", import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, SRC), "utf8");
const DESTROY_LIKE = /destroy|delete|remove|purge|wipe|erase|drop/i;
const DESTROY_STATES = ["destroying", "destroyed"];

/** Member names of one exported interface in a source file. */
function members(rel: string, name: string): string[] {
  const src = read(rel);
  const at = src.indexOf(`export interface ${name}`);
  expect(at, `${name} in ${rel}`).toBeGreaterThan(-1);
  let depth = 0;
  let i = src.indexOf("{", at);
  const startBody = i;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}" && --depth === 0) break;
  }
  return [...src.slice(startBody + 1, i).matchAll(/^\s{2}([A-Za-z_]\w*)\??\s*[(:]/gm)].map((m) => m[1]!);
}

describe("no destroy port, row or decision exists", () => {
  it.each([
    ["provision/ports.ts", "FlyPort"], ["lifetime/apply.ts", "Ports"], ["expiry.ts", "Ports"],
  ])("%s %s has no destroy-like member", (file, name) => {
    const m = members(file, name);
    expect(m.length).toBeGreaterThan(3); // the control: the parser reads the interface
    expect(m.filter((x) => DESTROY_LIKE.test(x))).toEqual([]);
  });

  it("no table row acts to destroy, and no source names a destroy call", () => {
    expect(ROWS.filter((r) => DESTROY_LIKE.test(r.action))).toEqual([]);
    for (const f of ["lifetime/apply.ts", "lifetime/fly-ports.ts", "lifetime/reconcile.ts", "expiry.ts",
      "provision/machine.ts", "provision/quiesce.ts", "provision/seam.ts"]) {
      expect(read(f).match(/\.\s*(destroy\w*|delete[A-Z]\w*|remove[A-Z]\w*)\s*\(/g) ?? [], f).toEqual([]); // Set.delete is not a port
    }
  });

  it("decide() never moves any state into destroying, destroyed, destroy-eligible or awaiting-protected-act", () => {
    const inputs: Input[] = [
      { type: "none" }, { type: "timer" }, { type: "export_request" }, { type: "provisioned" },
      ...["active", "comp", "unpaid", "past_due", "canceled", "hold", "trialing", "weird", "constructor"].flatMap((status) =>
        [true, false].map((verified) => rec(status, { verified }) as Input)),
      rec("unpaid", { organisation_id: "org-other" }), rec("unpaid", { sequence: 1 }),
    ];
    const entered: string[] = [];
    for (const state of STATES) {
      for (const profile of ["sandbox", "individual", "defence-shield"]) {
        for (const input of inputs) {
          for (const now of [NOW, NOW + 400 * 86_400]) {
            const e = base({ state, profile, ready_at: NOW - 40 * 86_400, expires_at: profile === "sandbox" ? NOW - 10 * 86_400 : null,
              stopped_at: state === "running" || state === "provisioning" ? null : NOW - 200 * 86_400,
              destroy_after: state === "running" || state === "provisioning" ? null : NOW - 100 * 86_400 } as Partial<EstateRecord>);
            const d = decide(e, input, now, { exportWindowLimit: 1 });
            const to = d.next.state;
            if (to !== state && [...DESTROY_STATES, "destroy-eligible", "awaiting-protected-act"].includes(to)) {
              entered.push(`${state} --${JSON.stringify(input)}--> ${to}`);
            }
            expect(d.effects.map((x) => x.kind).filter((k) => DESTROY_LIKE.test(k))).toEqual([]);
          }
        }
      }
    }
    expect(entered).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

let tmp: ReturnType<typeof tempDir>;
let db: DatabaseSync;
beforeEach(() => { tmp = tempDir(); db = openStore(join(tmp.dir, "w.db")); });
afterEach(() => { try { db.close(); } catch { /* closed */ } tmp.cleanup(); });

/** Every effect port records its name; any destroy-like name it is asked for is recorded too. */
function recordingExpiryPorts(trusted: () => number | null) {
  const calls: string[] = [];
  const alerts: string[] = [];
  const effects = () => new Proxy({ ...fakePorts() } as Record<string, unknown>, {
    get(t, k) {
      const name = String(k);
      return async (...a: unknown[]) => { calls.push(name); return typeof t[name] === "function" ? (t[name] as any)(...a) : undefined; };
    },
  });
  const ports: ExpiryPorts = {
    effects: effects as any,
    notice: async () => { calls.push("notice"); throw new Error("not in this test"); },
    assertReady: async () => { calls.push("assertReady"); throw new Error("not in this test"); },
    paidState: async () => { calls.push("paidState"); return "not_upgraded"; },
    trustedTime: async () => trusted(),
    guardAct: () => {},
    alert: (code) => { alerts.push(code); },
    newRequestId: () => "req-1",
  };
  return { ports, calls, alerts };
}

const due = (): EstateRecord => ({
  ...fromFixture("r-sandbox-running"), ready_asserted: { assertion_id: "a", accepted_at: "x" },
} as EstateRecord);

describe("the day-30 sweeper", () => {
  const WALL = due().expires_at! + 86_400;

  it.each([
    ["NaN", () => NaN], ["undefined", () => undefined as unknown as number], ["a throw", () => { throw new Error("no clock"); }],
  ])("an unset wall clock (%s): no stop, no notice, nothing written", async (_n, nowEpochS) => {
    const e = due();
    putEstate(db, e, new Date(0));
    const audit = db.prepare("SELECT count(*) AS n FROM audit_log").get()!.n;
    const p = recordingExpiryPorts(() => WALL);
    const s = new ExpirySweeper({ db, ports: p.ports, wall: { nowEpochS }, boot: { nowS: () => 1000 },
      config: { intervalS: 60, skewToleranceS: 5 } });
    await s.sweep();
    await s.sweep();
    expect(p.calls.filter((c) => c !== "setGatewayAnswer")).toEqual([]);
    expect(p.alerts).toContain("clock_refused");
    expect(loadEstate(db, e.estate_id)).toEqual(e);
    expect(db.prepare("SELECT count(*) AS n FROM audit_log").get()!.n).toBe(audit);
  });

  it.each([
    ["corrupt JSON", "{not json"], ["an unknown state", null], ["no profile", "noprofile"],
  ])("a row with %s is not acted on; the other estate still is", async (_n, body) => {
    const bad = { ...due(), estate_id: "est-bad" };
    putEstate(db, bad, new Date(0));
    putEstate(db, due(), new Date(0));
    const text = body === null ? JSON.stringify({ ...bad, state: "vanishing" })
      : body === "noprofile" ? JSON.stringify({ ...bad, profile: undefined }) : body;
    db.prepare("UPDATE estate_lifetime SET body = ? WHERE estate_id = 'est-bad'").run(text);
    let wall = WALL;
    const p = recordingExpiryPorts(() => wall);
    const s = new ExpirySweeper({ db, ports: p.ports, wall: { nowEpochS: () => wall }, boot: { nowS: () => 1000 + wall - WALL },
      config: { intervalS: 60, skewToleranceS: 5 } });
    await s.sweep();
    wall += 60;
    await s.sweep();
    expect(p.alerts).toContain("sweep_estate_failed");
    expect(String(db.prepare("SELECT body FROM estate_lifetime WHERE estate_id = 'est-bad'").get()!.body)).toBe(text);
    expect(p.calls.filter((c) => c === "stopMachine")).toHaveLength(1); // the readable one only
    expect(loadEstate(db, due().estate_id)!.state).toBe("stopped");
  });
});

describe("the lifetime reconciler (export-only and stop rows)", () => {
  it.each([
    ["corrupt JSON", "{not json"], ["an unknown state", "state"], ["a broken record", "{\"estate_id\":\"x\"}"],
  ])("a row with %s: outcome unreadable, no port call, the row untouched", async (_n, kind) => {
    const e = base({ state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW - 10, destroy_after: NOW - 5 });
    putEstate(db, e, new Date(NOW * 1000));
    const text = kind === "state" ? JSON.stringify({ ...e, state: "vanishing" }) : kind;
    db.prepare("UPDATE estate_lifetime SET body = ?").run(text);
    const ports = fakePorts();
    const s = await reconcileOnce({
      enabled: true, db, nowS: () => NOW, alert: () => {}, lease: { guardAct: () => {} }, ports: () => ports,
      recordFor: async () => ({ type: "export_request" }),
    });
    expect(s.estates.map((x) => x.outcome)).toEqual(["unreadable"]);
    expect(ports.calls).toEqual([]);
    expect(String(db.prepare("SELECT body FROM estate_lifetime").get()!.body)).toBe(text);
  });
});

describe("a broken audit chain", () => {
  it("start() refuses before writing anything and before any loop could run", async () => {
    appendAudit(db, "start", {});
    appendAudit(db, "noop", { n: 1 });
    putEstate(db, due(), new Date(0));
    db.close();
    const path = join(tmp.dir, "w.db");
    const raw = new DatabaseSync(path);
    raw.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET body = '{\"n\":2}' WHERE seq = 2");
    raw.close();
    const before = readFileSync(path);
    const key = (c: string) => Buffer.alloc(32, c).toString("base64");
    await expect(start({ WORKER_SEALING_KEY: key("a"), WORKER_BACKUP_KEY: key("b"), WORKER_STORE_PATH: path,
      WORKER_HEALTH_HOST: "127.0.0.1", WORKER_HEALTH_PORT: "0" }, () => {}, process.versions.node)).rejects.toThrow(/audit/);
    // start() keeps the store's lock until the process exits (it refuses), so a copy of the file is read: no start row,
    // no estate change.
    const copy = join(tmp.dir, "copy.db");
    writeFileSync(copy, readFileSync(path));
    db = openStore(copy);
    expect(db.prepare("SELECT kind FROM audit_log ORDER BY seq").all().map((r) => r.kind)).toEqual(["start", "noop", "lifetime_put"]); // as written before: no start row added
    expect(loadEstate(db, due().estate_id)).toEqual(due());
    expect(before.length).toBeGreaterThan(0);
  });
});
