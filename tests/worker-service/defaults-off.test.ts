// Defaults-off proof for the worker line. Four switches, each on only for the exact value "on":
// WORKER_EXPIRY_SWEEPER, WORKER_JOB_INTAKE, WORKER_PROVISIONING, WORKER_LIFETIME_RECONCILER. The eligibility gate has
// no switch and is not wired. (a) start() with only the required env constructs and calls no effect module and writes
// only its start row; (b) each gate is off for every near-miss value and its entry point then does nothing; (c) main.ts
// imports none of the effectful modules, so wiring one later is a visible diff here. Every value is a [fixture].
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Every export of the effect modules is wrapped: a call or a construction from outside the module is recorded.
const seen = vi.hoisted(() => {
  const calls: string[] = [];
  const wrap = (mod: string, m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k,
    typeof v !== "function" ? v : new Proxy(v as (...a: unknown[]) => unknown, {
      apply(t, self, args) { calls.push(`${mod}.${k}`); return Reflect.apply(t, self, args); },
      construct(t, args, nt) { calls.push(`new ${mod}.${k}`); return Reflect.construct(t as any, args, nt); },
    })]));
  return { calls, wrap };
});
vi.mock("../../worker-service/src/expiry.ts", async (o) => seen.wrap("expiry", await o()));
vi.mock("../../worker-service/src/lifetime/reconcile.ts", async (o) => seen.wrap("reconcile", await o()));
vi.mock("../../worker-service/src/lifetime/apply.ts", async (o) => seen.wrap("apply", await o()));
vi.mock("../../worker-service/src/lifetime/fly-ports.ts", async (o) => seen.wrap("fly-ports", await o()));
vi.mock("../../worker-service/src/provision/machine.ts", async (o) => seen.wrap("machine", await o()));
vi.mock("../../worker-service/src/provision/seam.ts", async (o) => seen.wrap("seam", await o()));
vi.mock("../../worker-service/src/provision/quiesce.ts", async (o) => seen.wrap("quiesce", await o()));
vi.mock("../../worker-service/src/intake/intake.ts", async (o) => seen.wrap("intake", await o()));
vi.mock("../../worker-service/src/eligibility/index.ts", async (o) => seen.wrap("eligibility", await o()));

import { start } from "../../worker-service/src/main";
import { openStore } from "../../worker-service/src/store";
import { sweeperEnabled } from "../../worker-service/src/expiry.ts";
import { lifetimeEnabled, reconcileOnce } from "../../worker-service/src/lifetime/reconcile.ts";
import { loadEstate, putEstate } from "../../worker-service/src/lifetime/persist.ts";
import { intakeEnabled } from "../../worker-service/src/intake/intake.ts";
import { advance, drive, provisioningEnabled, resume } from "../../worker-service/src/provision/machine.ts";
import { loadProvisioning } from "../../worker-service/src/provision/persist.ts";
import { SeamRefusal } from "../../worker-service/src/provision/seam.ts";
import { tempDir } from "./helpers";
import { base, fakePorts, rec, NOW as LNOW } from "./lifetime/helpers";
import { claims, jws, rig as intakeRig } from "./intake/helpers";
import { EST, world } from "./provision/helpers";

const SRC = fileURLToPath(new URL("../../worker-service/src/", import.meta.url));
const NEAR_MISS = [undefined, "", "true", "ON", "1", " on", "on ", "On", "yes"] as const;
const SWITCHES = {
  WORKER_EXPIRY_SWEEPER: sweeperEnabled,
  WORKER_JOB_INTAKE: intakeEnabled,
  WORKER_PROVISIONING: provisioningEnabled,
  WORKER_LIFETIME_RECONCILER: lifetimeEnabled,
} as const;
const ALLOWED_AT_START = ["expiry.sweeperEnabled"]; // the one gate main.ts reads

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => { tmp = tempDir(); seen.calls.length = 0; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); tmp.cleanup(); });

