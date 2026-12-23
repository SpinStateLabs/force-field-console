import { describe, expect, it } from "vitest";
import { verifyAudit } from "../../../worker-service/src/audit.ts";
import { openStore } from "../../../worker-service/src/store.ts";
import { SeamRefusal } from "../../../worker-service/src/provision/seam.ts";
import { advance, drive, provisioningEnabled, resume } from "../../../worker-service/src/provision/machine.ts";
import { jobTrace, loadProvisioning, saveProvisioning, StaleWrite } from "../../../worker-service/src/provision/persist.ts";
import {
  attestSigner, loadFlyConfig, MAX_ATTEMPTS, MAX_POLLS, STEPS, newAppName, signerAccountId,
} from "../../../worker-service/src/provision/steps.ts";
import { loadEstate, putEstate } from "../../../worker-service/src/lifetime/persist.ts";
import { ExpirySweeper, type Ports as ExpiryPorts } from "../../../worker-service/src/expiry.ts";
import { fakePorts } from "../lifetime/helpers.ts";
import { estateFixture } from "../intake/estate.ts";
import { NOW, ORG, claims } from "../intake/helpers.ts";
import { EST, ORG2, OUTPUT_MARK, SECRET, TOKEN, world } from "./helpers.ts";

const APP = newAppName(ORG2);
const DAY = 86_400;

/** A job object as intake would hand it over (for calls straight into the seam). */
const job = (type: string, over: Record<string, unknown> = {}) =>
  claims(type, { organisation_id: ORG2, ...(type === "provision" ? {} : { estate_id: EST }), ...over }) as any;
const record = (over: Record<string, unknown> = {}) =>
  ({ organisation_id: ORG2, sequence: 5, issued_at: NOW - 100, status: "active", expires_at: NOW + 900, product: "p", plan: "q", ...over }) as any;

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (err) { if (err instanceof SeamRefusal) return err.code; throw err; }
  return "accepted";
}

/** A call that never returns: the process "crashes" there. `reached` resolves when it is hit. */
function crash() {
  let hit!: () => void;
  const reached = new Promise<void>((r) => { hit = r; });
  return { reached, hang: () => { hit(); return new Promise<void>(() => {}); } };
}

describe("through the intake queue", () => {
  it("provisions a test estate to ready, then answers a status job", async () => {
    const t = world();
    const p = await t.send("provision");
    expect(p.res).toEqual({ outcome: "accepted" });
    const e = t.estate()!;
    expect(e).toMatchObject({ status: "ready", step: "done", url: `https://${APP}.fly.dev`, app: APP, profile: "individual" });
    expect(e.log.map((l) => l.step)).toEqual(["queue", ...STEPS.slice(0, -1)]);
    expect(Object.keys(e.self_agents)).toHaveLength(3);
    expect(e.fingerprints["ledger-sign"]).toBe("fs");
    expect(t.w.fly.apps.get(APP)).toBe(APP);
    expect(loadEstate(t.r.db, EST)).toMatchObject({
      state: "running", organisation_id: ORG2, profile: "individual", expires_at: null,
      record: { sequence: 5, status: "active" },
    });

    const posted = t.w.posts.length;
    const s = await t.send("status");
    expect(s.res).toEqual({ outcome: "accepted" });
    expect(t.w.posts).toHaveLength(posted + 1);
    expect(jobTrace(t.r.db, s.jobId)).toMatchObject({ outcome: "projected", calls: [], cost: "not computable" });
    expect(t.jobRows(s.jobId)).toHaveLength(1);
    verifyAudit(t.r.db);
  });

  it("a Sandbox expires 30 days after ready", async () => {
    const t = world({}, (w) => { w.profile = "sandbox"; });
    await t.send("provision");
    const life = loadEstate(t.r.db, EST)!;
    expect(life.expires_at).toBe(life.ready_at! + 30 * DAY);
  });

  it.each(["sandbox", "individual"])("metadata on the machine is exactly the three tags (%s), at boot and armed", async (profile) => {
    const t = world({}, (w) => { w.profile = profile; });
    await t.send("provision");
    const configs = t.w.fly.calls.filter((c) => c.m === "createMachine" || c.m === "updateMachine").map((c) => c.args[2]);
    expect(configs).toHaveLength(2);
    for (const c of configs) expect(c.metadata).toEqual({ "ff-portal": "estate", profile, org: ORG2 });
  });
});

