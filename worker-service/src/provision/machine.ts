// The 13-step machine in the worker (C-W4-52): src/lib/estates.ts advanceEstate and src/lib/worker.ts runWorker, on
// the worker store. Every step is idempotent and persisted; the step lease, attempt and poll limits and automatic
// retries are the source's. Added here: the writer lease is checked before every outside call (ADR-0165 D5d,
// ADR-0170 row 22), every call is traced, and the estate's lifetime record (C-W4-53) is created and completed.

import { appendAudit } from "../audit";
import type { DatabaseSync } from "../db";
import { markProvisionFailed } from "../expiry.ts";
import { storedEpoch } from "../lease";
import { apply, type Ports } from "../lifetime/apply.ts";
import { decide } from "../lifetime/decide.ts";
import { loadEstate, putEstate, writeTransition } from "../lifetime/persist.ts";
import type { EstateRecord } from "../lifetime/types.ts";
import type { EstateInputsPort, FlyPort, ProjectionPort, SecretPort, StopEffectsPort } from "./ports.ts";
import { quiesce } from "./quiesce.ts";
import {
  closeJob, loadProvisioning, provisioningIds, saveProvisioning, traceCall, StaleWrite, type Loaded, type Provisioning,
} from "./persist.ts";
import {
  BOOTSTRAP_PY, LEASE_MS, MAX_ATTEMPTS, MAX_AUTO_PROVISION_RETRIES, MAX_LOG, MAX_POLLS, PROVISION_RETRY_BASE_MS,
  PROVISION_SH, SELF_AGENTS, SELF_OWNER, STEPS, WORKER_BUDGET_MS, armedPosture, attestSigner, estateMachineConfig,
  estateMetadata, estateOrigin, healthJson, isSafeIdentityText, lastJsonLine, signerAccountId, type FetchLike, type FlyConfig,
} from "./steps.ts";

/** ADR-0170 T4 / C4: a Sandbox expires 30 days after ready. */
export const SANDBOX_SECONDS = 30 * 86_400;

export interface MachineDeps {
  /** Must be exactly true (see provisioningEnabled). */
  enabled: boolean;
  db: DatabaseSync;
  lease: { guardAct(): void };
  fly: FlyPort;
  /** GETs of the estate's own public health routes. */
  fetch: FetchLike;
  config: FlyConfig | null;
  secrets: SecretPort;
  projection: ProjectionPort;
  inputs?: EstateInputsPort;
  /** Needed for a stop owed at ready. Unset: the machine is still stopped, the lifetime record is not moved. */
  stopEffects?: StopEffectsPort;
  /** Does the organisation's record still grant? Gates the automatic retry, as the source tick does. Unset: none. */
  paid?(organisationId: string): Promise<boolean>;
  nowMs(): number;
  sleep(ms: number): Promise<void>;
  alert(message: string): void;
  budgetMs?: number;
  sleepMs?: number;
}

/** On only for the exact value "on" (fail closed on anything else, including unset). */
export const provisioningEnabled = (env: Record<string, string | undefined>): boolean => env.WORKER_PROVISIONING === "on";

export type AdvanceOutcome = "progressed" | "waiting" | "done" | "error" | "idle" | "lease_lost";

class LeaseLost extends Error {}
class FlyFailed extends Error {}
class StepError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function leaseHeld(lease: MachineDeps["lease"]): boolean {
  try { lease.guardAct(); return true; } catch { return false; }
}

function guard(deps: Pick<MachineDeps, "lease">): void {
  if (!leaseHeld(deps.lease)) throw new LeaseLost("lease not held");
}

/** The Fly port behind the lease check and the trace. Details name apps, ids and secret NAMES, never a value, a
 *  command argument or an answer. */