const required = () => ({
  WORKER_STORE_PATH: join(tmp.dir, "store.db"),
  WORKER_SEALING_KEY: randomBytes(32).toString("base64"),
  WORKER_BACKUP_KEY: randomBytes(32).toString("base64"),
  WORKER_HEALTH_HOST: "127.0.0.1",
  WORKER_HEALTH_PORT: "0",
});

/** Every row of every table, by table. */
function dump(path: string): Record<string, unknown[]> {
  const db = openStore(path);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => String(r.name));
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
  } finally { db.close(); }
}

/** A store holding work an effect module would act on: a running Sandbox long past day 30. */
function seeded(path: string): void {
  const db = openStore(path);
  putEstate(db, { ...base(), estate_id: "est-due", profile: "sandbox", state: "running", ready_at: 1, expires_at: 2 },
    new Date(0));
  db.close();
}

async function startAndWait(env: Record<string, string | undefined>) {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const httpReq = vi.spyOn(http, "request");
  const httpsReq = vi.spyOn(https, "request");
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
  const s = await start(env, () => {}, process.versions.node);
  const pending = vi.getTimerCount();
  await vi.advanceTimersByTimeAsync(40 * 86_400_000); // past day 30 and any sweep interval
  await s.close();
  vi.useRealTimers();
  return { fetches: fetchSpy.mock.calls.length + httpReq.mock.calls.length + httpsReq.mock.calls.length, pending };
}

describe("(a) start() with only the required env", () => {
  it("constructs and calls no effect module, makes no outbound request and writes only the start row", async () => {
    const env = required();
    seeded(env.WORKER_STORE_PATH);
    const before = dump(env.WORKER_STORE_PATH);
    const files = readdirSync(tmp.dir).sort();
    const out = await startAndWait(env);

    expect(seen.calls).toEqual(ALLOWED_AT_START); // the mocks are live: main's own gate read is seen
    expect(out.fetches).toBe(0);
    const after = dump(env.WORKER_STORE_PATH);
    const { audit_log: a0, ...rest0 } = before;
    const { audit_log: a1, ...rest1 } = after;
    expect(rest1).toEqual(rest0);
    expect(a1!.slice(0, a0!.length)).toEqual(a0);
    expect((a1 as { kind: string }[]).slice(a0!.length).map((r) => r.kind)).toEqual(["start"]);
    expect(readdirSync(tmp.dir).sort()).toEqual(files);
  });

  it("on an empty store too: one table set, one row", async () => {
    const env = required();
    await startAndWait(env);
    expect(seen.calls).toEqual(ALLOWED_AT_START);
    const after = dump(env.WORKER_STORE_PATH);
    expect((after.audit_log as { kind: string }[]).map((r) => r.kind)).toEqual(["start"]);
    for (const [t, rows] of Object.entries(after)) if (t !== "audit_log" && t !== "meta") expect(rows, t).toEqual([]);
    expect(readdirSync(tmp.dir)).toEqual(["store.db"]);
  });
});

// The production settings held in this repository: the worker's fly.toml [env] block, and the Netlify site's
// netlify.toml and functions. Secrets and values set outside the repository are not visible here.
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
function flyEnv(): Record<string, string> {
  const toml = readFileSync(join(ROOT, "worker-service/fly.toml"), "utf8");
  const block = toml.split(/^\[env\]\s*$/m)[1]?.split(/^\[/m)[0] ?? "";
  const env: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (m) env[m[1]!] = m[2]!;
  }
  return env;
}

