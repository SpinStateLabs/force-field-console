// The durable machine stop (C-W4-52), as the Console's src/lib/estates.ts quiesceMachine. A stop alone does not hold:
// with proxy autostart on, the next inbound request starts the machine again. So autostart is turned off first, the
// machine is stopped, and both are read back. Any failure throws, so the caller keeps the stop owed and retries.

import type { FlyPort } from "./ports.ts";
import type { MachineConfig } from "./steps.ts";

export const WAIT_S = 10;
export const READBACK = { tries: 4, delayMs: 400 };

/** src/lib/fly.ts withAutostart. */
export const withAutostart = (config: MachineConfig, autostart: boolean): MachineConfig =>
  ({ ...config, services: (config.services ?? []).map((s) => ({ ...s, autostart })) });

const autostartOff = (c: MachineConfig) => (c.services ?? []).every((s) => s.autostart === false);

export async function quiesce(fly: FlyPort, app: string, machineId: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  // A machine that cannot be read is never taken as stopped (the port has no second read to confirm it is gone).
  const read = async () => {
    const m = (await fly.listMachines(app)).find((x) => x.id === machineId);
    if (!m?.config || m.state === "destroyed") throw new Error("the machine cannot be read");
    return { state: m.state, config: m.config };
  };
  const m = await read();
  if (!autostartOff(m.config)) {
    await fly.updateMachine(app, machineId, withAutostart(m.config, false), { skipLaunch: m.state !== "started" });
  }
  if (m.state !== "stopped") await fly.stopMachine(app, machineId);
  if (!(await fly.waitMachine(app, machineId, "stopped", WAIT_S))) throw new Error("the machine did not reach stopped");
  // Fly reads can lag a write: two consecutive reads must agree.
  let agree = 0;
  for (let i = 0; i < READBACK.tries; i++) {
    const v = await read();
    agree = v.state === "stopped" && autostartOff(v.config) ? agree + 1 : 0;
    if (agree >= 2) return;
    if (i < READBACK.tries - 1) await sleep(READBACK.delayMs);
  }
  throw new Error("read-back: the machine is not durably stopped");
}
