// ff-estate-worker process skeleton (C-W4-17). Opens the store under its exclusive lock, checks the audit chain,
// writes a `start` audit row and serves health on the private network. No job intake, no Fly call, no business logic:
// those are C-W4-51 onward. Secrets are read from the environment (Fly secrets) and are never logged.

import { appendAudit, verifyAudit } from "./audit";
import { checkRuntime } from "./db";
import { sameKey } from "./backup";
import { loadSweeperConfig, sweeperEnabled } from "./expiry";
import { startHealth } from "./health";
import { parseKey } from "./seal";
import { openStore, storeSeq } from "./store";

export interface Started { close(): Promise<void>; port: number }

export async function start(env: Record<string, string | undefined> = process.env,
                            log: (line: string) => void = (l) => console.log(l),
                            nodeVersion: string = process.versions.node): Promise<Started> {
  checkRuntime(nodeVersion);
  const sealing = parseKey("WORKER_SEALING_KEY", env.WORKER_SEALING_KEY);
  const backupKey = parseKey("WORKER_BACKUP_KEY", env.WORKER_BACKUP_KEY);
  if (sameKey(sealing, backupKey)) throw new Error("WORKER_BACKUP_KEY must differ from WORKER_SEALING_KEY");
  // C-W4-27: the sweeper is not started here (its ports are not built). Switched on, its open values must still be valid.
  if (sweeperEnabled(env)) loadSweeperConfig(env);
  const path = env.WORKER_STORE_PATH;
  if (!path) throw new Error("WORKER_STORE_PATH is not set");
  const db = openStore(path);
  const head = verifyAudit(db);
  appendAudit(db, "start", { previous_seq: head.seq });
  const server = await startHealth(env.WORKER_HEALTH_HOST, Number(env.WORKER_HEALTH_PORT ?? "8080"));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  log(`ff-estate-worker started: store_seq=${storeSeq(db)} health_port=${port}`);
  return {
    port,
    close: () => new Promise((resolve) => server.close(() => { db.close(); resolve(); })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err: unknown) => {
    console.error(`ff-estate-worker refused to start: ${err instanceof Error ? err.message : "unknown error"}`);
    process.exit(1);
  });
}
