// The Fly-backed lifetime ports (C-W4-53), driven through reconcileOnce on an estate the fake provisioning machine
// built. No network: every value is a [fixture].
import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../../worker-service/src/audit.ts";
import { FLY_PORT_BOUNDS_MS, POLL_MS, flyLifetimePorts, type FlyPortsDeps } from "../../../worker-service/src/lifetime/fly-ports.ts";
import { MAX_DECLARED_BOUND_MS, PORT_TIMEOUT_MS } from "../../../worker-service/src/lifetime/bounded.ts";
import type { Ports } from "../../../worker-service/src/lifetime/apply.ts";
import { loadEstate, putEstate } from "../../../worker-service/src/lifetime/persist.ts";
import { reconcileOnce } from "../../../worker-service/src/lifetime/reconcile.ts";
import { Serial } from "../../../worker-service/src/serial.ts";
import type { Input } from "../../../worker-service/src/lifetime/types.ts";
import { loadProvisioning, saveProvisioning } from "../../../worker-service/src/provision/persist.ts";
import { MAX_POLLS, RENEW_PY, SELF_AGENTS, newAppName } from "../../../worker-service/src/provision/steps.ts";
import { NOW } from "../intake/helpers.ts";
import { EST, ORG2, OUTPUT_MARK, SECRET, TOKEN, world } from "../provision/helpers.ts";

const APP = newAppName(ORG2);
const WRITES = ["createApp", "createMachine", "createVolume", "allocateIp"];

async function rig(over: Partial<FlyPortsDeps> = {}) {
  const t = world();
  await t.send("provision");
  expect(loadEstate(t.r.db, EST)!.state).toBe("running");
  const { w } = t;
  w.fly.calls.length = 0;
  w.stopped.length = 0;
  const timeline: string[] = [];
  w.fly.before = (m) => { timeline.push(m); };
  w.onStopEffect = (n) => { timeline.push(n); };
  const fetch = async (url: string) => { timeline.push(`GET ${new URL(url).pathname}`); return w.fetch(url); };
  let exportJobs = 0;
  const seen: { services: unknown; state: unknown }[] = [];
  const base = w.deps(t.r.db);
  // This estate's gateway answers only: every sweep also re-sends each stored estate's answer (C-W4-27).
  const answers: string[] = [];
  let gatewayHold: (answer: string) => void | Promise<void> = () => {};
  const stopEffects: FlyPortsDeps["stopEffects"] = (estate) => {
    const s = base.stopEffects!(estate);
    return { ...s, setGatewayAnswer: async (a) => {
      if (estate.estate_id === EST) await gatewayHold(a.answer);
      if (estate.estate_id === EST) answers.push(a.answer);
      return s.setGatewayAnswer(a);
    } };
  };
  const deps: FlyPortsDeps = {
    db: t.r.db, lease: base.lease, fly: w.fly, fetch, config: base.config, secrets: base.secrets,
    nowMs: base.nowMs, sleep: base.sleep, alert: base.alert, stopEffects,
    runExportJob: async () => {
      exportJobs++;
      timeline.push("exportJob");
      seen.push({ services: structuredClone(machine().config.services), state: machine().state });
    },
    ...over,
  };
  const machine = () => w.fly.machines.get(APP)![0]!;
  let seq = 5;
  let input: Input = { type: "none" };
  let onRecord: () => void | Promise<void> = () => {};
  let serial = new Serial(); // per process: a crashed sweep's lock dies with it (restart)
  let portTimeoutMs: number | undefined;
  let boundsMs: Ports["boundsMs"] | "declared" = "declared"; // what the Fly ports declare, unless a test overrides it
  const sweep = async () => {
    const out = await reconcileOnce({
      enabled: true, db: t.r.db, lease: base.lease, nowS: () => Math.floor(w.ms / 1000), alert: base.alert,
      recordFor: async (e) => { if (e.estate_id === EST) await onRecord(); return input; }, serial, portTimeoutMs,
      ports: (e) => (boundsMs === "declared" ? flyLifetimePorts(deps)(e) : { ...flyLifetimePorts(deps)(e), boundsMs }),
    });
    return out.estates.find((e) => e.estate_id === EST)!.outcome;
  };
  const record = (status: string, o: Record<string, unknown> = {}) => {
    seq += 1;
    input = { type: "record", verified: true, sequence: seq, issued_at: NOW + seq, status,
      expires_at: NOW + 40 * 86_400, organisation_id: ORG2, ...o } as Input;
    return input;
  };
  const stop = async (status = "unpaid") => {
    record(status);
    expect(await sweep()).toMatch(/^row_/);
    timeline.length = 0;
    w.fly.calls.length = 0;
    w.stopped.length = 0;
    answers.length = 0;
  };
  const life = () => loadEstate(t.r.db, EST)!;
  const gateway = () => [...answers];
  const text = () => JSON.stringify([
    w.alerts,
    t.r.db.prepare("SELECT body FROM audit_log").all(),
    t.r.db.prepare("SELECT call, detail FROM provision_calls").all(),
    t.r.db.prepare("SELECT body FROM estate_lifetime").all(),
    t.r.db.prepare("SELECT body FROM provision_estates").all(),
  ]);
  return { t, w, deps, machine, sweep, record, stop, life, gateway, timeline, text, seen,
    exportJobs: () => exportJobs, setInput: (i: Input) => { input = i; }, restart: () => { serial = new Serial(); },
    timeout: (ms: number) => { portTimeoutMs = ms; },
    bounds: (b: Ports["boundsMs"]) => { boundsMs = b; },
    holdGateway: (f: (answer: string) => void | Promise<void>) => { gatewayHold = f; },
    onRecord: (f: () => void | Promise<void>) => { onRecord = f; } };
}