describe("trace and audit", () => {
  it("one audit row and a trace per job: inputs, Fly calls, cost, outcome; no secret, token or output", async () => {
    const t = world();
    const p = await t.send("provision");
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "ready", type: "provision", cost: "not computable" })]);
    const trace = jobTrace(t.r.db, p.jobId)!;
    expect(trace.inputs).toMatchObject({ organisation_id: ORG2, type: "provision", record: { sequence: 5 } });
    expect(trace).toMatchObject({ outcome: "ready", cost: "not computable" });
    expect(trace.calls.filter((c) => c.call !== "health").map((c) => c.call)).toEqual(t.w.fly.names());
    expect(trace.calls.every((c) => c.ok === true)).toBe(true);
    const stored = ["audit_log", "provision_jobs", "provision_calls", "provision_estates"]
      .map((table) => JSON.stringify(t.r.db.prepare(`SELECT * FROM ${table}`).all())).join() + JSON.stringify(t.w.posts);
    // The secrets did reach the fake Fly, so their absence below means something.
    expect(JSON.stringify([...t.w.fly.secrets.values()])).toContain(SECRET);
    for (const mark of [SECRET, TOKEN, OUTPUT_MARK]) expect(stored).not.toContain(mark);
  });

  it.each([
    ["bootstrap", "python3", "bootstrap_failed"], ["self-agent", "sh", "self_agent_failed"],
  ])("a failed %s stores no captured output, and the job ends in error with its row", async (_n, program, errorCode) => {
    const t = world();
    const ok = t.w.fly.execResult;
    t.w.fly.execResult = (cmd) => cmd[0] === program ? { exit_code: 1, stdout: OUTPUT_MARK, stderr: `${OUTPUT_MARK} ${SECRET}` } : ok(cmd);
    const p = await t.send("provision");
    expect(t.estate()).toMatchObject({ status: "error", attempts: MAX_ATTEMPTS });
    expect(t.estate()!.error).toContain(errorCode);
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error", code: errorCode })]);
    expect(JSON.stringify([t.estate(), t.r.auditRows(), t.w.posts])).not.toContain(OUTPUT_MARK);
    expect(loadEstate(t.r.db, EST)!.state).toBe("provision-failed");
  });

  it("a failed Fly call is traced as failed and its message is not kept", async () => {
    const t = world();
    t.w.fly.before = (m) => { if (m === "createVolume") throw new Error(OUTPUT_MARK); };
    const p = await t.send("provision");
    expect(jobTrace(t.r.db, p.jobId)!.calls.filter((c) => c.call === "createVolume").map((c) => c.ok)).toEqual(Array(6).fill(false));
    expect(t.estate()!.error).toBe("the Fly API refused or failed the request; retrying");
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error", code: "step_failed" })]);
    expect(JSON.stringify([t.estate(), t.r.auditRows()])).not.toContain(OUTPUT_MARK);
  });
});

describe("the signer statement (src/lib/signer.ts rule)", () => {
  const armedSigner = (t: ReturnType<typeof world>) =>
    t.w.fly.calls.filter((c) => c.m === "updateMachine").map((c) => c.args[2].env.FIELD_ATTEST_SIGNER);

  it("a grantor too long for the statement provisions under the estate's account reference, at most 200 characters", async () => {
    const t = world({}, (w) => { w.grantor = "a".repeat(150) + "@example.com"; });
    await t.send("provision");
    expect(t.estate()!.status).toBe("ready");
    const s = armedSigner(t);
    expect(s.length).toBeGreaterThan(0);
    for (const x of s) {
      expect(x).toBe(attestSigner("a".repeat(150) + "@example.com", signerAccountId(EST)));
      expect(x).toBe(`Force-Field estate key for account ${EST.slice(4, 16)} (provisioned by Spin State Labs — standing attestation)`);
      expect(x.length).toBeLessThanOrEqual(200);
    }
  });

  it("a stored record whose grantor is not safe text runs no step: no Fly call, no machine", async () => {
    const t = world();
    await t.send("provision", {}, { drive: false });
    const l = loadProvisioning(t.r.db, EST)!;
    l.e.grantor = "a\u2028b";
    saveProvisioning(t.r.db, l, new Date(t.w.ms));
    t.w.fly.calls = [];
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) { await advance(t.deps, EST); t.w.ms += 2 * 60_000; }
    expect(t.w.fly.calls.filter((c) => !["listMachines", "stopMachine", "waitMachine", "updateMachine"].includes(c.m))).toEqual([]);
    expect(t.w.fly.calls.filter((c) => c.m === "createMachine" || c.m === "createApp")).toEqual([]);
    expect(t.w.fly.machines.size).toBe(0);
    expect(t.estate()!.error ?? "").not.toContain("\u2028");
  });
});

describe("refusals: no Fly call, one row, one trace", () => {
  async function refused(expected: string, over: Parameters<typeof world>[0], setup: Parameters<typeof world>[1],
                         j = job("provision"), rec: any = record(), before?: (t: ReturnType<typeof world>) => void) {
    const t = world(over, setup);
    before?.(t);
    expect(await code(t.seam.accept(j, rec))).toBe(expected);
    expect(t.w.fly.calls).toEqual([]);
    expect(t.estate()).toBeUndefined();
    expect(t.jobRows(j.job_id)).toEqual([expect.objectContaining({ outcome: "refused", code: expected })]);
    expect(jobTrace(t.r.db, j.job_id)).toMatchObject({ outcome: "refused", code: expected, calls: [] });
    return t;
  }

  it.each(["team", "enterprise"])("%s is refused until C-W4-56", async (p) => {
    await refused("profile_not_enabled", {}, (w) => { w.profile = p; });
  });
  it.each(["defence-shield", "Sandbox", "gold"])("unknown profile %s", async (p) => {
    await refused("profile_unknown", {}, (w) => { w.profile = p; });
  });
  it.each([null, "", 3])("no profile: %j", async (p) => {
    await refused("profile_unset", {}, (w) => { w.profile = p; });
  });
  it("no inputs port, or one that throws", async () => {
    await refused("profile_unset", { inputs: undefined }, undefined);
    await refused("profile_unset", { inputs: { for: () => { throw new Error("x"); } } }, undefined);
  });
  it.each(["", "  ", 7])("no usable grantor: %j", async (g) => {
    await refused("grantor_unset", {}, (w) => { w.grantor = g; });
  });
  it.each(["a\nb", "a\u2028b", "a\u200bb", "a\ud800b", "a\u0085b", "x".repeat(255)])("unsafe grantor text: %j", async (g) => {
    await refused("grantor_unsafe", {}, (w) => { w.grantor = g; });
  });
  it("no record", async () => {
    await refused("record_missing", {}, undefined, job("provision"), null);
  });
  it("a record of another organisation", async () => {
    await refused("record_mismatch", {}, undefined, job("provision"), record({ organisation_id: ORG }));
  });
  it("no Fly configuration", async () => {
    await refused("fly_unconfigured", { config: null }, undefined);
  });
  it("no lease", async () => {
    await refused("lease_lost", {}, (w) => { w.leased = false; });
  });
  it("the organisation has another lifetime record", async () => {
    await refused("estate_exists", {}, undefined, job("provision"), record(),
      (t) => putEstate(t.r.db, estateFixture("est-other", ORG2), new Date(NOW * 1000)));
  });
  it("its own lifetime record is past provisioning", async () => {
    await refused("estate_exists", {}, undefined, job("provision"), record(),
      (t) => putEstate(t.r.db, estateFixture(EST, ORG2), new Date(NOW * 1000)));
  });
  it.each(["set-customer-key", "upgrade", "resume", "handoff"])("%s is not built", async (type) => {
    await refused("job_type_not_built", {}, undefined, job(type, { estate_id: "est-x" }));
  });
  it("through the queue: an upgrade is handed off, refused at the seam, and recorded", async () => {
    const t = world();
    await t.send("provision");
    const u = await t.send("upgrade");
    expect(u.res).toEqual({ outcome: "handoff_failed" });
    expect(t.jobRows(u.jobId)).toEqual([expect.objectContaining({ code: "job_type_not_built" })]);
  });
  it("a second provision for the organisation", async () => {
    const t = world();
    await t.send("provision");
    const n = t.w.fly.calls.length;
    const p = await t.send("provision");
    expect(p.res).toEqual({ outcome: "handoff_failed" });
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ code: "estate_exists" })]);
    expect(t.w.fly.calls).toHaveLength(n);
  });
  it("a second provision while the first is still open", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision"); // one step only: the estate stays in provisioning
    expect(t.estate()!.status).toBe("provisioning");
    expect(await code(t.seam.accept(job("provision"), record()))).toBe("estate_exists");
  });
  it("status for an estate the machine does not hold, or of another organisation", async () => {
    const t = world();
    expect(await code(t.seam.accept(job("status", { estate_id: "est-none" }), null))).toBe("estate_unknown");
    await t.send("provision");
    expect(await code(t.seam.accept(job("status", { organisation_id: ORG }), null))).toBe("estate_not_bound");
  });
  it("the same job handed over twice does nothing the second time", async () => {
    const t = world();
    const j = job("provision");
    await t.seam.accept(j, record());
    const rows = t.r.auditRows().length;
    await t.seam.accept(j, record());
    expect(t.r.auditRows()).toHaveLength(rows);
  });
});

