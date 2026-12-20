// Fixture numbers only ([fixture]); no production value exists in this repository.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "../../worker-service/src/audit";
import { openStore } from "../../worker-service/src/store";
import { LeaseManager, type Alert, type Receiver, type Answer } from "../../worker-service/src/lease";
import { LocalTarget, type BackupTarget } from "../../worker-service/src/backup";
import { PINNED_CONSTANTS_VERSION } from "../../worker-service/src/constants";
import type { Clock } from "../../worker-service/src/clock";

export const FIX = { leaseS: 30, ackS: 10, marginS: 5 }; // [fixture]

export class ManualClock implements Clock {
  constructor(public t = 0) {}
  nowS(): number { return this.t; }
  advance(s: number): void { this.t += s; }
}

export function constantsFile(dir: string, over: Record<string, unknown> = {}): string {
  const path = join(dir, "constants.json");
  writeFileSync(path, JSON.stringify({ constants_version: PINNED_CONSTANTS_VERSION, WORKER_LEASE_S: FIX.leaseS, ...over }));
  return path;
}

/** Wraps a receiver so a test can cut it off, tamper with answers, or move a clock while a call is in flight. */
export class WrappedReceiver implements Receiver {
  down = false;
  tamper: ((a: Answer) => Answer) | null = null;
  onCall: (() => void) | null = null;
  constructor(private readonly inner: Receiver) {}
  async read() { if (this.down) throw new Error("down"); return this.inner.read(); }
  async claim(e: number, s: number) { if (this.down) throw new Error("down"); this.onCall?.(); return this.fix(await this.inner.claim(e, s)); }
  async renew(e: number, s: number) { if (this.down) throw new Error("down"); this.onCall?.(); return this.fix(await this.inner.renew(e, s)); }
  private fix(a: Answer): Answer { return this.tamper ? this.tamper(a) : a; }
}

export function worker(dir: string, name: string, receiver: Receiver, target: BackupTarget, clock: Clock,
                       constants = { leaseS: FIX.leaseS, ackS: FIX.ackS }, copyOf?: { epoch: number; seq: number }) {
  const alerts: Alert[] = [];
  const db = openStore(join(dir, `${name}.sqlite`));
  if (copyOf) { // a copy of another worker's volume at (epoch, sequence)
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('lease_epoch', ?)").run(String(copyOf.epoch));
    for (let i = 0; i < copyOf.seq; i++) appendAudit(db, "copy", {});
  }
  const mgr = new LeaseManager({ db, receiver, target, clock, constants, alert: (a) => alerts.push(a) });
  return { db, mgr, alerts };
}

export function localTarget(dir: string): LocalTarget { return new LocalTarget(join(dir, "backup-store")); }