const noSecrets = (s: string) => {
  for (const v of [SECRET, TOKEN, OUTPUT_MARK]) expect(s).not.toContain(v);
};

describe("stop", () => {
  it.each([["unpaid"], ["past_due"], ["hold"]])("a %s record stops the machine durably and keeps the volume", async (status) => {
    const r = await rig();
    const volume = structuredClone(r.w.fly.volumes.get(APP));
    r.record(status);
    expect(await r.sweep()).toMatch(/^row_(8|10)$/);
    expect(r.machine().state).toBe("stopped");
    expect(r.machine().config.services!.every((s: any) => s.autostart === false)).toBe(true);
    r.w.fly.wake(APP);
    expect(r.machine().state).toBe("stopped");
    expect(r.machine().config.mounts![0]!.volume).toBe("vol_1");
    expect(r.w.fly.volumes.get(APP)).toEqual(volume);
    expect(r.w.fly.names().filter((n) => /destroy|delete/i.test(n) || WRITES.includes(n))).toEqual([]);
    expect(r.life().state).toBe("stopped");
    noSecrets(r.text());
    verifyAudit(r.t.r.db);
  });

  it("an unlisted machine is never taken as stopped", async () => {
    const r = await rig();
    r.w.fly.machines.set(APP, []);
    r.record("unpaid");
    expect(await r.sweep()).toBe("not_applied");
    expect(r.life().state).toBe("running");
  });
});