describe("default off", () => {
  it("only the exact value \"on\" enables", () => {
    for (const v of [undefined, "", "ON", "true", "1", " on"]) expect(provisioningEnabled({ WORKER_PROVISIONING: v })).toBe(false);
    expect(provisioningEnabled({ WORKER_PROVISIONING: "on" })).toBe(true);
  });

  it("disabled: nothing is written, called or posted", async () => {
    const t = world({ enabled: false });
    const rows = t.r.auditRows().length;
    expect(await code(t.seam.accept(job("provision"), record()))).toBe("provisioning_off");
    expect(t.r.auditRows()).toHaveLength(rows);
    expect([t.w.fly.calls, t.w.gets, t.w.posts, t.estate()]).toEqual([[], [], [], undefined]);
  });

  it("disabled: an estate left open is not carried on", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    const n = t.w.fly.calls.length;
    const off = t.w.deps(t.r.db, { enabled: false });
    expect(await resume(off)).toEqual([]);
    expect(await advance(off, EST)).toBe("idle");
    expect(await drive(off, EST)).toBe("idle");
    expect(t.w.fly.calls).toHaveLength(n);
  });

  it("main.ts does not reference the machine", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("worker-service/src/main.ts", "utf8")).not.toMatch(/from "\.\/(provision|intake)/);
  });

  it("Fly configuration has no default image or organisation", () => {
    const env = { WORKER_FLY_ORG_SLUG: "o", WORKER_FLY_ESTATE_IMAGE: "i" };
    expect(loadFlyConfig(env)).toEqual({ org: "o", image: "i", region: "yyz", memory_mb: 2048 });
    for (const k of ["WORKER_FLY_ORG_SLUG", "WORKER_FLY_ESTATE_IMAGE"]) {
      for (const v of [undefined, "", "[placeholder]"]) expect(loadFlyConfig({ ...env, [k]: v })).toBeNull();
    }
  });
});

describe("resume after a crash at each step", () => {
  const AT: [string, string][] = [
    ["create_app", "createApp"], ["allocate_ips", "allocateIp"], ["create_volume", "createVolume"],
    ["set_base_secrets", "setSecrets"], ["create_machine", "createMachine"], ["wait_boot", "health"],
    ["bootstrap", "exec"], ["provision_sentinel", "exec"], ["provision_gateway", "exec"],
    ["provision_crosswalk", "exec"], ["arm", "updateMachine"], ["wait_armed", "health"],
  ];
  const cases = AT.flatMap(([step, m]) => (["before", "after"] as const).map((when) => [step, m, when] as const));

  it.each(cases)("%s (%s), crash %s the effect", async (step, m, when) => {
    const t = world();
    const c = crash();
    const here = () => t.estate()?.step === step;
    if (m === "health") t.w.healthHang = async () => { if (here()) await c.hang(); };
    else t.w.fly[when] = async (name) => { if (name === m && here()) await c.hang(); };
    void t.send("provision");
    await c.reached;
    expect(t.estate()).toMatchObject({ step, status: "provisioning" });
    t.w.healthHang = null;
    t.w.fly.before = t.w.fly.after = () => {};

    // A new process on the same store. The crashed step's lease still holds, then lapses.
    const next = t.w.deps(t.r.db, { sleep: async () => {}, budgetMs: 0 });
    expect(await advance(next, EST)).toBe("waiting");
    t.w.ms += 26_000;
    expect(await resume(t.w.deps(t.r.db))).toEqual([{ estate_id: EST, outcome: "done" }]);
    expect(t.estate()!.status).toBe("ready");
    expect(loadEstate(t.r.db, EST)!.state).toBe("running");
    expect([t.w.fly.apps.size, t.w.fly.volumes.get(APP)!.length, t.w.fly.machines.get(APP)!.length]).toEqual([1, 1, 1]);
    expect(t.w.fly.ips.get(APP)).toHaveLength(2);
    const rows = t.r.auditRows().filter((x) => x.kind === "provision_job");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body).outcome).toBe("ready");
  });

  it("crash after ready was saved: the lifetime record and the job are still completed", async () => {
    const t = world();
    const c = crash();
    const posts = t.deps.projection.post;
    t.deps.projection.post = async (p) => { if (p.estate.status === "ready") await c.hang(); await posts(p); };
    void t.send("provision");
    await c.reached;
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    await resume(t.w.deps(t.r.db));
    expect(loadEstate(t.r.db, EST)!.state).toBe("running");
    expect(t.r.auditRows().filter((x) => x.kind === "provision_job")).toHaveLength(1);
  });
});

