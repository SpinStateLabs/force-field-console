// A port call that never answers must not hold a sweep (and with it the shared sweep lock) for ever. A call given up on
// is not cancelled: it may still complete later.
import type { LongPort, Ports } from "./apply.ts";

/** Chosen default, not from a source: how long one port call may take before the sweep gives up on it. */
export const PORT_TIMEOUT_MS = 30_000;

/** Chosen default, not from a source: the export bundle build (C-W4-28) takes far longer than any other call. */
export const EXPORT_JOB_TIMEOUT_MS = 3_600_000;

export function bounded<T>(name: string, ms: number, call: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} timed out after ${ms} ms`)), ms);
    new Promise<T>((r) => r(call())).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** The most an adapter may declare for one call: still finite, so a call that never answers cannot hold the sweep lock
 *  (serial.ts) for ever. */
export const MAX_DECLARED_BOUND_MS = EXPORT_JOB_TIMEOUT_MS;

/** A declared bound when it is a positive integer within the cap (and never below the sweep's); otherwise the sweep's. */
export function boundOf(p: Pick<Ports, "boundsMs">, port: LongPort, ms: number): number {
  const v = p.boundsMs?.[port];
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= MAX_DECLARED_BOUND_MS ? Math.max(v, ms) : ms;
}

/** Every effect port bounded; the lease read and the alert sink are passed through. The start side of a resume gets the
 *  bound its adapter declares (boundOf): the sweep's own bound is shorter than the Fly ports' polls. */
export function boundPorts(p: Ports, ms: number): Ports {
  return {
    leaseHeld: () => p.leaseHeld(),
    alert: (message) => p.alert(message),
    stopMachine: () => bounded("stopMachine", ms, () => p.stopMachine()),
    startMachine: (o) => bounded("startMachine", boundOf(p, "startMachine", ms), () => p.startMachine(o)),
    remintSelfAgentTokens: () =>
      bounded("remintSelfAgentTokens", boundOf(p, "remintSelfAgentTokens", ms), () => p.remintSelfAgentTokens()),
    waitHealthy: () => bounded("waitHealthy", boundOf(p, "waitHealthy", ms), () => p.waitHealthy()),
    runExportJob: () => bounded("runExportJob", EXPORT_JOB_TIMEOUT_MS, () => p.runExportJob()),
    addonsDormant: () => bounded("addonsDormant", ms, () => p.addonsDormant()),
    setGatewayAnswer: (a) => bounded("setGatewayAnswer", ms, () => p.setGatewayAnswer(a)),
    requestNotice: (n, estate, r) => bounded("requestNotice", ms, () => p.requestNotice(n, estate, r)),
    ...(p.machineRunning ? { machineRunning: () => bounded("machineRunning", ms, () => p.machineRunning!()) } : {}),
  };
}