export function tracedFly(deps: Pick<MachineDeps, "lease" | "db" | "fly" | "nowMs">, jobId: string): FlyPort {
  const call = async <T>(name: string, detail: string, run: () => Promise<T>): Promise<T> => {
    guard(deps);
    const done = traceCall(deps.db, jobId, name, detail, new Date(deps.nowMs()));
    try {
      const out = await run();
      done(true);
      return out;
    } catch {
      done(false);
      throw new FlyFailed(name);
    }
  };
  const f = deps.fly;
  return {
    createApp: (app, network) => call("createApp", `${app} network=${network}`, () => f.createApp(app, network)),
    listIps: (app) => call("listIps", app, () => f.listIps(app)),
    allocateIp: (app, type) => call("allocateIp", `${app} ${type}`, () => f.allocateIp(app, type)),
    listVolumes: (app) => call("listVolumes", app, () => f.listVolumes(app)),
    createVolume: (app, name, gb) => call("createVolume", `${app} ${name} ${gb}`, () => f.createVolume(app, name, gb)),
    setSecrets: (app, s) => call("setSecrets", `${app} ${Object.keys(s).join(",")}`, () => f.setSecrets(app, s)),
    listMachines: (app) => call("listMachines", app, () => f.listMachines(app)),
    createMachine: (app, name, c) => call("createMachine", `${app} ${name}`, () => f.createMachine(app, name, c)),
    updateMachine: (app, id, c, o) => call("updateMachine", `${app} ${id}`, () => f.updateMachine(app, id, c, o)),
    stopMachine: (app, id) => call("stopMachine", `${app} ${id}`, () => f.stopMachine(app, id)),
    startMachine: (app, id) => call("startMachine", `${app} ${id}`, () => f.startMachine(app, id)),
    waitMachine: (app, id, state, t) => call("waitMachine", `${app} ${id} ${state}`, () => f.waitMachine(app, id, state, t)),
    exec: (app, id, cmd, t) => call("exec", `${app} ${id}`, () => f.exec(app, id, cmd, t)),
  };
}

function logLine(e: Provisioning, step: string, note: string, now: Date): void {
  e.log.push({ at: now.toISOString(), step, note });
  if (e.log.length > MAX_LOG) e.log = e.log.slice(e.log.length - MAX_LOG);
}

function nextStep(e: Provisioning, note: string, now: Date): void {
  const i = STEPS.indexOf(e.step);
  logLine(e, e.step, note, now);
  e.step = STEPS[Math.min(i + 1, STEPS.length - 1)]!;
  e.attempts = 0;
  e.polls = 0;
  e.error = null;
}

/** Run ONE provisioning step of one estate. */
export async function advance(deps: MachineDeps, estateId: string): Promise<AdvanceOutcome> {
  const loaded = loadProvisioning(deps.db, estateId);
  if (!loaded) return "idle";
  const e = loaded.e;
  const now = new Date(deps.nowMs());
  const cfg = deps.config;
  if (deps.enabled !== true || !cfg || e.status !== "provisioning") return "idle";
  // The source stops provisioning a suspended estate; here the lifetime record says so (and must exist).
  if (loadEstate(deps.db, estateId)?.state !== "provisioning") return "idle";
  if (!leaseHeld(deps.lease)) return "lease_lost";
  if (e.lease_until && Date.parse(e.lease_until) > now.getTime()) return "waiting";
  if (e.step === "done") {
    e.status = "ready";
    e.provision_retry = null;
    saveProvisioning(deps.db, loaded, now);
    return "done";
  }

  // Load, check and save with no await between them: two drivers cannot both take the step.
  const step = e.step;
  e.lease_until = new Date(now.getTime() + LEASE_MS).toISOString();
  saveProvisioning(deps.db, loaded, now);
  try {
    const outcome = await runStep(deps, loaded, cfg, now);
    e.lease_until = null;
    saveProvisioning(deps.db, loaded, now);
    return outcome;
  } catch (err) {
    // Another driver wrote the record while this step ran: its state stands, this copy is dropped.
    if (err instanceof StaleWrite) return "waiting";
    try {
      return failed(deps, loaded, step, err, now);
    } catch (second) {
      if (second instanceof StaleWrite) return "waiting";
      throw second;
    }
  }
}

