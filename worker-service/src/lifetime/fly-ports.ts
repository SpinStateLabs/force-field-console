// The machine ports of the lifetime executor over FlyPort (C-W4-53). Nothing here creates or removes anything: the
// app, volume and machine are the ones the provisioning row names. Every Fly call goes through the provisioning
// machine's writer-lease guard and trace (tracedFly), which also keeps a Fly error's text out of alerts. No adapter
// for FlyPort exists and nothing wires this into main.ts.

import type { DatabaseSync } from "../db";
import { leaseHeld, tracedFly } from "../provision/machine.ts";
import { loadProvisioning, saveProvisioning, type Provisioning } from "../provision/persist.ts";
import type { FlyPort, SecretPort, StopEffectsPort } from "../provision/ports.ts";
import { READBACK, WAIT_S, quiesce } from "../provision/quiesce.ts";
import {
  HEALTH_FETCH_MS, MAX_POLLS, RENEW_PY, SELF_AGENTS, armedPosture, attestSigner, estateMachineConfig, estateMetadata,
  estateOrigin, healthJson, lastJsonLine, signerAccountId, type FetchLike, type FlyConfig, type MachineConfig,
} from "../provision/steps.ts";
import type { Ports } from "./apply.ts";
import { PORT_TIMEOUT_MS } from "./bounded.ts";
import type { EstateRecord } from "./types.ts";

/** The provisioning driver's wait between health polls (src/lib/worker.ts); MAX_POLLS of them is the bound. */
export const POLL_MS = 5000;
/** Fly's own limit on one token-mint exec, in seconds. */
export const MINT_EXEC_S = 25;

const READBACK_MS = READBACK.tries * READBACK.delayMs;
const WAIT_STARTED_MS = WAIT_S * 1000 + READBACK_MS;
const POLLS_MS = MAX_POLLS * (POLL_MS + HEALTH_FETCH_MS); // each look's reads run together, each within HEALTH_FETCH_MS
/** Each start-side port's worst case from the constants it runs on, plus one ordinary port bound as margin for the Fly
 *  calls, which have no limit of their own here. The reconciler gives each call this long (bounded.ts boundOf); with the
 *  sweep's 30 s bound a real resume (MAX_POLLS polls) could never finish. Worst case for one resume, all three: about
 *  36 minutes, during which the sweep lock is held; finite. */
export const FLY_PORT_BOUNDS_MS = {
  startMachine: READBACK_MS + WAIT_STARTED_MS + POLLS_MS + PORT_TIMEOUT_MS,
  remintSelfAgentTokens: SELF_AGENTS.length * MINT_EXEC_S * 1000 + WAIT_STARTED_MS + PORT_TIMEOUT_MS,
  waitHealthy: POLLS_MS + PORT_TIMEOUT_MS,
} as const;

export interface FlyPortsDeps {
  db: DatabaseSync;
  /** The same writer lease the reconciler holds (ReconcileDeps.lease). */
  lease: { guardAct(): void };
  fly: FlyPort;
  fetch: FetchLike;
  /** Null: nothing is started (a stop needs no config). */
  config: FlyConfig | null;
  secrets: SecretPort;
  stopEffects: StopEffectsPort;
  /** The export bundle is C-W4-28's. */
  runExportJob(estate: EstateRecord): Promise<void>;
  nowMs(): number;
  sleep(ms: number): Promise<void>;
  alert(message: string): void;
}

type Machine = { state?: string; config: MachineConfig };