describe("resume", () => {
  it("starts the same machine with autostart off, renews the three tokens before health, and opens the gateway last", async () => {
    const r = await rig();
    await r.stop();
    const before = r.machine();
    const { id, config } = structuredClone(before);
    r.w.ms += 5 * 86_400_000; // inside the hold
    const resumedAt = r.w.ms;
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.life()).toMatchObject({ state: "running", stop_reason: null });

    expect(r.w.fly.machines.get(APP)).toHaveLength(1);
    expect(r.machine()).toMatchObject({ id, state: "started" });
    expect(r.machine().config).toMatchObject({ image: config.image, env: config.env, mounts: config.mounts });
    expect(r.machine().config.services!.every((s: any) => s.autostart === false && s.ports.length === 2)).toBe(true);
    expect(r.w.fly.names().filter((n) => WRITES.includes(n))).toEqual([]);

    const execs = r.w.fly.calls.filter((c) => c.m === "exec").map((c) => c.args[2]);
    expect(execs).toEqual(SELF_AGENTS.map((a) => ["python3", "-c", RENEW_PY, SECRET, a.id]));
    const set = r.w.fly.calls.filter((c) => c.m === "setSecrets").map((c) => Object.keys(c.args[1]));
    expect(set).toEqual([SELF_AGENTS.map((a) => a.secret)]);
    // the renewal clock restarts from this mint
    const stamped = loadProvisioning(r.t.r.db, EST)!.e.self_agents;
    for (const a of SELF_AGENTS) {
      expect(Date.parse(stamped[a.id]!.provisioned_at)).toBeGreaterThanOrEqual(resumedAt);
      expect(Date.parse(stamped[a.id]!.provisioned_at)).toBeLessThanOrEqual(r.w.ms);
    }
    for (const a of SELF_AGENTS) expect(r.w.fly.secrets.get(APP)![a.secret]).toBe(`${TOKEN}-${a.id}`);

    const at = (x: string) => r.timeline.indexOf(x);
    const last = (x: string) => r.timeline.lastIndexOf(x);
    expect(at("startMachine")).toBeLessThan(at("GET /delegation/health"));
    expect(at("GET /delegation/health")).toBeLessThan(at("exec"));
    // the machine is restarted after the new secrets, and only then is its armed health read
    expect(last("setSecrets")).toBeLessThan(last("updateMachine"));
    expect(last("updateMachine")).toBeLessThan(at("GET /gateway/health"));
    expect(last("GET /gateway/health")).toBeLessThan(at("gatewayAnswer"));
    expect(r.gateway()).toEqual(["open", "open"]); // the resume's, then the end-of-sweep re-send of the stored answer
    noSecrets(r.text());
    verifyAudit(r.t.r.db);
  });

  const failedResume = async (r: Awaited<ReturnType<typeof rig>>) => {
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.life().state).toBe("stopped");
    expect(r.life().destroy_hold).toMatchObject({ reason: "resume failed" });
    expect(r.machine().state).toBe("stopped");
    expect(r.machine().config.services!.every((s: any) => s.autostart === false)).toBe(true);
    expect(r.gateway()).toEqual(["stopped"]); // never opened: only the end-of-sweep re-send of the stored answer
    expect(r.w.alerts.join()).toContain("resume failed");
  };

  it("an armed-health timeout stops it again, within the bound", async () => {
    const r = await rig();
    await r.stop();
    r.w.armedUp = false;
    await failedResume(r);
    expect(r.timeline.filter((x) => x === "GET /gateway/health")).toHaveLength(MAX_POLLS);
    // ...and the bound is reachable in production: the port's own bound covers MAX_POLLS polls, and is honoured (finite)
    expect(FLY_PORT_BOUNDS_MS.waitHealthy).toBeGreaterThan(MAX_POLLS * POLL_MS + PORT_TIMEOUT_MS);
    expect(FLY_PORT_BOUNDS_MS.waitHealthy).toBeLessThanOrEqual(MAX_DECLARED_BOUND_MS);
  });

  it("an estate that does not boot is asked for no token", async () => {
    const r = await rig();
    await r.stop();
    r.w.booted = false;
    await failedResume(r);
    expect(r.w.fly.names()).not.toContain("exec");
    expect(r.timeline.filter((x) => x === "GET /delegation/health")).toHaveLength(MAX_POLLS);
  });

  it("a ledger signing with another key is not healthy", async () => {
    const r = await rig();
    await r.stop();
    r.w.fingerprint = "other";
    await failedResume(r);
  });

  it("a machine that does not reach started is not used", async () => {
    const r = await rig();
    await r.stop();
    r.w.fly.startIgnored = true;
    await failedResume(r);
    expect(r.w.fly.names()).not.toContain("exec");
  });

  it.each([["unlisted", (r: any) => { r.w.fly.machines.set(APP, []); }],
    ["destroyed", (r: any) => { r.machine().state = "destroyed"; }]])(
    "an %s machine is not written to or started, and none is created", async (_name, change) => {
      const r = await rig();
      await r.stop();
      change(r);
      r.record("active");
      await r.sweep();
      expect(r.life().state).toBe("stopped");
      expect(r.w.fly.names().filter((n) => n !== "listMachines")).toEqual([]);
    });

  it("a mint that fails sets no secret for it", async () => {
    const r = await rig();
    await r.stop();
    r.w.fly.execResult = () => ({ exit_code: 1, stdout: `{"token_id":"${TOKEN}"}`, stderr: SECRET });
    await failedResume(r);
    expect(r.w.fly.names()).not.toContain("setSecrets");
    noSecrets(r.text());
  });

  it("a mint that answers no token id sets no secret", async () => {
    const r = await rig();
    await r.stop();
    r.w.fly.execResult = () => ({ exit_code: 0, stdout: `{"ok":true}`, stderr: "" });
    await failedResume(r);
    expect(r.w.fly.names()).not.toContain("setSecrets");
  });

  it.each([
    ["mounts another volume", (r: any) => { r.machine().config.mounts[0].volume = "vol_9"; }],
    ["is tagged for another organisation", (r: any) => { r.machine().config.metadata.org = "org-9"; }],
  ])("a machine that %s is not started", async (_name, change) => {
    const r = await rig();
    await r.stop();
    change(r);
    r.record("active");
    await r.sweep();
    expect(r.life().state).toBe("stopped");
    expect(r.w.fly.names()).not.toContain("startMachine");
    expect(r.machine().state).toBe("stopped");
  });

  it.each([
    ["tagged for another organisation", (m: any) => { m.config.metadata.org = "org-9"; }],
    ["tagged for another profile", (m: any) => { m.config.metadata.profile = "enterprise"; }],
    ["not an estate machine", (m: any) => { delete m.config.metadata["ff-portal"]; }],
    ["mounting another volume", (m: any) => { m.config.mounts[0].volume = "vol_other"; }],
  ])("a stop of a machine %s is refused: no write, no stop, still running", async (_name, change) => {
    const r = await rig();
    change(r.machine());
    const before = structuredClone(r.machine());
    r.record("unpaid");
    expect(await r.sweep()).toBe("not_applied");
    expect(r.w.fly.names().filter((n) => n !== "listMachines")).toEqual([]);
    expect(r.machine()).toEqual(before);
    expect(r.life().state).toBe("running");
  });

  it.each([["organisation_id", "org-9"], ["machine_id", null]])("a provisioning row with %s = %s gets no Fly call", async (k, v) => {
    const r = await rig();
    const l = loadProvisioning(r.t.r.db, EST)!;
    Object.assign(l.e, { [k]: v });
    saveProvisioning(r.t.r.db, l, new Date(r.w.ms));
    r.record("unpaid");
    expect(await r.sweep()).toBe("not_applied");
    expect(r.w.fly.calls).toEqual([]);
  });
});

