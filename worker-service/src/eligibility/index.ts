// FAIL-FIRST STUB: the API surface only; nothing is implemented.
import type { Alert, DeploySuppliedPin, EstateFacts, ImageFacts, ImageRequest, ImageTrust, IndexSource, PinRecord, PinStore, Decision, Result } from "./types";
import type { DatabaseSync } from "../db";
export * from "./types";
export interface GateOptions { db: DatabaseSync; pinStore: PinStore; source?: IndexSource; trust: ImageTrust; clock: { now(): Date };
  clockCheck?: () => boolean; images?: ImageFacts; estates?: EstateFacts; alert: (a: Alert) => void; deploySupplied?: DeploySuppliedPin }
export class FilePinStore implements PinStore { constructor(readonly path: string) {} read(): PinRecord | null { throw new Error("not built"); } write(): void { throw new Error("not built"); } }
export class EligibilityGate {
  constructor(readonly opts: GateOptions) {}
  async open(): Promise<void> { throw new Error("not built"); }
  async decide(_r: ImageRequest): Promise<Decision> { throw new Error("not built"); }
  async selectTarget(_e: string): Promise<Decision> { throw new Error("not built"); }
  pinned(): PinRecord { throw new Error("not built"); }
}
export function checkWorkerDeployPolicy(_c: Uint8Array, _h: Uint8Array): Result<null> { throw new Error("not built"); }
