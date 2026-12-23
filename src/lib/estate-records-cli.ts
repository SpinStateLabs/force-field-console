// Argument handling for scripts/estate-records.ts (C-W4-18), kept apart so it is tested against a fake store.

import { parseArgs } from "node:util";
import { countEstates, migrateEstates, type EstateMapping } from "./estate-migration";
import type { KV } from "./store";

export const USAGE = "usage: estate-records count | estate-records migrate --mapping <file.json> [--apply]";

export class UsageError extends Error {}

/** True when any object in this (already valid) JSON text names a key twice; JSON.parse would keep only the last. */
function repeatsKey(text: string): boolean {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]/g) ?? [];
  const open: (Set<string> | null)[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "{") open.push(new Set());
    else if (t === "[") open.push(null);
    else if (t === "}" || t === "]") open.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ":") {
      const keys = open[open.length - 1]!;
      const key = JSON.parse(t) as string; // so an escaped spelling of a key counts as the same key
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** Errors are fixed text: the file's content (user ids, names) is never echoed. */
function parseMapping(text: string): unknown {
  let mapping: unknown;
  try {
    mapping = JSON.parse(text);
  } catch {
    throw new UsageError("the mapping file is not valid JSON");
  }
  if (repeatsKey(text)) throw new UsageError("the mapping file repeats a key");
  return mapping;
}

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
  const mapping = parseMapping(io.readText(values.mapping!));
  if (typeof mapping !== "object" || mapping === null || Array.isArray(mapping)) throw new UsageError("the mapping file must hold a JSON object");
  return migrateEstates(kv, mapping as EstateMapping, { apply: values.apply === true });
}
