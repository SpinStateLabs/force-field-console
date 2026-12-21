import { readFileSync } from "node:fs";
import type { EstateRecord, Input, StopReason } from "../../../worker-service/src/lifetime/index.ts";
import type { Ports } from "../../../worker-service/src/lifetime/index.ts";

export const FIXTURE_PATH = new URL("../../../worker-service/contracts/C4-estate-records.json", import.meta.url);
export const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));

export function fromFixture(id: string, override: Record<string, unknown> = {}): EstateRecord {
  const raw = { ...fixture.records.find((r: { id: string }) => r.id === id), ...override };
  delete raw.id; delete raw.note;
  return { record: { sequence: 10, issued_at: 1_800_000_000, status: "active", expires_at: null },
    window_record_sequence: null, pending_stop_reason: null, ...raw } as EstateRecord;
}

export function base(over: Partial<EstateRecord> = {}): EstateRecord {
  return { ...fromFixture("r-individual-running"), ...over };
}

export const NOW = 1_801_000_000;
export function rec(status: string, over: Partial<Extract<Input, { type: "record" }>> = {}): Input {
  return { type: "record", verified: true, sequence: 11, issued_at: NOW, status, expires_at: NOW + 86_400,
    organisation_id: "org-test0003", ...over };
}

export interface Fake extends Ports { calls: string[]; notices: number }
export function fakePorts(o: { lease?: boolean; healthy?: boolean; stopFails?: boolean; exportFails?: boolean; noticeOk?: boolean } = {}): Fake {
  const calls: string[] = [];
  const f: Fake = {
    calls, notices: 0,
    leaseHeld: () => { calls.push("leaseHeld"); return o.lease ?? true; },
    stopMachine: async () => { calls.push("stopMachine"); if (o.stopFails) throw new Error("fly down"); },
    startMachine: async (x) => { calls.push(`startMachine:${x.mode}`); },
    remintSelfAgentTokens: async () => { calls.push("remint"); },
    runExportJob: async () => { calls.push("exportJob"); if (o.exportFails) throw new Error("export down"); },
    waitHealthy: async () => { calls.push("waitHealthy"); return o.healthy ?? true; },
    addonsDormant: async () => { calls.push("addonsDormant"); },
    setGatewayAnswer: async (a) => { calls.push(`gateway:${a.answer}:${a.reason}`); },
    requestNotice: async () => { calls.push("notice"); f.notices++; return o.noticeOk ?? true; },
    alert: (m) => { calls.push(`alert`); void m; },
  };
  return f;
}
export type { StopReason };