describe("export-only", () => {
  const window = async (r: Awaited<ReturnType<typeof rig>>) => {
    await r.stop();
    r.setInput({ type: "export_request" });
    expect(await r.sweep()).toBe("row_12");
    r.setInput({ type: "none" });
  };

  it("starts with no public service, runs the job, stops again, and never opens the gateway", async () => {
    const r = await rig();
    await window(r);
    expect(await r.sweep()).toBe("row_12a");
    expect(r.exportJobs()).toBe(1);
    expect(r.seen).toEqual([{ services: [], state: "started" }]);
    expect(r.w.fly.names()).not.toContain("exec");
    expect(await r.sweep()).toBe("row_12b");
    expect(r.machine().state).toBe("stopped");
    r.w.fly.wake(APP);
    expect(r.machine().state).toBe("stopped");
    expect(r.life()).toMatchObject({ state: "stopped", stop_reason: "failed_renewal" });
    expect(r.gateway()).not.toContain("open");

    // a later payment puts the public services back
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.machine().config.services!.every((s: any) => s.autostart === false && s.ports.length === 2)).toBe(true);
  });

  it("runs no job when the started machine reads back with a public service", async () => {
    const r = await rig();
    await window(r);
    const services = [{ autostart: false, ports: [{ port: 443 }] }];
    r.w.fly.after = (m) => { if (m === "startMachine") r.machine().config.services = services; };
    await r.sweep();
    expect(r.exportJobs()).toBe(0);
    expect(await r.sweep()).toBe("row_12b");
    expect(r.machine().state).toBe("stopped");
  });

  it("does not start while Fly still reads the public services back", async () => {
    const r = await rig();
    await window(r);
    r.w.fly.updateIgnored = true;
    await r.sweep();
    expect(r.w.fly.names()).not.toContain("startMachine");
    expect(r.exportJobs()).toBe(0);
    expect(r.machine().state).toBe("stopped");
  });
});