describe("lease (ADR-0165 D5d)", () => {
  const EFFECTS: [string, string][] = [
    ["create_app", "createApp"], ["allocate_ips", "allocateIp"], ["create_volume", "createVolume"],
    ["set_base_secrets", "setSecrets"], ["create_machine", "createMachine"], ["bootstrap", "exec"], ["arm", "updateMachine"],
  ];

  /** Lease lost just as the step begins: the step's first effect must not be made. */
  async function loseAt(step: string, pass = 0) {
    const t = world();
    let held = 0;
    t.deps.lease = { guardAct: () => {
      if (!t.w.leased) throw new Error("gone");
      const e = t.estate();
      if (e?.step === step && e.lease_until && held++ >= pass) { t.w.leased = false; throw new Error("gone"); }
    } };
    await t.send("provision");
    return t;
  }

  it.each(EFFECTS)("lost at %s: no %s", async (step, m) => {
    const t = await loseAt(step);
    const clean = world();
    await clean.send("provision");
    const upTo = clean.w.fly.names().slice(0, t.w.fly.calls.length);
    expect(t.w.fly.names()).toEqual(upTo);
    expect(clean.w.fly.names()[t.w.fly.calls.length]).toMatch(new RegExp(`^(list|${m})`));
    expect(t.estate()).toMatchObject({ step, status: "provisioning", attempts: 0, lease_until: null });
    expect(t.r.auditRows().filter((x) => x.kind === "provision_job")).toEqual([]);
  });

  it("lost between a self-agent's exec and its secret: no secret is set", async () => {
    const t = await loseAt("provision_sentinel", 1);
    expect(t.w.fly.names().at(-1)).toBe("exec");
    expect(t.w.fly.secrets.get(APP)).not.toHaveProperty("FIELD_SENTINEL_SELF_TOKEN");
  });

  it.each(["wait_boot", "wait_armed"])("lost at %s: no health request", async (step) => {
    const t = await loseAt(step);
    const n = step === "wait_boot" ? 0 : 3;
    expect(t.w.gets).toHaveLength(n);
  });

  it("no lease: no projection is posted and nothing is carried on", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    const [posts, calls] = [t.w.posts.length, t.w.fly.calls.length];
    t.w.leased = false;
    expect(await advance(t.deps, EST)).toBe("lease_lost");
    expect(await resume(t.deps)).toEqual([]);
    expect(t.w.fly.calls).toHaveLength(calls);
    t.w.leased = true;
    const j = job("status");
    t.deps.db = t.r.db;
    await t.seam.accept(j, null);
    expect(t.w.posts).toHaveLength(posts + 1);
    t.w.leased = false;
    const j2 = job("status");
    await t.seam.accept(j2, null);
    expect(t.w.posts).toHaveLength(posts + 1);
    expect(jobTrace(t.r.db, j2.job_id)!.outcome).toBe("projection_failed");
  });

  it("lost after ready: the lifetime record is not moved until the lease is back", async () => {
    const t = world();
    const posts = t.deps.projection.post;
    t.deps.projection.post = async (p) => { await posts(p); if (p.estate.status === "ready") t.w.leased = false; };
    await t.send("provision");
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    t.w.leased = true;
    await resume(t.deps);
    expect(loadEstate(t.r.db, EST)!.state).toBe("running");
  });
});

