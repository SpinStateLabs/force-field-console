// How many accounts would lose access if the entitlement record were enforced. READ ONLY: get and list on the store
// handle it is given and nothing else; the output is counts and no e-mail, id, key or name. Argument handling for
// scripts/entitlement-impact.ts, kept here so it is tested against a fake store.
import { parseArgs } from "node:util";
import { ENTITLEMENT_PREFIX, readStanding, type EntitlementConfig } from "./entitlement-store";
import type { KV } from "./store";
import { organisationId, type User } from "./users";

export const USAGE = "usage: CONTEXT=production entitlement-impact [--help]";

export class UsageError extends Error {}

type Row = {
  /** The stored tier and billing state: what the account has today, before any billing-mode rule. */
  tier: string;
  billing: string;
  /** "stored" or "none"; with a configuration, what the record says now. */
  record: string;
  accounts: number;
  with_live_key: number;
  /** An estate that is not suspended. */
  with_estate: number;
};

export type Impact = {
  /** "standing": records were verified with the configuration. "presence": only whether one is stored. */
  checked: "standing" | "presence";
  accounts: number;
  /** Accounts that would be refused. With "presence" this is the least it can be: a stored record may not grant. */
  would_lose_access: number;
  would_lose_access_with_live_key: number;
  rows: Row[];
};

export async function countImpact(kv: Pick<KV, "get" | "list">, cfg: EntitlementConfig | null, now: Date = new Date()): Promise<Impact> {
  const out: Impact = { checked: cfg ? "standing" : "presence", accounts: 0, would_lose_access: 0, would_lose_access_with_live_key: 0, rows: [] };
  const prefix = ENTITLEMENT_PREFIX + (cfg ? cfg.audience + "/" : "");
  const stored = new Set((await kv.list({ prefix })).blobs.map((b) => b.key.slice(b.key.lastIndexOf("/") + 1)));
  const rows = new Map<string, Row>();
  for (const b of (await kv.list({ prefix: "users/" })).blobs) {
    const u = (await kv.get(b.key, { type: "json" })) as User | null;
    if (!u || typeof u.id !== "string") continue;
    const org = organisationId(u);
    const record = cfg ? (await readStanding(cfg, org, now, kv)).state : stored.has(org) ? "stored" : "none";
    const keep = record === "entitled" || record === "stored";
    const liveKey = (u.keys ?? []).some((k) => !k.revoked);
    const estate = (await kv.get("estates/" + u.id, { type: "json" })) as { status?: string } | null;
    const tier = String(u.tier);
    const billing = u.billing?.status ?? "none";
    const id = [tier, billing, record].join("|");
    const row = rows.get(id) ?? { tier, billing, record, accounts: 0, with_live_key: 0, with_estate: 0 };
    rows.set(id, row);
    row.accounts++;
    out.accounts++;
    if (liveKey) row.with_live_key++;
    if (estate && estate.status !== "suspended") row.with_estate++;
    if (!keep) {
      out.would_lose_access++;
      if (liveKey) out.would_lose_access_with_live_key++;
    }
  }
  out.rows = [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
  return out;
}

export async function runEntitlementImpact(
  argv: readonly string[],
  io: { context: string | undefined; scope: "site" | "deploy"; open: () => Promise<KV>; config: () => EntitlementConfig | null },
): Promise<Impact | string> {
  let values;
  try {
    values = parseArgs({ args: [...argv], allowPositionals: false, options: { help: { type: "boolean" } } }).values;
  } catch (err) {
    throw new UsageError((err as Error).message + "\n" + USAGE);
  }
  if (values.help) return USAGE;
  // Outside the production context the store is a deploy-scoped one, whose "no accounts" would prove nothing.
  if (io.context !== "production" || io.scope !== "site") throw new UsageError("refusing: set CONTEXT=production to read the production store");
  const kv = await io.open();
  // The counter gets only the two read methods: it cannot write even by mistake.
  return countImpact({ get: kv.get.bind(kv), list: kv.list.bind(kv) }, io.config());
}
