// Argument handling for scripts/estate-records.ts (C-W4-18), kept apart so it is tested against a fake store.

import { parseArgs } from "node:util";
import { countEstates, migrateEstates, type EstateMapping } from "./estate-migration";
import type { KV } from "./store";

export const USAGE = "usage: estate-records count | estate-records migrate --mapping <file.json> [--apply]";

export class UsageError extends Error {}

export async function runEstateRecords(
  argv: readonly string[],
  io: { scope: "site" | "deploy"; open: () => Promise<KV>; readText: (path: string) => string },
): Promise<unknown> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: { mapping: { type: "string" }, apply: { type: "boolean" } } });
  } catch (err) {
    throw new UsageError((err as Error).message + "\n" + USAGE);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  const counting = command === "count" && values.mapping === undefined && values.apply === undefined;
  const migrating = command === "migrate" && values.mapping !== undefined;
  if (rest.length > 0 || (!counting && !migrating)) throw new UsageError(USAGE);
  // Outside the production context the store is a deploy-scoped one, whose "zero records" would prove nothing.
  if (io.scope !== "site") throw new UsageError("refusing: not the site store (set CONTEXT=production)");
  const kv = await io.open();
  // The counter gets only the two read methods: it cannot write even by mistake.
  if (counting) return countEstates({ get: kv.get.bind(kv), list: kv.list.bind(kv) });
  const mapping = JSON.parse(io.readText(values.mapping!)) as unknown;
  if (typeof mapping !== "object" || mapping === null || Array.isArray(mapping)) throw new UsageError("the mapping file must hold a JSON object");
  return migrateEstates(kv, mapping as EstateMapping, { apply: values.apply === true });
}