describe("drivers, adoption and limits", () => {
  it("two drivers at create_machine make one machine", async () => {
    const t = world();
    let second: Promise<string> | null = null;
    t.w.fly.before = (m) => { if (m === "createMachine") second ??= advance(t.deps, EST); };
    await t.send("provision");
    expect(await second).toBe("waiting");
    expect(t.w.fly.machines.get(APP)).toHaveLength(1);
  });

  it("a driver whose record was written meanwhile drops its result", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    t.w.fly.after = (m) => {
      if (m !== "listIps") return;
      const other = loadProvisioning(t.r.db, EST)!;
      other.e.log.push({ at: "x", step: "other", note: "other driver" });
      saveProvisioning(t.r.db, other, new Date(t.w.ms));
    };
    expect(await advance(t.deps, EST)).toBe("waiting");
    expect(t.estate()).toMatchObject({ step: "allocate_ips" });
    expect(t.estate()!.log.at(-1)!.note).toBe("other driver");
  });

  it("a stale copy cannot be saved", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    const a = loadProvisioning(t.r.db, EST)!;
    saveProvisioning(t.r.db, loadProvisioning(t.r.db, EST)!, new Date(t.w.ms));
    expect(() => saveProvisioning(t.r.db, a, new Date(t.w.ms))).toThrow(StaleWrite);
  });

  it("an app on another network is not used", async () => {
    const t = world({}, (w) => { w.fly.apps.set(APP, "default"); });
    const p = await t.send("provision");
    expect(t.estate()).toMatchObject({ status: "error", step: "create_app" });
    expect(t.jobRows(p.jobId)[0]).toMatchObject({ code: "network_mismatch" });
    expect(t.w.fly.names().every((m) => m === "createApp")).toBe(true);
  });

  it.each([
    ["another organisation", { "ff-portal": "estate", profile: "individual", org: ORG }],
    ["another profile", { "ff-portal": "estate", profile: "sandbox", org: ORG2 }],
    ["nothing", undefined],
  ])("an existing machine tagged for %s is not adopted", async (_n, metadata) => {
    const t = world({}, (w) => { w.fly.machines.set(APP, [{ id: "m_old", name: "estate", config: { image: "x", metadata } as any }]); });
    const p = await t.send("provision");
    expect(t.estate()).toMatchObject({ status: "error", step: "create_machine", machine_id: null });
    expect(t.jobRows(p.jobId)[0]).toMatchObject({ code: "metadata_mismatch" });
    expect(t.w.fly.names()).not.toContain("updateMachine");
  });

  it.each([["boot_timeout", "booted"], ["arm_timeout", "armedUp"]] as const)("%s after MAX_POLLS per attempt", async (errorCode, flag) => {
    const t = world({ budgetMs: 10 ** 9 }, (w) => { w[flag] = false; });
    const p = await t.send("provision");
    expect(t.jobRows(p.jobId)[0]).toMatchObject({ outcome: "error", code: errorCode });
    expect(jobTrace(t.r.db, p.jobId)!.calls.filter((c) => c.call === "health").length).toBeGreaterThanOrEqual(MAX_ATTEMPTS * (MAX_POLLS + 1));
  });

  it("a ledger key other than the bootstrap one never reaches ready", async () => {
    const t = world({}, (w) => { w.fingerprint = "other"; });
    const p = await t.send("provision");
    expect(t.jobRows(p.jobId)[0]).toMatchObject({ code: "fingerprint_mismatch" });
    expect(t.estate()!.status).toBe("error");
  });

  it("a lifecycle record that left provisioning stops the machine steps", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    putEstate(t.r.db, { ...loadEstate(t.r.db, EST)!, state: "stopped", stop_reason: "expired" }, new Date(t.w.ms));
    const n = t.w.fly.calls.length;
    t.w.ms += 26_000;
    expect(await advance(t.deps, EST)).toBe("idle");
    expect(t.w.fly.calls).toHaveLength(n);
  });

  it("a removing record seen during provisioning stops the estate at ready (row 2b)", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    putEstate(t.r.db, { ...loadEstate(t.r.db, EST)!, pending_stop_reason: "failed_renewal" }, new Date(t.w.ms));
    t.w.ms += 26_000;
    t.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("down"); };
    await resume(t.w.deps(t.r.db));
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning"); // never "running" with a stop owed
    t.w.fly.before = () => {};
    await resume(t.w.deps(t.r.db));
    expect(loadEstate(t.r.db, EST)).toMatchObject({ state: "stopped", stop_reason: "failed_renewal" });
    expect(t.w.fly.machines.get(APP)![0]!.state).toBe("stopped");
    expect(t.r.auditRows().filter((x) => x.kind === "provision_job")).toHaveLength(1);
  });
});