describe("nothing without authority", () => {
  it("an unverified, stale or foreign record makes no Fly call, running or stopped", async () => {
    const r = await rig();
    const inputs = () => [r.record("unpaid", { verified: false }), r.record("unpaid", { sequence: 5 }),
      r.record("unpaid", { issued_at: 1 }), r.record("unpaid", { organisation_id: "org-9" })];
    for (const i of inputs()) { r.setInput(i); await r.sweep(); }
    expect(r.w.fly.calls).toEqual([]);
    await r.stop();
    for (const i of [r.record("active", { verified: false }), r.record("active", { sequence: 1 })]) {
      r.setInput(i);
      await r.sweep();
    }
    // stopped: only the read of the machine every sweep does for a stopped estate (owedIfRunning), nothing written
    expect(r.w.fly.names().filter((n) => n !== "listMachines")).toEqual([]);
  });

  it.each([
    ["updateMachine", "unpaid"], ["stopMachine", "unpaid"],
    ["updateMachine", "active"], ["startMachine", "active"], ["exec", "active"], ["setSecrets", "active"],
  ])("a lease lost at %s (%s) makes no further Fly call and writes nothing", async (name, status) => {
    const r = await rig();
    if (status === "active") await r.stop();
    const prior = r.life();
    r.w.fly.after = (m) => { if (m === name) r.w.leased = false; };
    r.record(status);
    await r.sweep();
    expect(r.w.fly.names().at(-1)).toBe(name);
    // a resume that was started stays owed a stop
    expect(r.life()).toEqual(status === "active" ? { ...prior, stop_owed: true } : prior);
    expect(r.gateway()).not.toContain("open");
  });

  it("a lease lost during the health wait ends the wait", async () => {
    const r = await rig();
    await r.stop();
    r.w.armedUp = false;
    r.w.healthHang = async (url) => { if (url.endsWith("/gateway/health")) r.w.leased = false; };
    r.record("active");
    await r.sweep();
    expect(r.timeline.filter((x) => x === "GET /gateway/health")).toHaveLength(1);
  });

  it("a Fly error carrying a secret reaches no alert, trace or audit row", async () => {
    const r = await rig();
    r.w.fly.before = (m) => { if (m === "stopMachine") throw new Error(`boom ${SECRET}`); };
    r.record("unpaid");
    expect(await r.sweep()).toBe("not_applied");
    expect(r.w.alerts.join()).toContain("stopMachine");
    noSecrets(r.text());
  });
});

describe("a stop is owed until confirmed", () => {
  type Rig = Awaited<ReturnType<typeof rig>>;
  /** A sweep that dies at the first `name` call of the resume; the machine call itself has landed. */
  const crashAfter = async (r: Rig, name: string) => {
    let hit!: () => void;
    const reached = new Promise<void>((res) => { hit = res; });
    r.w.fly.after = (m) => { if (m === name) { hit(); return new Promise<void>(() => {}); } };
    r.record("active");
    void r.sweep();
    await reached;
    r.restart();
    r.w.fly.after = () => {};
    r.setInput({ type: "none" });
  };

  it("a crash between the config write and the start leaves a machine no request can wake", async () => {
    const r = await rig();
    await r.stop();
    await crashAfter(r, "updateMachine");
    r.w.fly.wake(APP);
    expect(r.machine().state).toBe("stopped");
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true });
  });

  it("a crash after the start is found by the next sweep and the machine stopped", async () => {
    const r = await rig();
    await r.stop();
    await crashAfter(r, "startMachine");
    expect(r.machine().state).toBe("started");
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life().stop_owed).toBeUndefined();
    expect(r.gateway()).toEqual(["stopped", "stopped"]); // the confirmed stop's, then the end-of-sweep re-send
    verifyAudit(r.t.r.db);
  });

  const owing = async () => {
    const r = await rig();
    await r.stop();
    r.w.armedUp = false;
    r.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("down"); };
    r.record("active");
    await r.sweep();
    return r;
  };

  it("a failed re-stop is recorded, alerted every sweep and retried until confirmed", async () => {
    const r = await owing();
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true, destroy_hold: { reason: "resume failed" } });
    expect(r.machine().state).toBe("started");
    expect(r.w.alerts.join()).toContain("NOT confirmed");
    r.setInput({ type: "none" });
    for (let i = 0; i < 2; i++) {
      r.w.alerts.length = 0;
      await r.sweep();
      expect(r.w.alerts.join()).toContain("stop still owed");
      expect(r.life().stop_owed).toBe(true);
    }
    r.w.fly.before = () => {};
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life().stop_owed).toBeUndefined();
  });

  it("an owed stop that never answers is given up on within the port bound, and stays owed", async () => {
    const r = await owing();
    r.setInput({ type: "none" });
    r.timeout(20);
    r.w.fly.before = (m) => (m === "stopMachine" ? new Promise<void>(() => {}) : undefined);
    r.w.alerts.length = 0;
    await r.sweep(); // returns: the shared sweep lock is not held for ever (the expiry sweeper waits on it)
    expect(r.w.alerts.join()).toContain("stop still owed");
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true });
  });

  it("nothing is started while the stop is owed: no resume, no export window", async () => {
    const r = await owing();
    r.w.armedUp = true;
    r.w.fly.calls.length = 0;
    r.record("active");
    expect(await r.sweep()).toBe("stop_owed");
    r.setInput({ type: "export_request" });
    expect(await r.sweep()).toBe("stop_owed");
    expect(r.w.fly.names()).not.toContain("startMachine");
    expect(r.life().state).toBe("stopped");
  });

  it("a later successful resume lifts the resume-failed hold", async () => {
    const r = await rig();
    await r.stop();
    r.w.armedUp = false;
    r.record("active");
    await r.sweep();
    expect(r.life().destroy_hold).toMatchObject({ reason: "resume failed" });
    r.w.armedUp = true;
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.life()).toMatchObject({ state: "running", destroy_hold: null });
    expect(r.life().stop_owed).toBeUndefined();
  });

  it.each([["checkout in flight", "console"], ["operator", "worker"], ["resume failed", "operator"]])(
    "a successful resume keeps a hold '%s' set by %s", async (reason, set_by) => {
      const r = await rig();
      await r.stop();
      const hold = { reason, set_by, until: null };
      putEstate(r.t.r.db, { ...r.life(), destroy_hold: hold }, new Date(r.w.ms));
      r.record("active");
      expect(await r.sweep()).toBe("row_13");
      expect(r.life()).toMatchObject({ state: "running", destroy_hold: hold });
    });
});