describe("(a2) the production settings in this repository keep everything off", () => {
  it("fly.toml [env] sets no switch, and every gate is off for it", () => {
    const env = flyEnv();
    expect(Object.keys(env).length).toBeGreaterThan(0); // the block was found and parsed
    for (const [name, gate] of Object.entries(SWITCHES)) {
      expect(env[name], name).toBeUndefined();
      expect(gate(env), name).toBe(false);
    }
    expect(Object.values(env)).not.toContain("on");
  });

  it("start() with exactly the fly.toml [env] values plus the two keys does what it does with the minimum", async () => {
    // Only the store path and the health address are moved to a temp file and loopback; every other value is fly.toml's.
    const env = { ...flyEnv(), ...required() };
    seeded(env.WORKER_STORE_PATH);
    const before = dump(env.WORKER_STORE_PATH);
    const out = await startAndWait(env);
    expect(seen.calls).toEqual(ALLOWED_AT_START);
    expect(out.fetches).toBe(0);
    const { audit_log: a0, ...rest0 } = before;
    const { audit_log: a1, ...rest1 } = dump(env.WORKER_STORE_PATH);
    expect(rest1).toEqual(rest0);
    expect((a1 as { kind: string }[]).slice(a0!.length).map((r) => r.kind)).toEqual(["start"]);
  });

  it("no Netlify function or netlify.toml reaches the worker line's Console modules or its switches", () => {
    const fresh = ["org-estate", "job-signer", "estate-migration", "estate-records-cli"];
    const dir = join(ROOT, "netlify/functions");
    const texts = [readFileSync(join(ROOT, "netlify.toml"), "utf8"),
      ...readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.(m?[jt]s)$/.test(f))
        .map((f) => readFileSync(join(dir, f), "utf8"))];
    expect(texts.length).toBeGreaterThan(1);
    for (const t of texts) {
      for (const m of fresh) expect(t, m).not.toMatch(new RegExp(`lib/${m}`));
      for (const s of Object.keys(SWITCHES)) expect(t, s).not.toContain(s);
      expect(t).not.toContain("worker-service/");
    }
  });
});