describe("a stop owed at ready (T3 row 2b) takes the lifetime stop", () => {
  const HOURS = 3_600_000;
  /** One step taken, then a removing record is noted on the lifetime record. */
  async function owed(reason: "failed_renewal" | "dispute" = "failed_renewal") {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    putEstate(t.r.db, { ...loadEstate(t.r.db, EST)!, pending_stop_reason: reason }, new Date(t.w.ms));
    t.w.ms += 26_000;
    const go = () => resume(t.w.deps(t.r.db));
    const machine = () => t.w.fly.machines.get(APP)![0]!;
    const autostart = () => (machine().config.services ?? []).map((s: any) => s.autostart);
    const open = () => expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    const jobs = () => t.r.auditRows().filter((x) => x.kind === "provision_job");
    return { t, go, machine, autostart, open, jobs };
  }

  it("stops the machine durably, makes add-ons dormant, sets the gateway answer and asks for the notice", async () => {
    const s = await owed();
    await s.go();
    expect(s.machine().state).toBe("stopped");
    expect(s.autostart()).toEqual([false]);
    s.t.w.fly.wake(APP);
    expect(s.machine().state).toBe("stopped");
    expect(s.t.w.stopped).toEqual([
      ["addonsDormant", EST], ["gatewayAnswer", { answer: "stopped", reason: "failed_renewal" }], ["notice", "stop"],
    ]);
    const life = loadEstate(s.t.r.db, EST)!;
    expect(life).toMatchObject({
      state: "stopped", stop_reason: "failed_renewal", notice_stop_sent_at: expect.any(Number),
      notice_stop_accepted: { request_id: life.notice_stop_request_id },
    });
    // Row 2b sends no ready confirmation (expiry.ts markReady), so none is owed: the field stays unset.
    expect(life.ready_asserted).toBeUndefined();
    expect(s.jobs()).toHaveLength(1);
  });

  it("a machine already stopped gets autostart off without being launched", async () => {
    const s = await owed();
    await s.go();
    // As found after a crash between the stop and the record write, with the autostart write lost.
    for (const c of s.machine().config.services!) c.autostart = true;
    putEstate(s.t.r.db, { ...loadEstate(s.t.r.db, EST)!, state: "provisioning", pending_stop_reason: "failed_renewal" }, new Date(s.t.w.ms));
    const n = s.t.w.fly.calls.length;
    await s.go();
    const calls = s.t.w.fly.calls.slice(n);
    expect(calls.find((c) => c.m === "updateMachine")!.args[3]).toEqual({ skipLaunch: true });
    expect(calls.map((c) => c.m)).not.toContain("stopMachine");
    expect([s.machine().state, s.autostart()]).toEqual(["stopped", [false]]);
  });

  it.each([
    ["autostart is still on at read-back", (s: any) => { s.t.w.fly.after = (m: string) => {
      if (m === "updateMachine") for (const c of s.machine().config.services) c.autostart = true; }; }],
    ["the wait for stopped times out", (s: any) => { const w = s.t.w.fly.waitMachine.bind(s.t.w.fly);
      s.t.w.fly.waitMachine = async (...a: any[]) => { await (w as any)(...a); return false; }; }],
    ["a second read shows it running again", (s: any) => { let reads: number | null = null; s.t.w.fly.before = (m: string) => {
      // Reads after the wait are the read-back: it agrees once, then the machine is up again.
      if (m === "waitMachine") reads = 0;
      if (m === "listMachines" && reads !== null && ++reads === 2) s.machine().state = "started"; }; }],
    // The wait is answered "stopped", so only the unreadable machine can refuse.
    ["the machine is not listed", (s: any) => { s.t.w.fly.listMachines = async () => []; s.t.w.fly.waitMachine = async () => true; }],
    ["a stop effect fails", (s: any) => { s.t.w.onStopEffect = (n: string) => { if (n === "gatewayAnswer") throw new Error("down"); }; }],
  ])("not recorded as done when %s", async (_n, break_) => {
    const s = await owed();
    break_(s);
    await s.go();
    s.open();
    expect(s.jobs()).toEqual([]);
    expect(s.t.w.alerts.some((a) => a.startsWith(`effect failed for ${EST}`))).toBe(true);
  });

  it("without the stop-effects port the machine is still stopped and nothing is recorded", async () => {
    const s = await owed();
    await resume(s.t.w.deps(s.t.r.db, { stopEffects: undefined }));
    expect([s.machine().state, s.autostart()]).toEqual(["stopped", [false]]);
    s.open();
  });

  it("a dispute recorded while the stop is in flight is not overwritten", async () => {
    const s = await owed();
    s.t.w.fly.before = (m) => {
      if (m !== "stopMachine") return;
      const e = loadEstate(s.t.r.db, EST)!;
      putEstate(s.t.r.db, { ...e, pending_stop_reason: "dispute",
        record: { sequence: 6, issued_at: NOW, status: "hold", expires_at: null } }, new Date(s.t.w.ms));
    };
    await s.go();
    expect(loadEstate(s.t.r.db, EST)).toMatchObject({ state: "provisioning", pending_stop_reason: "dispute", record: { sequence: 6 } });
    expect(s.jobs()).toEqual([]);
    s.t.w.fly.before = () => {};
    await s.go();
    expect(loadEstate(s.t.r.db, EST)).toMatchObject({
      state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null, record: { sequence: 6 },
    });
  });

  it("the lease lost during the stop: nothing is recorded until it is back", async () => {
    const s = await owed();
    s.t.w.onStopEffect = (n) => { if (n === "notice") s.t.w.leased = false; };
    await s.go();
    s.open();
    s.t.w.leased = true;
    s.t.w.onStopEffect = () => {};
    s.t.w.ms += HOURS;
    await s.go();
    expect(loadEstate(s.t.r.db, EST)!.state).toBe("stopped");
  });
});

/** The expiry sweeper (C-W4-27) over the worker store, with its outside ports faked. */
function sweeperOver(t: ReturnType<typeof world>) {
  const asserted: string[] = [];
  const alerts: string[] = [];
  const clock = { wall: Math.floor(t.w.ms / 1000), boot: 1000 };
  const ports: ExpiryPorts = {
    effects: () => fakePorts(),
    notice: async () => { throw new Error("no notice expected"); },
    assertReady: async (e) => { asserted.push(e.estate_id); return { assertion_id: "[fixture]-assertion", accepted_at: "[fixture]-at" }; },
    paidState: async () => "not_upgraded",
    trustedTime: async () => clock.wall,
    guardAct: () => { if (!t.w.leased) throw new Error("no lease"); },
    alert: (c) => { alerts.push(c); },
    newRequestId: () => "[fixture]-request",
  };
  const sweeper = new ExpirySweeper({
    db: t.r.db, ports, wall: { nowEpochS: () => clock.wall }, boot: { nowS: () => clock.boot },
    config: { intervalS: 300, skewToleranceS: 5 },
  });
  const sweeps = async (n: number) => { for (let i = 0; i < n; i++) { await sweeper.sweep(); clock.wall += 300; clock.boot += 300; } };
  const transitions = (event: string) => t.r.auditRows()
    .filter((x) => x.kind === "lifetime_transition" && JSON.parse(x.body).event === event);
  return { asserted, alerts, sweeps, transitions };
}

describe("ready confirmation of a worker-provisioned estate (row 2)", () => {
  it("a Sandbox provisioned here is confirmed exactly once across several sweeps", async () => {
    const t = world({}, (w) => { w.profile = "sandbox"; });
    await t.send("provision");
    expect(loadEstate(t.r.db, EST)).toMatchObject({ state: "running", ready_asserted: null });
    const s = sweeperOver(t);
    await s.sweeps(4);
    expect(s.asserted).toEqual([EST]);
    expect(s.transitions("ready_asserted")).toHaveLength(1);
    expect(loadEstate(t.r.db, EST)!.ready_asserted).toEqual({ assertion_id: "[fixture]-assertion", accepted_at: "[fixture]-at" });
    expect(s.alerts).toEqual([]);
  });
});