async function runStep(deps: MachineDeps, loaded: Loaded, cfg: FlyConfig, now: Date): Promise<AdvanceOutcome> {
  const e = loaded.e;
  const fly = tracedFly(deps, e.job_id);
  const origin = estateOrigin(e.app);
  // As the seam: a grantor that is not safe identity text is never written into an estate (no step runs).
  if (!isSafeIdentityText(e.grantor)) throw new StepError("grantor_unsafe", "the grantor cannot be written into the estate");
  const signer = attestSigner(e.grantor, signerAccountId(e.estate_id));
  const tags = { profile: e.profile, organisationId: e.organisation_id };
  const health = async <T>(detail: string, run: () => Promise<T>): Promise<T> => {
    guard(deps);
    const done = traceCall(deps.db, e.job_id, "health", detail, new Date(deps.nowMs()));
    const out = await run(); // the health readers never throw
    done(true);
    return out;
  };
  const poll = (code: string, message: string): AdvanceOutcome => {
    e.polls += 1;
    if (e.polls > MAX_POLLS) throw new StepError(code, message);
    return "waiting";
  };

  switch (e.step) {
    case "create_app": {
      const got = await fly.createApp(e.app, e.app);
      if (got?.network !== e.app) throw new StepError("network_mismatch", "the app is not on its own network");
      nextStep(e, `app ${e.app} present in org ${cfg.org}`, now);
      break;
    }
    case "allocate_ips": {
      const have = await fly.listIps(e.app);
      const types = new Set(have.map((i) => i.type.toLowerCase()));
      const addrs = have.map((i) => i.address);
      if (![...types].some((t) => t.includes("v4"))) addrs.push(await fly.allocateIp(e.app, "shared_v4"));
      if (![...types].some((t) => t === "v6" || t.includes("v6"))) addrs.push(await fly.allocateIp(e.app, "v6"));
      e.ips = addrs.filter(Boolean);
      nextStep(e, `public IPs: ${e.ips.length}`, now);
      break;
    }
    case "create_volume": {
      if (!e.volume_id) {
        const vols = await fly.listVolumes(e.app);
        const existing = vols.find((v) => v.name === "ff_data");
        e.volume_id = existing ? existing.id : (await fly.createVolume(e.app, "ff_data", 1)).id;
      }
      nextStep(e, `volume ${e.volume_id} (ff_data, 1 GB, ${cfg.region})`, now);
      break;
    }
    case "set_base_secrets": {
      await fly.setSecrets(e.app, { FIELD_SHARED_SECRET: deps.secrets.estateSecret(e.app) });
      nextStep(e, "FIELD_SHARED_SECRET set (not stored with the estate)", now);
      break;
    }
    case "create_machine": {
      if (!e.machine_id) {
        const machines = await fly.listMachines(e.app);
        const existing = machines.find((m) => m.name === "estate");
        if (existing) {
          // Never adopt a machine tagged for another organisation or profile.
          const want = estateMetadata(tags);
          if (Object.entries(want).some(([k, v]) => existing.config?.metadata?.[k] !== v)) {
            throw new StepError("metadata_mismatch", "an existing machine is not tagged for this estate");
          }
          e.machine_id = existing.id;
          e.image = existing.config?.image ?? cfg.image;
        } else {
          e.machine_id = (await fly.createMachine(e.app, "estate", estateMachineConfig(cfg, e.volume_id!, "boot", signer, tags))).id;
          e.image = cfg.image;
        }
      }
      nextStep(e, `machine ${e.machine_id} launched from ${e.image ?? cfg.image} (observer posture for bootstrap)`, now);
      break;
    }
    case "wait_boot": {
      const [reg, led, del] = await health(`${e.app} boot`, () => Promise.all([
        healthJson(origin, "/registry/health", deps.fetch),
        healthJson(origin, "/ledger/health", deps.fetch),
        healthJson(origin, "/delegation/health", deps.fetch),
      ]));
      if (!(reg && led && del)) return poll("boot_timeout", "the estate did not become healthy in time");
      nextStep(e, `estate answering at ${origin} (build ${led.build_sha ?? "?"})`, now);
      break;
    }
    case "bootstrap": {
      const row = { grantor: e.grantor, ...e.roster };
      const r = await fly.exec(e.app, e.machine_id!, ["python3", "-c", BOOTSTRAP_PY, JSON.stringify(row)], 25);
      const out = lastJsonLine(r.stdout);
      // Captured output is never stored: it can hold what the machine printed.
      if (r.exit_code !== 0 || !out || out.error) throw new StepError("bootstrap_failed", "bootstrap failed");
      for (const [name, k] of Object.entries<any>(out.keys ?? {})) {
        e.public_keys[name] = String(k.pub ?? "");
        e.fingerprints[name] = String(k.fingerprint ?? "");
      }
      nextStep(e, `keys ${Object.keys(out.keys ?? {}).join(", ")}; manifests ${(out.manifests ?? []).length}; roster rows ${out.roster_rows} (customer row ${out.customer_row ? "present" : "omitted until it has scopes"})`, now);
      break;
    }
    case "provision_sentinel":
    case "provision_gateway":
    case "provision_crosswalk": {
      const agent = SELF_AGENTS.find((a) => a.step === e.step)!;
      const secret = deps.secrets.estateSecret(e.app);
      const r = await fly.exec(e.app, e.machine_id!, ["sh", "-c", PROVISION_SH, secret, agent.id, SELF_OWNER], 25);
      const out = lastJsonLine(r.stdout);
      if (r.exit_code !== 0 || !out?.token_id) throw new StepError("self_agent_failed", `provision ${agent.id} failed`);
      await fly.setSecrets(e.app, { [agent.secret]: String(out.token_id) });
      e.self_agents[agent.id] = { provisioned_at: now.toISOString() };
      nextStep(e, `${agent.id} registered, capped and tokened (30 d); ${agent.secret} set`, now);
      break;
    }
    case "arm": {
      await fly.updateMachine(e.app, e.machine_id!, estateMachineConfig(cfg, e.volume_id!, "armed", signer, tags));
      e.posture = { enforce: true, tool_check: true, require_signing: true, attest_signing: true };
      nextStep(e, "machine updated to the armed posture (signing required, attest signing, gateway enforce + tool check); restarting", now);
      break;
    }
    case "wait_armed": {
      const { armed, ledger: led } = await health(`${e.app} armed`, () => armedPosture(origin, deps.fetch));
      if (!armed) return poll("arm_timeout", "the estate did not report the armed posture in time");
      const fp = String(led?.key_fingerprint ?? "");
      if (e.fingerprints["ledger-sign"] && fp && fp !== e.fingerprints["ledger-sign"]) {
        throw new StepError("fingerprint_mismatch", "the ledger reports a signing key that is not the one generated at bootstrap");
      }
      e.status = "ready";
      e.provision_retry = null;
      e.url = origin;
      e.ready_at = now.toISOString();
      nextStep(e, `armed and healthy at ${origin}`, now);
      break;
    }
  }
  return e.status === "ready" ? "done" : "progressed";
}

