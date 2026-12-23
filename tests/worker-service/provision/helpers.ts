// Fakes for the provisioning machine (C-W4-52). No network: Fly, the estate's health routes, the Console projection,
// the writer lease and the clock are all in memory. Every value is a [fixture].
import { pollOnce } from "../../../worker-service/src/intake/intake.ts";
import { drive, resume, type MachineDeps } from "../../../worker-service/src/provision/machine.ts";
import { provisioningSeam } from "../../../worker-service/src/provision/seam.ts";
import type { FlyPort, Projection } from "../../../worker-service/src/provision/ports.ts";
import type { MachineConfig } from "../../../worker-service/src/provision/steps.ts";
import { loadProvisioning } from "../../../worker-service/src/provision/persist.ts";
import { newEstateId } from "../../../worker-service/src/provision/steps.ts";
import { NOW, claims, jws, rig, wire } from "../intake/helpers.ts";

export const ORG2 = "org-0002";
export const EST = newEstateId(ORG2);
export const SECRET = "[fixture]-estate-shared-secret-value";
export const TOKEN = "[fixture]-self-token-id";
export const OUTPUT_MARK = "[fixture]-captured-output";

export const BOOTSTRAP_OUT = {
  keys: { "ledger-anchor": { pub: "PUB-A", fingerprint: "fa" }, "ledger-sign": { pub: "PUB-S", fingerprint: "fs" } },
  manifests: ["a", "b", "c"], roster_rows: 1, customer_row: false, owners: 2,
};

export class FakeFly implements FlyPort {
  calls: { m: string; args: any[] }[] = [];
  apps = new Map<string, string>(); // name -> network
  ips = new Map<string, { address: string; type: string }[]>();
  volumes = new Map<string, { id: string; name: string }[]>();
  machines = new Map<string, { id: string; name: string; config: MachineConfig; state?: string }[]>();
  secrets = new Map<string, Record<string, string>>();
  /** Runs before the effect, and after it: throw to fail, never resolve to crash. */
  before: (m: string, args: any[]) => Promise<void> | void = () => {};
  after: (m: string, args: any[]) => Promise<void> | void = () => {};
  execResult: (cmd: string[]) => { exit_code: number; stdout: string; stderr: string } = (cmd) =>
    cmd[0] === "python3" && cmd.length === 4 // bootstrap; a token mint carries a secret and an agent id
      ? { exit_code: 0, stdout: `${OUTPUT_MARK}\n${JSON.stringify(BOOTSTRAP_OUT)}\n`, stderr: "" }
      : { exit_code: 0, stdout: `${OUTPUT_MARK}\n${JSON.stringify({ token_id: `${TOKEN}-${cmd[4]}` })}\n`, stderr: "" };

  private async run<T>(m: string, args: any[], effect: () => T): Promise<T> {
    this.calls.push({ m, args });
    await this.before(m, args);
    const out = effect();
    await this.after(m, args);
    return out;
  }
  names(): string[] { return this.calls.map((c) => c.m); }
  createApp(app: string, network: string) {
    return this.run("createApp", [app, network], () => {
      if (!this.apps.has(app)) this.apps.set(app, network);
      return { network: this.apps.get(app)! };
    });
  }
  listIps(app: string) { return this.run("listIps", [app], () => [...(this.ips.get(app) ?? [])]); }
  allocateIp(app: string, type: "shared_v4" | "v6") {
    return this.run("allocateIp", [app, type], () => {
      const address = type === "v6" ? "2001:db8::1" : "192.0.2.1";
      this.ips.set(app, [...(this.ips.get(app) ?? []), { address, type }]);
      return address;
    });
  }
  listVolumes(app: string) { return this.run("listVolumes", [app], () => [...(this.volumes.get(app) ?? [])]); }
  createVolume(app: string, name: string, gb: number) {
    return this.run("createVolume", [app, name, gb], () => {
      const v = { id: `vol_${(this.volumes.get(app)?.length ?? 0) + 1}`, name };
      this.volumes.set(app, [...(this.volumes.get(app) ?? []), v]);
      return { id: v.id };
    });
  }
  setSecrets(app: string, s: Record<string, string>) {
    return this.run("setSecrets", [app, s], () => { this.secrets.set(app, { ...this.secrets.get(app), ...s }); });
  }
  listMachines(app: string) { return this.run("listMachines", [app], () => structuredClone(this.machines.get(app) ?? [])); }
  createMachine(app: string, name: string, config: MachineConfig) {
    return this.run("createMachine", [app, name, config], () => {
      const m = { id: `m_${(this.machines.get(app)?.length ?? 0) + 1}`, name, state: "started", config: structuredClone(config) };
      this.machines.set(app, [...(this.machines.get(app) ?? []), m]);
      return { id: m.id };
    });
  }
  private one(app: string, id: string) { return this.machines.get(app)!.find((m) => m.id === id)!; }
  /** Fly accepting a write it does not (yet) show. */
  updateIgnored = false;
  startIgnored = false;
  updateMachine(app: string, id: string, config: MachineConfig, opts?: { skipLaunch?: boolean }) {
    return this.run("updateMachine", opts ? [app, id, config, opts] : [app, id, config], () => {
      const m = this.one(app, id);
      if (this.updateIgnored) return;
      m.config = structuredClone(config);
      if (!opts?.skipLaunch) m.state = "started"; // a config write launches the machine
    });
  }
  stopMachine(app: string, id: string) {
    return this.run("stopMachine", [app, id], () => { this.one(app, id).state = "stopped"; });
  }
  startMachine(app: string, id: string) {
    return this.run("startMachine", [app, id], () => { if (!this.startIgnored) this.one(app, id).state = "started"; });
  }
  waitMachine(app: string, id: string, state: "started" | "stopped", timeoutS: number) {
    return this.run("waitMachine", [app, id, state, timeoutS], () => this.one(app, id).state === state);
  }
  /** An inbound request: the proxy starts a stopped machine when a service has autostart on. */
  wake(app: string) {
    for (const m of this.machines.get(app) ?? []) {
      if ((m.config.services ?? []).some((s: any) => s.autostart !== false)) m.state = "started";
    }
  }
  exec(app: string, id: string, cmd: string[], timeoutS: number) {
    return this.run("exec", [app, id, cmd, timeoutS], () => this.execResult(cmd));
  }
}