describe("(b) each switch: off for every value but the exact \"on\", and its entry point then does nothing", () => {
  it.each(Object.keys(SWITCHES))("%s gate", (name) => {
    const gate = SWITCHES[name as keyof typeof SWITCHES];
    for (const v of NEAR_MISS) expect(gate({ [name]: v }), `${name}=${JSON.stringify(v)}`).toBe(false);
    expect(gate({})).toBe(false);
    expect(gate({ [name]: "on" })).toBe(true); // the control: the gate can open
  });

  it.each(NEAR_MISS)("WORKER_EXPIRY_SWEEPER=%j: start() reads no sweeper value and builds no sweeper", async (v) => {
    await startAndWait({ ...required(), WORKER_EXPIRY_SWEEPER: v });
    expect(seen.calls).toEqual(ALLOWED_AT_START);
  });

  it("WORKER_EXPIRY_SWEEPER=on only validates its open values: the sweeper is not built (not wired)", async () => {
    await startAndWait({ ...required(), WORKER_EXPIRY_SWEEPER: "on", WORKER_SWEEP_INTERVAL_S: "60", WORKER_SWEEP_SKEW_TOLERANCE_S: "5" });
    expect(seen.calls).toEqual(["expiry.sweeperEnabled", "expiry.loadSweeperConfig"]);
  });

  it.each(NEAR_MISS)("WORKER_JOB_INTAKE=%j: pollOnce takes no job and hands nothing to the seam", async (v) => {
    const r = intakeRig({ enabled: intakeEnabled({ WORKER_JOB_INTAKE: v }) });
    const rows = r.auditRows();
    r.queue.push(jws(claims("provision")));
    expect(await (await import("../../worker-service/src/intake/intake.ts")).pollOnce(r.deps)).toEqual({ outcome: "disabled" });
    expect(r.taken).toEqual([]);
    expect(r.accepted).toEqual([]);
    expect(r.feed.pulls).toEqual([]);
    expect(r.auditRows()).toEqual(rows);
    r.db.close();
  });

  it.each(NEAR_MISS)("WORKER_LIFETIME_RECONCILER=%j: reconcileOnce reads no record and calls no port", async (v) => {
    const db = openStore(join(tmp.dir, "r.db"));
    const e = base();
    putEstate(db, e, new Date(LNOW * 1000));
    const ports = fakePorts();
    let reads = 0;
    const s = await reconcileOnce({
      enabled: lifetimeEnabled({ WORKER_LIFETIME_RECONCILER: v }), db, nowS: () => LNOW, alert: () => { reads += 100; },
      lease: { guardAct: () => {} }, ports: () => ports, recordFor: async () => { reads++; return rec("unpaid"); },
    });
    expect(s).toEqual({ estates: [], skipped: "disabled" });
    expect(ports.calls).toEqual([]);
    expect(reads).toBe(0);
    expect(loadEstate(db, e.estate_id)).toEqual(e);
    db.close();
  });

  it.each(NEAR_MISS)("WORKER_PROVISIONING=%j: no job accepted, no step, no settle: zero Fly calls", async (v) => {
    const t = world();
    await t.send("provision", {}, { drive: false }); // an open estate, recorded while on
    const p0 = structuredClone(loadProvisioning(t.r.db, EST));
    const l0 = loadEstate(t.r.db, EST);
    const rows = t.r.auditRows().length;
    t.deps.enabled = provisioningEnabled({ WORKER_PROVISIONING: v });
    t.w.fly.calls = [];
    t.w.posts = [];

    let code = "accepted";
    try { await t.seam.accept(claims("provision", { organisation_id: "org-0009" }) as any, null); }
    catch (err) { code = err instanceof SeamRefusal ? err.code : String(err); }
    expect(code).toBe("provisioning_off");
    expect(await resume(t.deps)).toEqual([]);
    expect(await advance(t.deps, EST)).toBe("idle");
    expect(await drive(t.deps, EST)).toBe("idle");
    t.w.ms += 40 * 86_400_000;
    expect(await resume(t.deps)).toEqual([]);

    expect(t.w.fly.calls).toEqual([]);
    expect(t.w.fly.machines.size).toBe(0);
    expect(t.w.stopped).toEqual([]);
    expect(t.w.posts).toEqual([]);
    expect(loadProvisioning(t.r.db, EST)).toEqual(p0);
    expect(loadEstate(t.r.db, EST)).toEqual(l0);
    expect(t.r.auditRows().length).toBe(rows);
  });

  it.each(NEAR_MISS)("WORKER_PROVISIONING=%j: an owed stop of a failed estate is not run by drive() either", async (v) => {
    const t = world();
    t.w.fly.execResult = () => ({ exit_code: 1, stdout: "", stderr: "" }); // bootstrap fails: a machine exists
    t.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("[fixture] stop refused"); };
    await t.send("provision");
    expect(t.estate()).toMatchObject({ status: "error" });
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning"); // the stop is still owed
    t.w.fly.before = () => {};
    t.deps.enabled = provisioningEnabled({ WORKER_PROVISIONING: v });
    t.w.fly.calls = [];
    const p0 = structuredClone(loadProvisioning(t.r.db, EST));
    expect(await drive(t.deps, EST)).toBe("idle");
    expect(await resume(t.deps)).toEqual([]);
    expect(t.w.fly.calls).toEqual([]);
    expect(loadProvisioning(t.r.db, EST)).toEqual(p0);
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
  });

  it("the eligibility gate has no switch and nothing outside its folder imports it", () => {
    const users = sources().filter((f) => !f.startsWith("eligibility/") && /(?:from|import)\s+"(?:\.{1,2}\/)+eligibility\//.test(read(f)));
    expect(users).toEqual([]);
    expect(sources().filter((f) => f.startsWith("eligibility/") && /process\.env|env\.[A-Z_]+|=== "on"/.test(read(f)))).toEqual([]);
  });

  it("there is no other switch under worker-service/src", () => {
    const gates = sources().flatMap((f) => [...read(f).matchAll(/env(?:\.|\[")([A-Z_]+)"?\]? === "on"/g)].map((m) => m[1]));
    expect(gates.sort()).toEqual(Object.keys(SWITCHES).sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------

function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? sources(join(dir, d.name)) : d.name.endsWith(".ts") ? [relative(SRC, join(dir, d.name))] : []);
}
function read(rel: string): string { return readFileSync(join(SRC, rel), "utf8"); }

/** Runtime imports (not `import type`) of one source file: specifier -> imported names. */
function importsOf(rel: string): { spec: string; names: string[] }[] {
  const out: { spec: string; names: string[] }[] = [];
  for (const m of read(rel).matchAll(/^import\s+(?!type\s)([\s\S]*?)\s+from\s+"([^"]+)";/gm)) {
    const names = (/\{([\s\S]*)\}/.exec(m[1]!)?.[1] ?? m[1]!).split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("type "));
    out.push({ spec: m[2]!, names });
  }
  for (const m of read(rel).matchAll(/^export\s+(?!type\s)[^;]*?\s+from\s+"([^"]+)";/gm)) out.push({ spec: m[1]!, names: ["*"] });
  for (const m of read(rel).matchAll(/^import\s+"([^"]+)";/gm)) out.push({ spec: m[1]!, names: [] }); // side effect only
  return out;
}
function resolveRel(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const p = relative(SRC, resolve(dirname(join(SRC, from)), spec));
  return p.endsWith(".ts") ? p : p + ".ts";
}
function closure(entry: string): Set<string> {
  const seenFiles = new Set<string>([entry]);
  const todo = [entry];
  while (todo.length) {
    const f = todo.pop()!;
    for (const { spec } of importsOf(f)) {
      const r = resolveRel(f, spec);
      if (r && !seenFiles.has(r)) { seenFiles.add(r); todo.push(r); }
    }
  }
  return seenFiles;
}

describe("(c) main.ts imports none of the effectful modules", () => {
  const EFFECTFUL = ["lifetime/reconcile.ts", "provision/machine.ts", "provision/seam.ts", "provision/quiesce.ts",
    "intake/intake.ts", "lifetime/fly-ports.ts", "eligibility/index.ts", "eligibility/gate.ts", "lease.ts"];

  it("not directly and not through any module it imports", () => {
    const reach = closure("main.ts");
    expect(EFFECTFUL.filter((f) => reach.has(f))).toEqual([]);
    expect([...reach].filter((f) => f.startsWith("provision/") || f.startsWith("intake/") || f.startsWith("eligibility/"))).toEqual([]);
  });

  it("its direct imports are exactly these (a new import is a visible diff here)", () => {
    expect(importsOf("main.ts").map((i) => `${i.spec}: ${i.names.sort().join(", ")}`)).toEqual([
      "./audit: appendAudit, verifyAudit",
      "./db: checkRuntime",
      "./backup: sameKey",
      "./expiry: loadSweeperConfig, sweeperEnabled",
      "./health: startHealth",
      "./seal: parseKey",
      "./store: openStore, storeSeq",
    ]);
  });

  it("from expiry.ts it takes the gate and the open-value check only, never the sweep runner", () => {
    const names = importsOf("main.ts").filter((i) => resolveRel("main.ts", i.spec) === "expiry.ts").flatMap((i) => i.names);
    expect(names).not.toContain("ExpirySweeper");
    expect(names).not.toContain("markReady");
    expect(names).not.toContain("markProvisionFailed");
    expect(read("main.ts")).not.toMatch(/\bnew\s+(?!Error\b|Promise\b)[A-Z]|setInterval|setTimeout|import\(/);
  });

  it("no worker source opens an outbound connection of its own (the health listener is the only node:http use)", () => {
    const net = sources().filter((f) => /from "node:(https|net|tls|dgram|child_process|http2)"/.test(read(f)));
    expect(net).toEqual([]);
    expect(sources().filter((f) => /from "node:http"/.test(read(f)))).toEqual(["health.ts"]);
    expect(sources().filter((f) => /(?<![.\w])fetch\(/.test(read(f)))).toEqual([]);
  });
});
