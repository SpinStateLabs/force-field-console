// Loads Node's built-in `node:sqlite` through require: the test bundler (Vite 5) does not know that module name and
// fails to resolve a static import of it. Types still come from the declaration in sqlite.d.ts.
//
// `node:sqlite` is experimental in Node 22: its API can change between minor versions. The worker therefore runs only
// on the exact Node version it was tested on (NODE_PIN, also worker-service/package.json engines; CI job
// worker-pinned-node runs the worker tests on it) and checks, before opening anything,
// that the module and every function it calls are present (checkRuntime). Alternative if this is re-decided before the
// live rehearsal: better-sqlite3 (a native dependency).
import { createRequire } from "node:module";

export const NODE_PIN = "22.23.5";

const load = createRequire(import.meta.url);

function loadSqlite(): typeof import("node:sqlite") | undefined {
  try {
    return load("node:sqlite") as typeof import("node:sqlite");
  } catch {
    return undefined;
  }
}

const sqlite = loadSqlite();
export const DatabaseSync = (sqlite?.DatabaseSync ?? class {
  constructor() { throw new Error("node:sqlite is not available"); }
}) as typeof import("node:sqlite").DatabaseSync;
export type DatabaseSync = import("node:sqlite").DatabaseSync;

/** Refuse unless this is the pinned Node and node:sqlite offers every call the worker makes. */
export function checkRuntime(nodeVersion: string = process.versions.node,
                             mod: typeof import("node:sqlite") | null = sqlite ?? null): void {
  if (nodeVersion !== NODE_PIN) throw new Error(`ff-estate-worker runs only on Node ${NODE_PIN}, not ${nodeVersion}`);
  const db = mod?.DatabaseSync?.prototype as unknown as Record<string, unknown> | undefined;
  const st = mod?.StatementSync?.prototype as unknown as Record<string, unknown> | undefined;
  const missing = [
    ...["exec", "prepare", "close"].filter((f) => typeof db?.[f] !== "function").map((f) => `DatabaseSync.${f}`),
    ...["run", "get", "all"].filter((f) => typeof st?.[f] !== "function").map((f) => `StatementSync.${f}`),
  ];
  if (!mod) missing.unshift("node:sqlite");
  if (missing.length) throw new Error(`node:sqlite lacks: ${missing.join(", ")}`);
}