/** A failed step: one more attempt; after MAX_ATTEMPTS the estate is in error, with the source's bounded retry. */
function failed(deps: MachineDeps, loaded: Loaded, step: string, err: unknown, now: Date): AdvanceOutcome {
  const e = loaded.e;
  e.lease_until = null;
  if (err instanceof LeaseLost) { // not an attempt: no call was made without the lease
    saveProvisioning(deps.db, loaded, now);
    return "lease_lost";
  }
  e.attempts += 1;
  e.polls = 0;
  e.error = err instanceof StepError ? `${err.code}: ${err.message}`
    : err instanceof FlyFailed ? "the Fly API refused or failed the request; retrying"
    : "an unexpected error occurred; retrying";
  logLine(e, step, `attempt ${e.attempts} failed: ${e.error}`, now);
  if (e.attempts >= MAX_ATTEMPTS) {
    e.status = "error";
    const count = e.provision_retry?.count ?? 0;
    const next = count < MAX_AUTO_PROVISION_RETRIES ? new Date(now.getTime() + PROVISION_RETRY_BASE_MS * 2 ** count) : null;
    e.provision_retry = { count, next_retry_at: next ? next.toISOString() : null };
    deps.alert(`provision_failed: ${e.estate_id} at ${step}`);
    logLine(e, step, next
      ? `giving up for now; automatic retry ${count + 1} of ${MAX_AUTO_PROVISION_RETRIES} after ${next.toISOString()}`
      : "giving up; automatic retries exhausted", now);
  }
  saveProvisioning(deps.db, loaded, now);
  return "error";
}

/** The status view for the Console: the source's publicEstate fields the worker holds, plus profile and ids. */
export function projectionOf(e: Provisioning): Record<string, unknown> {
  return {
    organisation_id: e.organisation_id, estate_id: e.estate_id, profile: e.profile,
    app: e.app, region: e.region, status: e.status, step: e.step, steps: STEPS, attempts: e.attempts, error: e.error,
    url: e.url, fingerprints: e.fingerprints, public_keys: e.public_keys, self_agents: Object.keys(e.self_agents),
    posture: e.posture, image: e.image, created_at: e.created_at, updated_at: e.updated_at, ready_at: e.ready_at,
    log: e.log.slice(-20),
  };
}

