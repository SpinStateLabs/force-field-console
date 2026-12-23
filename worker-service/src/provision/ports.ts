// Everything outside the worker store that the machine touches is a port here (C-W4-52). No adapter exists yet:
// tests use fakes, so nothing in this module can reach Fly, the Console or an estate.

import type { Job, VerifiedRecord } from "../intake/intake.ts";
import type { Ports as LifetimePorts } from "../lifetime/apply.ts";
import type { EstateRecord } from "../lifetime/types.ts";
import type { MachineConfig } from "./steps.ts";

export interface FlyPort {
  /** Create the app on its own private network; an existing app of that name is success. Answers the network the
   *  app is actually on, which the machine checks. */
  createApp(app: string, network: string): Promise<{ network: string }>;
  listIps(app: string): Promise<{ address: string; type: string }[]>;
  allocateIp(app: string, type: "shared_v4" | "v6"): Promise<string>;
  listVolumes(app: string): Promise<{ id: string; name: string }[]>;
  createVolume(app: string, name: string, sizeGb: number): Promise<{ id: string }>;
  setSecrets(app: string, secrets: Record<string, string>): Promise<void>;
  listMachines(app: string): Promise<{ id: string; name?: string; state?: string; config?: MachineConfig }[]>;
  createMachine(app: string, name: string, config: MachineConfig): Promise<{ id: string }>;
  /** `skipLaunch`: write the config without starting a stopped machine. */
  updateMachine(app: string, id: string, config: MachineConfig, opts?: { skipLaunch?: boolean }): Promise<unknown>;
  stopMachine(app: string, id: string): Promise<void>;
  /** Accepted is not running: the caller waits and reads back. */
  startMachine(app: string, id: string): Promise<void>;
  /** True once the machine reports the state; false when the time is up. */
  waitMachine(app: string, id: string, state: "started" | "stopped", timeoutS: number): Promise<boolean>;
  exec(app: string, id: string, command: string[], timeoutS: number): Promise<{ exit_code: number; stdout: string; stderr: string }>;
}

/** The effects of an estate stop (ADR-0170 T3) that are not Fly calls: the same three the lifetime executor asks its
 *  ports for. The machine stop itself is quiesce.ts. */
export type StopEffectsPort = (estate: EstateRecord) =>
  Pick<LifetimePorts, "addonsDormant" | "setGatewayAnswer" | "requestNotice">;

/** The two values a provision job needs that neither the job (C5 section 1) nor the record (C1) carries. Null or a
 *  missing port refuses. */
export interface EstateInputsPort { for(job: Job, record: VerifiedRecord): { profile: string; grantor: string } | null }

/** The estate's shared secret for an app: must answer the same value every time. The source derives it from a master
 *  secret; C-W4-20 replaces that with a sealed per-estate secret. Never stored or traced by this module. */
export interface SecretPort { estateSecret(app: string): string }

/** The read projection pushed to the Console (ADR-0165 D4a, D5a; never authority). The adapter wraps it in the
 *  FF-Worker-Request JWS (C5 section 3), which carries `epoch` and `seq`. */
export interface ProjectionPort { post(projection: Projection): Promise<void> }

export interface Projection {
  epoch: number;
  seq: number;
  estate: Record<string, unknown>;
}