/** The `ports` of ReconcileDeps (and, with `leaseHeld`, of apply). */
export function flyLifetimePorts(deps: FlyPortsDeps): (estate: EstateRecord) => Omit<Ports, "leaseHeld"> {
  return (estate) => {
    /** The estate's machine as provisioning recorded it. Refused when there is none, or it is another's. */
    const target = () => {
      const e = loadProvisioning(deps.db, estate.estate_id)?.e;
      if (!e?.machine_id || !e.volume_id || e.organisation_id !== estate.organisation_id) {
        throw new Error("no machine is recorded for this estate");
      }
      return { e, app: e.app, id: e.machine_id, fly: tracedFly(deps, e.job_id) };
    };
    type Target = ReturnType<typeof target>;

    /** A machine that is not listed, or is not this estate's (volume, tags), is refused. */
    const read = async ({ e, app, id, fly }: Target): Promise<Machine> => {
      const m = (await fly.listMachines(app)).find((x) => x.id === id);
      if (!m?.config || m.state === "destroyed") throw new Error("the machine cannot be read");
      if (!m.config.mounts?.some((v) => v.volume === e.volume_id)) throw new Error("the machine does not mount the estate's volume");
      const tags = estateMetadata({ profile: e.profile, organisationId: e.organisation_id });
      if (Object.entries(tags).some(([k, v]) => m.config!.metadata?.[k] !== v)) throw new Error("the machine is not tagged for this estate");
      return { state: m.state, config: m.config };
    };

    /** Fly reads can lag a write: two consecutive reads must agree (as quiesce). */
    const readBack = async (t: Target, ok: (m: Machine) => boolean, what: string) => {
      let agree = 0;
      for (let i = 0; i < READBACK.tries; i++) {
        agree = ok(await read(t)) ? agree + 1 : 0;
        if (agree >= 2) return;
        if (i < READBACK.tries - 1) await deps.sleep(READBACK.delayMs);
      }
      throw new Error(`read-back: ${what}`);
    };

    const waitStarted = async (t: Target, ok: (m: Machine) => boolean = () => true) => {
      if (!(await t.fly.waitMachine(t.app, t.id, "started", WAIT_S))) throw new Error("the machine did not reach started");
      await readBack(t, (m) => m.state === "started" && ok(m), "the machine is not started as written");
    };

    /** At most MAX_POLLS looks. False when the bound is reached or the lease is lost. */
    const poll = async (look: () => Promise<boolean>): Promise<boolean> => {
      for (let i = 0; i < MAX_POLLS; i++) {
        if (!leaseHeld(deps.lease)) return false;
        if (await look()) return true;
        if (i < MAX_POLLS - 1) await deps.sleep(POLL_MS);
      }
      return false;
    };

    /** The provisioning machine's wait_boot: tokens can only be minted once these answer. */
    const booted = (e: Provisioning) => poll(async () => {
      const answers = await Promise.all(["/registry/health", "/ledger/health", "/delegation/health"]
        .map((path) => healthJson(estateOrigin(e.app), path, deps.fetch)));
      return answers.every(Boolean);
    });

    return {
      stopMachine: async () => {
        const t = target();
        await read(t); // as the start side: never write to a machine that is not this estate's (volume, tags)
        await quiesce(t.fly, t.app, t.id, deps.sleep);
      },

      // `normal` puts back the public services with proxy autostart OFF, as the Console leaves a resumed estate
      // (src/lib/estates.ts ensureMachineRunning): no inbound request can wake it if the start is cut off. `export-only` removes every service before the
      // start, so the proxy has no route to the machine: autostart off alone would still admit traffic to a running one.
      startMachine: async ({ mode }) => {
        const t = target();
        const m = await read(t);
        let services: MachineConfig["services"] = [];
        if (mode === "normal") {
          if (!deps.config) throw new Error("no Fly configuration");
          services = estateMachineConfig(deps.config, t.e.volume_id!, "armed", attestSigner(t.e.grantor, signerAccountId(t.e.estate_id)),
            { profile: t.e.profile, organisationId: t.e.organisation_id }).services!.map((s) => ({ ...s, autostart: false }));
        }
        const written = (c: MachineConfig) => mode === "normal"
          ? (c.services ?? []).length > 0 && (c.services ?? []).every((s) => s.autostart === false)
          : (c.services ?? []).length === 0;
        await t.fly.updateMachine(t.app, t.id, { ...m.config, services }, { skipLaunch: m.state !== "started" });
        await readBack(t, (v) => written(v.config), "the services were not written");
        let refused: unknown = null;
        try { await t.fly.startMachine(t.app, t.id); } catch (err) { refused = err; } // a running machine may refuse
        try { await waitStarted(t, (v) => written(v.config)); } catch (err) { throw refused ?? err; }
        if (mode === "normal" && !(await booted(t.e))) throw new Error("the estate did not boot in time");
      },

      // src/lib/renewal.ts renewSelfAgents: mint all three, set them together, restart so the processes read them,
      // then restart the renewal clock. Token ids go only into Fly secrets.
      remintSelfAgentTokens: async () => {
        const t = target();
        const secret = deps.secrets.estateSecret(t.app);
        const secrets: Record<string, string> = {};
        for (const agent of SELF_AGENTS) {
          const r = await t.fly.exec(t.app, t.id, ["python3", "-c", RENEW_PY, secret, agent.id], MINT_EXEC_S);
          const out = lastJsonLine(r.stdout);
          if (r.exit_code !== 0 || !out?.token_id) throw new Error(`token mint for ${agent.id} failed`);
          secrets[agent.secret] = String(out.token_id);
        }
        await t.fly.setSecrets(t.app, secrets);
        // The restart that makes the processes read the new tokens. Only a started machine is restarted: a call given
        // up on by its bound that lands after the resume stopped the machine must not launch it (skipLaunch), and
        // then waitStarted fails it.
        const current = await read(t);
        await t.fly.updateMachine(t.app, t.id, current.config, { skipLaunch: current.state !== "started" });
        await waitStarted(t);
        const l = loadProvisioning(deps.db, estate.estate_id)!;
        const now = new Date(deps.nowMs());
        for (const agent of SELF_AGENTS) l.e.self_agents[agent.id] = { provisioned_at: now.toISOString() };
        saveProvisioning(deps.db, l, now);
      },

      // The provisioning machine's wait_armed: armed posture, signed by the key made at bootstrap.
      waitHealthy: async () => {
        const { e } = target();
        return poll(async () => {
          const { armed, ledger } = await armedPosture(estateOrigin(e.app), deps.fetch);
          const want = e.fingerprints["ledger-sign"];
          const got = String(ledger?.key_fingerprint ?? "");
          return armed && !(want && got && got !== want);
        });
      },

      runExportJob: async () => deps.runExportJob(estate),
      addonsDormant: async () => deps.stopEffects(estate).addonsDormant(),
      setGatewayAnswer: async (a) => deps.stopEffects(estate).setGatewayAnswer(a),
      requestNotice: async (notice, record, request) => deps.stopEffects(estate).requestNotice(notice, record, request),
      alert: deps.alert,
      boundsMs: FLY_PORT_BOUNDS_MS,
      // Anything but `stopped` counts as running (fail closed: a stop is idempotent). An unreadable machine throws.
      machineRunning: async () => (await read(target())).state !== "stopped",
    };
  };
}