describe("port bounds, with real timers", () => {
  const later = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

  it("a resume slower than the sweep's port bound, within the Fly ports' own bounds, completes", async () => {
    const r = await rig();
    await r.stop();
    r.timeout(20); // the sweep's bound, real time
    r.w.fly.before = (m) => (m === "startMachine" || m === "exec" ? later(40) : undefined);
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.life()).toMatchObject({ state: "running", destroy_hold: null });
    expect(r.life().stop_owed).toBeUndefined();
    expect(r.machine().state).toBe("started");
  });

  it("the Fly ports declare bounds at least their own waits, all finite", () => {
    for (const v of Object.values(FLY_PORT_BOUNDS_MS)) {
      expect(Number.isSafeInteger(v) && v > PORT_TIMEOUT_MS && v <= MAX_DECLARED_BOUND_MS).toBe(true);
    }
    expect(FLY_PORT_BOUNDS_MS.startMachine).toBeGreaterThan(MAX_POLLS * POLL_MS);
  });
});

describe("a start given up on by its bound can land late: the stop stays owed (real timers)", () => {
  const later = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
  const slowResume = async (call: string) => {
    const r = await rig();
    await r.stop();
    r.timeout(20);
    r.bounds({}); // no declared bounds: every start-side call gets the sweep's 20 ms
    r.w.fly.before = (m) => (m === call ? later(60) : undefined);
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    return r;
  };

  it("a startMachine given up on: the record stays owed, and the machine it starts later is stopped next sweep", async () => {
    const r = await slowResume("startMachine");
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true, destroy_hold: { reason: "resume failed" } });
    expect(r.w.alerts.join()).toContain("stop stays owed");
    await later(120); // the abandoned call lands
    expect(r.machine().state).toBe("started");
    r.w.fly.before = () => {};
    r.setInput({ type: "none" });
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life().stop_owed).toBeUndefined();
    expect(r.gateway()).not.toContain("open");
    verifyAudit(r.t.r.db);
  });

  it("a token mint given up on: its later restart does not launch the stopped machine", async () => {
    const r = await slowResume("exec");
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true });
    expect(r.machine().state).toBe("stopped");
    await later(400); // three slow execs, then the secrets and the restart of the abandoned call
    expect(r.w.fly.names()).toContain("setSecrets");
    const restart = r.w.fly.calls.filter((c) => c.m === "updateMachine").at(-1)!;
    expect(restart.args[3]).toEqual({ skipLaunch: true });
    expect(r.machine().state).toBe("stopped");
  });
});