/** Push the current view. Never authority, so a failure is an alert and the next push repeats it. */
export async function project(deps: MachineDeps, estateId: string): Promise<boolean> {
  const loaded = loadProvisioning(deps.db, estateId);
  if (!loaded || !leaseHeld(deps.lease)) return false;
  try {
    // One audit row per push, so the store sequence rises above the last one sent (ADR-0165 D5d "Acts").
    const seq = appendAudit(deps.db, "projection", { estate_id: estateId }, new Date(deps.nowMs())).seq;
    await deps.projection.post({ epoch: storedEpoch(deps.db), seq, estate: projectionOf(loaded.e) });
    return true;
  } catch {
    deps.alert(`projection failed for ${estateId}`);
    return false;
  }
}

/** T3 row 2b, completion: a removing record arrived while provisioning. The stop goes through the lifetime decision
 *  and executor (the same effects as any stop), and is recorded only if the record is still the one decided on. False:
 *  not recorded; it is decided afresh on the next resume. */
async function stopAtReady(deps: MachineDeps, e: Provisioning, loaded: EstateRecord, completed: EstateRecord,
                           readyAt: number): Promise<boolean> {
  const d = decide(completed, { type: "provisioned" }, readyAt);
  const effects = () => {
    if (!deps.stopEffects) throw new Error("no stop-effects port");
    return deps.stopEffects(completed);
  };
  const notAStop = async (): Promise<never> => { throw new Error("not a stop effect"); };
  const ports: Ports = {
    leaseHeld: () => leaseHeld(deps.lease),
    stopMachine: () => quiesce(tracedFly(deps, e.job_id), e.app, e.machine_id!, deps.sleep),
    addonsDormant: async () => effects().addonsDormant(),
    setGatewayAnswer: async (a) => effects().setGatewayAnswer(a),
    requestNotice: async (notice, estate, request) => effects().requestNotice(notice, estate, request),
    alert: deps.alert,
    startMachine: notAStop, remintSelfAgentTokens: notAStop, waitHealthy: notAStop, runExportJob: notAStop,
  };
  const applied = await apply(d, ports, Math.floor(deps.nowMs() / 1000));
  // The lease can lapse while the effects run (fencing).
  if (!applied.applied || !leaseHeld(deps.lease)) return false;
  try {
    // Compared with the record as loaded, so one written while the effects ran is never overwritten.
    writeTransition(deps.db, { ...d, prev: loaded }, applied.record, { event: "provisioned" }, new Date(deps.nowMs()));
  } catch {
    deps.alert(`stop at ready not recorded for ${e.estate_id}; decided again on the next resume`);
    return false;
  }
  return true;
}

/** T3 row 3, a final provisioning failure: the machine (if one was made) is stopped durably first, then the lifetime
 *  record is marked `provision-failed`; the clock never starts. False: not marked, the job stays open and the next
 *  settle tries again. A lost lease makes no further call and no alert. */
async function failAtEnd(deps: MachineDeps, e: Provisioning): Promise<boolean> {
  if (e.machine_id) {
    try {
      await quiesce(tracedFly(deps, e.job_id), e.app, e.machine_id, deps.sleep);
    } catch (err) {
      if (!(err instanceof LeaseLost)) deps.alert(`provision_failed_stop_failed: ${e.estate_id}; the machine stop is retried on the next settle`);
      return false;
    }
  }
  if (!leaseHeld(deps.lease)) return false;
  try {
    markProvisionFailed(deps.db, e.estate_id, Math.floor(deps.nowMs() / 1000));
  } catch {
    deps.alert(`provision_failed_not_recorded: ${e.estate_id}; decided again on the next settle`);
    return false;
  }
  return true;
}