describe("a final provisioning failure (T3 row 3)", () => {
  /** Bootstrap always fails: the machine exists by then. */
  const atBootstrap = (over: Parameters<typeof world>[0] = {}) => {
    const t = world(over, (w) => { w.profile = "sandbox"; });
    const ok = t.w.fly.execResult;
    t.w.fly.execResult = (cmd) => cmd[0] === "python3" ? { exit_code: 1, stdout: "", stderr: "" } : ok(cmd);
    return t;
  };
  const machine = (t: ReturnType<typeof world>) => t.w.fly.machines.get(APP)![0]!;
  const autostart = (t: ReturnType<typeof world>) => (machine(t).config.services ?? []).map((x: any) => x.autostart);

  it("stops the machine durably, then marks provision-failed, then closes the job", async () => {
    const t = atBootstrap();
    const seen: string[] = [];
    t.w.fly.before = (m) => { if (m === "stopMachine") seen.push(loadEstate(t.r.db, EST)!.state); };
    const p = await t.send("provision");
    expect(seen).toEqual(["provisioning"]); // not marked before the stop
    expect([machine(t).state, autostart(t)]).toEqual(["stopped", [false]]);
    expect(loadEstate(t.r.db, EST)).toMatchObject({ state: "provision-failed", ready_at: null, expires_at: null });
    const kinds = t.r.auditRows().map((x) => x.kind === "lifetime_transition" ? JSON.parse(x.body).event : x.kind)
      .filter((k) => k === "provision_failed" || k === "provision_job");
    expect(kinds).toEqual(["provision_failed", "provision_job"]);
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error", code: "bootstrap_failed" })]);
    const n = t.w.fly.calls.length;
    await t.resume();
    expect(t.w.fly.calls).toHaveLength(n); // done: nothing more is called
    expect(t.jobRows(p.jobId)).toHaveLength(1);
  });

  it("a failed stop alerts, keeps provisioning and the job open, and the next settle retries it", async () => {
    const t = atBootstrap();
    t.w.fly.before = (m) => { if (m === "stopMachine") throw new Error("down"); };
    const p = await t.send("provision");
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    expect(t.jobRows(p.jobId)).toEqual([]);
    expect(t.w.alerts.filter((a) => a.startsWith("provision_failed_stop_failed"))).toHaveLength(1);
    t.w.fly.before = () => {};
    await t.resume();
    expect(machine(t).state).toBe("stopped");
    expect(loadEstate(t.r.db, EST)!.state).toBe("provision-failed");
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error", code: "bootstrap_failed" })]);
  });

  it("a lease lost during the stop makes no further call and no alert; marked once it is back", async () => {
    const t = atBootstrap();
    t.w.fly.after = (m) => { if (m === "stopMachine") t.w.leased = false; };
    const p = await t.send("provision");
    const names = t.w.fly.names();
    expect(names.slice(names.lastIndexOf("stopMachine") + 1)).toEqual([]);
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    expect(t.jobRows(p.jobId)).toEqual([]);
    expect(t.w.alerts.some((a) => a.startsWith("provision_failed_"))).toBe(false);
    t.w.fly.after = () => {};
    t.w.leased = true;
    await t.resume();
    expect(loadEstate(t.r.db, EST)!.state).toBe("provision-failed");
    expect(t.jobRows(p.jobId)).toHaveLength(1);
  });

  it("no machine yet: no stop call, marked provision-failed", async () => {
    const t = world();
    t.w.fly.before = (m) => { if (m === "createVolume") throw new Error("down"); };
    const p = await t.send("provision");
    expect(t.w.fly.names().filter((m) => ["listMachines", "updateMachine", "stopMachine", "waitMachine"].includes(m))).toEqual([]);
    expect(loadEstate(t.r.db, EST)!.state).toBe("provision-failed");
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error" })]);
  });

  it("an automatic retry pending: stays provisioning, no stop, job open", async () => {
    const t = atBootstrap({ paid: async () => true });
    const p = await t.send("provision");
    expect(t.estate()).toMatchObject({ status: "error", provision_retry: { next_retry_at: expect.any(String) } });
    expect(t.w.fly.names()).not.toContain("stopMachine");
    expect(machine(t).state).toBe("started");
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    expect(t.jobRows(p.jobId)).toEqual([]);
  });

  it("never starts the Sandbox clock: no expiry, no ready confirmation, nothing done by the sweeper", async () => {
    const t = atBootstrap();
    await t.send("provision");
    expect(loadEstate(t.r.db, EST)).toMatchObject({ state: "provision-failed", ready_at: null, expires_at: null });
    const s = sweeperOver(t);
    const before = JSON.stringify(loadEstate(t.r.db, EST));
    await s.sweeps(3);
    expect(s.asserted).toEqual([]);
    expect(JSON.stringify(loadEstate(t.r.db, EST))).toBe(before);
  });
});

describe("accept records the job; resume drives it", () => {
  it("accept makes no step call, and resume then completes the estate", async () => {
    const t = world();
    const p = await t.send("provision", {}, { drive: false });
    expect(p.res).toEqual({ outcome: "accepted" });
    expect([t.w.fly.calls, t.w.gets]).toEqual([[], []]);
    expect(t.estate()).toMatchObject({ status: "provisioning", step: "create_app" });
    expect(loadEstate(t.r.db, EST)!.state).toBe("provisioning");
    expect(jobTrace(t.r.db, p.jobId)!.outcome).toBeNull();
    expect(t.w.posts).toHaveLength(1);
    expect(await t.resume()).toEqual([{ estate_id: EST, outcome: "done" }]);
    expect(t.estate()!.status).toBe("ready");
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "ready" })]);
  });
});

