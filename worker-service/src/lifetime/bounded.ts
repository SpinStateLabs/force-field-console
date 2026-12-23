// A port call that never answers must not hold a sweep (and with it the shared sweep lock) for ever. A call given up on
// is not cancelled: it may still complete later.
import type { Ports } from "./apply.ts";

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

/** Every effect port bounded; the lease read and the alert sink are passed through. */
export function boundPorts(p: Ports, ms: number): Ports {
  return {
    leaseHeld: () => p.leaseHeld(),
    alert: (message) => p.alert(message),
    stopMachine: () => bounded("stopMachine", ms, () => p.stopMachine()),
    startMachine: (o) => bounded("startMachine", ms, () => p.startMachine(o)),
    remintSelfAgentTokens: () => bounded("remintSelfAgentTokens", ms, () => p.remintSelfAgentTokens()),
    waitHealthy: () => bounded("waitHealthy", ms, () => p.waitHealthy()),
    runExportJob: () => bounded("runExportJob", EXPORT_JOB_TIMEOUT_MS, () => p.runExportJob()),
    addonsDormant: () => bounded("addonsDormant", ms, () => p.addonsDormant()),
    setGatewayAnswer: (a) => bounded("setGatewayAnswer", ms, () => p.setGatewayAnswer(a)),
    requestNotice: (n, estate, r) => bounded("requestNotice", ms, () => p.requestNotice(n, estate, r)),
  };
}