/** Finish what a ready or failed estate still owes: the lifetime record and the open job. Safe to repeat. */
async function settle(deps: MachineDeps, estateId: string): Promise<void> {
  const e = loadProvisioning(deps.db, estateId)?.e;
  if (!e || !leaseHeld(deps.lease)) return;
  const now = new Date(deps.nowMs());
  // The job's one audit row is written at its end: a failure that an automatic retry can still undo leaves it open,
  // and so does a final failure whose machine stop is not yet confirmed.
  if (e.status === "error" && !(e.provision_retry?.next_retry_at && deps.paid)) {
    if (loadEstate(deps.db, estateId)?.state === "provisioning" && !(await failAtEnd(deps, e))) return;
    closeJob(deps.db, e.job_id, "error", /^([a-z_]+):/.exec(e.error ?? "")?.[1] ?? "step_failed", now);
  }
  if (e.status !== "ready") return;
  const life = loadEstate(deps.db, estateId);
  if (life?.state === "provisioning") {
    const readyAt = Math.floor(Date.parse(e.ready_at ?? now.toISOString()) / 1000);
    const completed: EstateRecord = { ...life, ready_at: readyAt, expires_at: e.profile === "sandbox" ? readyAt + SANDBOX_SECONDS : null };
    // ready_asserted null: the ready confirmation to billingd is owed, and the expiry sweeper sends it (row 2). A stop
    // at ready (row 2b) sends none, so stopAtReady leaves the field unset.
    if (!completed.pending_stop_reason) putEstate(deps.db, { ...completed, state: "running", ready_asserted: null }, now);
    else if (!(await stopAtReady(deps, e, life, completed, readyAt))) return;
  }
  closeJob(deps.db, e.job_id, "ready", null, now);
}

/** src/lib/worker.ts runWorker: step until ready, failed, idle, the lease is lost or the budget is spent. */
export async function drive(deps: MachineDeps, estateId: string): Promise<AdvanceOutcome> {
  if (deps.enabled !== true) return "idle"; // off: not even the settle (an owed stop or lifetime write) runs
  const started = deps.nowMs();
  const budget = deps.budgetMs ?? WORKER_BUDGET_MS;
  const sleepMs = deps.sleepMs ?? 5000;
  let last: AdvanceOutcome = "idle";
  while (deps.nowMs() - started < budget) {
    last = await advance(deps, estateId);
    if (last === "progressed" || last === "done" || last === "error") await project(deps, estateId);
    if (last === "done" || last === "idle" || last === "lease_lost" ||
        loadProvisioning(deps.db, estateId)?.e.status !== "provisioning") break;
    await deps.sleep(last === "waiting" ? sleepMs : last === "error" ? Math.min(sleepMs, 3000) : 250);
  }
  await settle(deps, estateId);
  return last;
}

/** The source tick's automatic retry: only a due one, and only while the record still grants. */
async function autoRetry(deps: MachineDeps, estateId: string): Promise<void> {
  const due = (e: Provisioning) => e.status === "error" && e.attempts >= MAX_ATTEMPTS &&
    Boolean(e.provision_retry?.next_retry_at) && Date.parse(e.provision_retry!.next_retry_at!) <= deps.nowMs();
  const before = loadProvisioning(deps.db, estateId);
  if (!before || !due(before.e) || !deps.paid) return;
  let paid = false;
  try { paid = (await deps.paid(before.e.organisation_id)) === true; } catch { paid = false; }
  const loaded = loadProvisioning(deps.db, estateId);
  if (!paid || !loaded || !due(loaded.e) || !leaseHeld(deps.lease)) return;
  const e = loaded.e;
  const now = new Date(deps.nowMs());
  const count = e.provision_retry!.count + 1;
  Object.assign(e, { status: "provisioning", attempts: 0, polls: 0, error: null, lease_until: null, provision_retry: { count, next_retry_at: null } });
  logLine(e, e.step, `automatic retry ${count} of ${MAX_AUTO_PROVISION_RETRIES} after the provisioning failed`, now);
  saveProvisioning(deps.db, loaded, now);
}

/** After a restart, and on each tick: carry on every unfinished estate from its persisted step. This is the only drive
 *  entry: the seam records a job and returns. Each estate is bounded by `budgetMs`, so the worker loop runs it beside
 *  the intake poll, not inside it. */
export async function resume(deps: MachineDeps): Promise<{ estate_id: string; outcome: AdvanceOutcome }[]> {
  if (deps.enabled !== true || !deps.config || !leaseHeld(deps.lease)) return [];
  const out: { estate_id: string; outcome: AdvanceOutcome }[] = [];
  for (const id of provisioningIds(deps.db)) {
    await autoRetry(deps, id);
    if (loadProvisioning(deps.db, id)!.e.status === "provisioning") out.push({ estate_id: id, outcome: await drive(deps, id) });
    else await settle(deps, id);
  }
  return out;
}