export class World {
  fly = new FakeFly();
  ms = NOW * 1000;
  leased = true;
  posts: Projection[] = [];
  alerts: string[] = [];
  gets: string[] = [];
  profile: unknown = "individual";
  grantor: unknown = "[fixture]-grantor";
  booted = true;
  armedUp = true;
  fingerprint = "fs";
  healthHang: ((url: string) => Promise<void>) | null = null;
  /** The stop effects outside Fly (dormant add-ons, gateway answer, stop notice), as they were asked for. */
  stopped: any[] = [];
  onStopEffect: (name: string) => void = () => {};
  private effect(name: string, detail: unknown) { this.onStopEffect(name); this.stopped.push([name, detail]); }

  fetch = async (url: string): Promise<Response> => {
    this.gets.push(url);
    await this.healthHang?.(url);
    const u = new URL(url);
    const app = u.hostname.split(".")[0]!;
    const env = this.fly.machines.get(app)?.[0]?.config.env;
    const armed = env?.FIELD_LEDGER_REQUIRE_SIGNING === "1" && this.armedUp;
    if (!env || !this.booted) return new Response("", { status: 503 });
    const body = u.pathname === "/ledger/health"
      ? { signing: armed ? "on" : "off", require_signing: armed, appendable: true, build_sha: "b1", key_fingerprint: this.fingerprint }
      : u.pathname === "/gateway/health" ? { enforce: armed, tool_check: armed }
      : u.pathname === "/attest/health" ? { signing: armed ? "on" : "off" } : { ok: true };
    return new Response(JSON.stringify(body), { status: 200 });
  };

  deps(db: MachineDeps["db"], over: Partial<MachineDeps> = {}): MachineDeps {
    return {
      enabled: true, db, lease: { guardAct: () => { if (!this.leased) throw new Error("no lease"); } }, fly: this.fly,
      fetch: this.fetch, config: { org: "[fixture]-fly-org", image: "[fixture]-image", region: "yyz", memory_mb: 2048 },
      secrets: { estateSecret: () => SECRET },
      projection: { post: async (p) => { this.posts.push(structuredClone(p)); } },
      inputs: { for: () => (this.profile === null ? null : { profile: this.profile as string, grantor: this.grantor as string }) },
      stopEffects: (estate) => ({
        addonsDormant: async () => { this.effect("addonsDormant", estate.estate_id); },
        setGatewayAnswer: async (a) => { this.effect("gatewayAnswer", a); },
        // The mail sender's accepted record for exactly this request (lifetime/types.ts NoticeAccepted).
        requestNotice: async (n, _estate, r) => {
          this.effect("notice", n);
          return { notice_id: "[fixture]-notice", request_id: r.requestId, template_id: r.templateId ?? "[fixture]-stop",
            recipients: 1, accepted_at: "[fixture]-accepted-at" };
        },
      }),
      nowMs: () => this.ms, sleep: async (ms) => { this.ms += ms; }, alert: (m) => { this.alerts.push(m); },
      ...over,
    };
  }
}

/** The C-W4-51 intake with the machine behind its seam. */
export function world(over: Partial<MachineDeps> = {}, setup?: (w: World) => void) {
  const w = new World();
  setup?.(w);
  const r = rig();
  r.feed.set(ORG2, wire({ organisation_id: ORG2 }));
  const deps = w.deps(r.db, over);
  const seam = provisioningSeam(deps);
  r.deps.seam = seam;
  // Intake only records an accepted provision; unless `drive` is off it is then driven, as the worker loop would.
  const send = async (type: string, extra: Record<string, unknown> = {}, opts: { drive?: boolean } = {}) => {
    const c = claims(type, { organisation_id: ORG2, ...(type === "provision" ? {} : { estate_id: EST }), ...extra });
    const res = await r.send(jws(c));
    if (opts.drive !== false && type === "provision" && res.outcome === "accepted") await drive(deps, EST);
    return { res, jobId: String(c.job_id) };
  };
  const estate = () => loadProvisioning(r.db, EST)?.e;
  const jobRows = (jobId: string) => r.auditRows().filter((x) => x.kind === "provision_job")
    .map((x) => JSON.parse(x.body)).filter((b) => b.job_id === jobId);
  return { w, r, deps, seam, send, estate, jobRows, resume: () => resume(deps), intake: () => pollOnce(r.deps) };
}