describe("the job is closed only at a terminal end", () => {
  const HOUR = 3_600_000;
  async function failing() {
    const t = world({ paid: async () => true });
    let broken = true;
    t.w.fly.before = (m) => { if (broken && m === "createApp") throw new Error("down"); };
    const p = await t.send("provision");
    expect(t.estate()!.status).toBe("error");
    await t.resume();
    expect(t.jobRows(p.jobId)).toEqual([]);
    expect(jobTrace(t.r.db, p.jobId)!.outcome).toBeNull();
    return { t, p, repair: () => { broken = false; } };
  }

  it("a successful automatic retry: one row, ready", async () => {
    const { t, p, repair } = await failing();
    repair();
    t.w.ms += HOUR;
    await t.resume();
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "ready", code: null })]);
    expect(jobTrace(t.r.db, p.jobId)!.outcome).toBe("ready");
  });

  it("retries exhausted: one row, error", async () => {
    const { t, p } = await failing();
    for (const hours of [1, 2]) { t.w.ms += hours * HOUR; await t.resume(); expect(t.jobRows(p.jobId)).toEqual([]); }
    t.w.ms += 4 * HOUR;
    await t.resume();
    await t.resume();
    expect(t.jobRows(p.jobId)).toEqual([expect.objectContaining({ outcome: "error", code: "step_failed" })]);
  });
});

describe("automatic retry of a failed provisioning (as the source)", () => {
  async function failedEstate(paid?: (org: string) => Promise<boolean>) {
    const t = world({ paid });
    let broken = true;
    t.w.fly.before = (m) => { if (broken && m === "createApp") throw new Error("down"); };
    await t.send("provision");
    expect(t.estate()!.status).toBe("error");
    return { t, repair: () => { broken = false; } };
  }
  const HOUR = 3_600_000;

  it("waits for the backoff, then carries on while the record still grants", async () => {
    const { t, repair } = await failedEstate(async () => true);
    repair();
    const n = t.w.fly.calls.length;
    t.w.ms += HOUR - 60_000;
    await t.resume();
    expect(t.w.fly.calls).toHaveLength(n);
    t.w.ms += 60_000;
    await t.resume();
    expect(t.estate()).toMatchObject({ status: "ready", provision_retry: null });
    expect(loadEstate(t.r.db, EST)!.state).toBe("running");
  });

  it.each([
    ["no paid port", undefined], ["not paid", async () => false], ["paid check fails", async () => { throw new Error("x"); }],
  ])("%s: no retry", async (_n, paid) => {
    const { t, repair } = await failedEstate(paid as any);
    repair();
    const n = t.w.fly.calls.length;
    t.w.ms += 10 * HOUR;
    await t.resume();
    expect(t.w.fly.calls).toHaveLength(n);
  });

  it("stops after three automatic retries (1 h, 2 h, 4 h)", async () => {
    const { t } = await failedEstate(async () => true);
    for (const hours of [1, 2, 4, 100, 100]) { t.w.ms += hours * HOUR; await t.resume(); }
    expect(t.estate()).toMatchObject({ status: "error", provision_retry: { count: 3, next_retry_at: null } });
    expect(t.w.fly.calls).toHaveLength(4 * MAX_ATTEMPTS);
  });
});

describe("repeat safety and the projection", () => {
  it("advance without the lease writes nothing", async () => {
    const t = world({ budgetMs: 1 });
    await t.send("provision");
    t.w.ms += 26_000;
    const before = [t.estate(), t.r.auditRows().length];
    t.w.leased = false;
    expect(await advance(t.deps, EST)).toBe("lease_lost");
    expect([t.estate(), t.r.auditRows().length]).toEqual(before);
  });

  it("resuming a finished estate again adds no second job row", async () => {
    const t = world();
    const p = await t.send("provision");
    await t.resume();
    await t.resume();
    expect(t.jobRows(p.jobId)).toHaveLength(1);
  });

  it("a creation cut off after the lifetime record is carried on by the next job", async () => {
    const t = world();
    putEstate(t.r.db, { ...estateFixture(EST, ORG2), state: "provisioning" }, new Date(NOW * 1000));
    await t.send("provision");
    expect(t.estate()!.status).toBe("ready");
  });

  it("posts carry the epoch, a strictly rising store sequence and the status, without the grantor", async () => {
    const t = world();
    t.r.db.prepare("INSERT INTO meta (k, v) VALUES ('lease_epoch', '7')").run();
    await t.send("provision");
    await t.send("status");
    const seqs = t.w.posts.map((p) => p.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
    expect(t.w.posts.every((p) => p.epoch === 7)).toBe(true);
    expect(t.w.posts[0]!.estate).toMatchObject({ status: "provisioning", step: "create_app" });
    expect(t.w.posts.at(-1)!.estate).toMatchObject({ estate_id: EST, organisation_id: ORG2, profile: "individual", status: "ready", step: "done", steps: [...STEPS] });
    expect(JSON.stringify(t.w.posts)).not.toContain("[fixture]-grantor");
  });

  it("a failing projection does not stop provisioning", async () => {
    const t = world({ projection: { post: async () => { throw new Error("console down"); } } });
    const p = await t.send("provision");
    expect(p.res).toEqual({ outcome: "accepted" });
    expect(t.estate()!.status).toBe("ready");
    expect(t.w.alerts).toContain(`projection failed for ${EST}`);
  });
});

describe("store", () => {
  it("a version-3 store gains the provisioning tables in place (additive)", () => {
    const t = world();
    t.r.db.exec("DROP TABLE provision_estates; DROP TABLE provision_jobs; DROP TABLE provision_calls; UPDATE meta SET v='3' WHERE k='schema_version'");
    const rows = t.r.auditRows().length;
    t.r.db.close();
    const db = openStore(t.r.path);
    expect(db.prepare("SELECT v FROM meta WHERE k='schema_version'").get()?.v).toBe("4");
    expect(loadProvisioning(db, EST)).toBeNull();
    expect(verifyAudit(db).seq).toBe(rows);
    db.close();
  });
});