describe("lease and write checks around an owed stop", () => {
  it("a lease lost during the owed stop's retry clears nothing: still owed", async () => {
    const r = await rig();
    await r.stop();
    r.w.armedUp = false;
    r.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("down"); };
    r.record("active");
    await r.sweep();
    expect(r.life().stop_owed).toBe(true);
    r.w.fly.before = () => {};
    r.holdGateway((a) => { if (a === "stopped") r.w.leased = false; }); // after the stop, before its write
    r.setInput({ type: "none" });
    r.w.alerts.length = 0;
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life().stop_owed).toBe(true);
    expect(r.w.alerts.join()).toContain("stop still owed");
  });

  it("a lease lost before the row 13 marker: no marker, no start", async () => {
    const r = await rig();
    await r.stop();
    const prior = r.life();
    r.record("active");
    r.onRecord(() => { r.w.leased = false; });
    expect(await r.sweep()).toBe("lease");
    expect(r.life()).toEqual(prior);
    expect(r.w.fly.names()).not.toContain("startMachine");
  });

  it("a row 13 marker that cannot be written: the resume is not started", async () => {
    const r = await rig();
    await r.stop();
    const prior = r.life();
    r.t.r.db.exec(`CREATE TRIGGER no_marker BEFORE UPDATE ON estate_lifetime WHEN NEW.body LIKE '%"stop_owed":true%'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    r.record("active");
    expect(await r.sweep()).toBe("write_failed");
    expect(r.w.alerts.join()).toContain("resume not started");
    expect(r.w.fly.names()).not.toContain("startMachine");
    expect(r.machine().state).toBe("stopped");
    expect(r.life()).toEqual(prior);
  });
});

describe("a gateway open given up on by its bound", () => {
  const later = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

  it("fails the resume with the stop owed; if it lands late, the next sweep answers stopped again", async () => {
    const r = await rig();
    await r.stop();
    r.timeout(20);
    r.holdGateway((a) => (a === "open" ? later(60) : undefined));
    r.record("active");
    expect(await r.sweep()).toBe("row_13");
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true });
    expect(r.machine().state).toBe("stopped");
    await later(120);
    // Residual (documented): until the next sweep the late "open" stands, over a stopped machine no request can wake.
    expect(r.gateway().at(-1)).toBe("open");
    expect(r.machine().config.services!.every((s: any) => s.autostart === false)).toBe(true);
    r.holdGateway(() => {});
    r.setInput({ type: "none" });
    await r.sweep();
    expect(r.gateway().at(-1)).toBe("stopped");
    expect(r.life().stop_owed).toBeUndefined();
    expect(r.machine().state).toBe("stopped");
  });
});

describe("a stopped estate whose machine runs owes a stop (level-triggered)", () => {
  const stoppedClean = async () => {
    const r = await rig();
    await r.stop();
    r.setInput({ type: "none" });
    expect(r.life().stop_owed).toBeUndefined();
    return r;
  };

  it("found running, it is stopped again in the same sweep and the debt cleared", async () => {
    const r = await stoppedClean();
    r.machine().state = "started"; // e.g. a start given up on that landed after the record said stopped
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life()).toMatchObject({ state: "stopped" });
    expect(r.life().stop_owed).toBeUndefined();
    expect(r.w.alerts.join()).toContain("machine found running");
    const events = r.t.r.db.prepare("SELECT body FROM audit_log").all().map((x: any) => JSON.parse(x.body).event);
    expect(events).toEqual(expect.arrayContaining(["machine_found_running", "owed_stop_confirmed"]));
    verifyAudit(r.t.r.db);
  });

  it("found running and the stop fails: owed, retried, and nothing is started", async () => {
    const r = await stoppedClean();
    r.machine().state = "started";
    r.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("down"); };
    await r.sweep();
    expect(r.life()).toMatchObject({ state: "stopped", stop_owed: true });
    r.record("active");
    expect(await r.sweep()).toBe("stop_owed");
    r.w.fly.before = () => {};
    r.setInput({ type: "none" });
    await r.sweep();
    expect(r.machine().state).toBe("stopped");
    expect(r.life().stop_owed).toBeUndefined();
  });

  it("a machine that cannot be read is alerted once and the record left as it is", async () => {
    const r = await stoppedClean();
    const prior = r.life();
    r.w.fly.machines.set(APP, []);
    await r.sweep();
    await r.sweep();
    expect(r.w.alerts.filter((a) => a.includes("machine not read"))).toHaveLength(1);
    expect(r.life()).toEqual(prior);
  });
});
