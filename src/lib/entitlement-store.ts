// Force-Field Console — the accepted entitlement record of each account, and what it says now.
//
// Storage: "entitlements/<audience>/<organisation id>" holds the signed wire text of the last record accepted, with
// its sequence, issue time and body hash. A record replaces it only with a higher sequence and an issue time that is
// not older, written with a compare-and-set (setJSONIfNew / setJSONIfMatch), so a replayed or older record never
// rolls an account back. Reading verifies the stored text again: an edited blob grants nothing.
//
// A store restored from a copy: set a new "store_epoch" in the configuration. Records accepted under another epoch
// refuse ("restored") until a pull brings them back. (A restored copy older than the grant window has expired anyway.)
//
// Configuration (ENTITLEMENT_CONFIG, one JSON value; docs/entitlement-record.md): public keys, audience, mode, time
// limits and the map from a record's product and plan to a Console tier. Nothing of it has a default: a missing or
// malformed value means no account has access while the record is enforced.
import { createHash } from "node:crypto";
import { ID_RE, MODES, RecordError, SCHEMA_VERSIONS, grantsAccess, parseWire, verifyRecord, type Mode, type Pins, type StoreState, type VerifyArgs } from "./entitlement";
import { env, portalStore, type KV } from "./store";
import { getUserById, organisationId, type Tier } from "./users";

export const ENTITLEMENT_CONFIG_VAR = "ENTITLEMENT_CONFIG";
export const ENTITLEMENT_PREFIX = "entitlements/";

export type PlanRule = { tier: Tier; estate: boolean };
export type EntitlementConfig = {
  audience: string;
  mode: Mode;
  pins: Pins;
  /** Raw public keys (hex) by key id: the lowercase hex SHA-256 of the raw key. */
  keys: Record<string, string>;
  plans: Record<string, PlanRule>;
  store_epoch: string;
};

const CONFIG_FIELDS = [
  "pins_version", "schema_version", "audience", "mode", "max_grant_window", "ceiling", "skew", "skew_ceiling",
  "products", "trial_products", "public_keys", "plans", "store_epoch",
];

export function keyId(publicKeyHex: string): string {
  return createHash("sha256").update(Buffer.from(publicKeyHex, "hex")).digest("hex");
}

/** The parsed configuration, or null when anything is missing, unknown or malformed. */
export function parseEntitlementConfig(raw: string | undefined): EntitlementConfig | null {
  let c: any;
  try {
    c = JSON.parse(raw ?? "");
  } catch {
    return null;
  }
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && ID_RE.test(x));
  if (!c || typeof c !== "object" || Object.keys(c).sort().join() !== [...CONFIG_FIELDS].sort().join()) return null;
  if (c.pins_version !== 1 || !SCHEMA_VERSIONS.includes(c.schema_version) || !MODES.includes(c.mode)) return null;
  if (typeof c.audience !== "string" || !ID_RE.test(c.audience)) return null;
  if (!(count(c.max_grant_window) && count(c.ceiling) && c.max_grant_window > 0 && c.max_grant_window <= c.ceiling)) return null;
  if (!(count(c.skew) && count(c.skew_ceiling) && c.skew <= c.skew_ceiling)) return null;
  if (!ids(c.products) || c.products.length === 0 || !ids(c.trial_products)) return null;
  // Two keys, the one in use and a standby.
  const keys: unknown = c.public_keys;
  if (!Array.isArray(keys) || keys.length !== 2 || keys[0] === keys[1] || !keys.every((k) => typeof k === "string" && /^[0-9a-f]{64}$/.test(k))) return null;
  if (!c.plans || typeof c.plans !== "object" || Array.isArray(c.plans)) return null;
  const plans: Record<string, PlanRule> = Object.create(null);
  for (const [name, p] of Object.entries<any>(c.plans)) {
    if (!p || !["sandbox", "operator", "sovereign"].includes(p.tier) || typeof p.estate !== "boolean" || Object.keys(p).length !== 2) return null;
    plans[name] = { tier: p.tier, estate: p.estate };
  }
  if (typeof c.store_epoch !== "string" || c.store_epoch === "") return null;
  return {
    audience: c.audience,
    mode: c.mode,
    // "standalone" is never configurable: this consumer has estates, so a failed renewal removes access.
    pins: {
      schema_version: c.schema_version,
      max_grant_window: c.max_grant_window,
      skew: c.skew,
      audiences: { [c.audience]: { products: c.products, standalone: false, trial_products: c.trial_products } },
    },
    keys: Object.fromEntries((keys as string[]).map((k) => [keyId(k), k])),
    plans,
    store_epoch: c.store_epoch,
  };
}

export function entitlementConfig(): EntitlementConfig | null {
  return parseEntitlementConfig(env(ENTITLEMENT_CONFIG_VAR));
}

export type StoredRecord = StoreState & { wire: string; epoch: string; accepted_at: string };

export function entitlementKey(cfg: Pick<EntitlementConfig, "audience">, org: string): string {
  return ENTITLEMENT_PREFIX + cfg.audience + "/" + org;
}

function verifyArgs(cfg: EntitlementConfig, org: string, now: Date): Omit<VerifyArgs, "store" | "fresh_pull"> {
  return { keys: cfg.keys, pins: cfg.pins, audience: cfg.audience, organisation_id: org, mode: cfg.mode, now: Math.floor(now.getTime() / 1000) };
}

export type AcceptResult = { accepted: true; sequence: number } | { accepted: false; code: string };

/** Offer a freshly pulled record for one organisation. A refusal changes nothing. */
export async function acceptRecord(cfg: EntitlementConfig, org: string, wire: Uint8Array, now: Date = new Date()): Promise<AcceptResult> {
  const store = await portalStore();
  const key = entitlementKey(cfg, org);
  for (let attempt = 0; attempt < 8; attempt++) {
    const read = await store.getWithEtag(key);
    const prior = read?.data as StoredRecord | undefined;
    const state: StoreState | null = prior
      ? { sequence: prior.sequence, issued_at: prior.issued_at, body_sha256: prior.body_sha256, restored: prior.restored === true || prior.epoch !== cfg.store_epoch }
      : null;
    let next: StoredRecord;
    try {
      const v = verifyRecord(wire, { ...verifyArgs(cfg, org, now), store: state, fresh_pull: true });
      next = { ...v.store, wire: Buffer.from(wire).toString("latin1"), epoch: cfg.store_epoch, accepted_at: now.toISOString() };
    } catch (e) {
      if (!(e instanceof RecordError)) throw e;
      // The same record again from a fresh pull confirms a restored copy: only its restore mark is cleared.
      if (!(e.code === "equal_sequence" && prior && state!.restored)) return { accepted: false, code: e.code };
      next = { ...prior, restored: false, epoch: cfg.store_epoch };
    }
    const written = read ? await store.setJSONIfMatch(key, next, read.etag) : await store.setJSONIfNew(key, next);
    if (written) return { accepted: true, sequence: next.sequence };
  }
  return { accepted: false, code: "write_conflict" };
}

/**
 * What the record says for an organisation now.
 * entitled: a current record grants a plan. dormant / hold / ended: a record removes access.
 * none / stale / restored / invalid / unconfigured: nothing that can be relied on; no access, nothing is stopped.
 */
export type Standing = {
  state: "entitled" | "dormant" | "hold" | "ended" | "none" | "stale" | "restored" | "invalid" | "unconfigured";
  /** The tier in force; null unless entitled. */
  tier: Tier | null;
  /** Whether an estate may be provisioned, started or routed to. */
  estate: boolean;
  sequence: number | null;
  /** The refusal code behind stale or invalid. */
  code?: string;
};

const nothing = (state: Standing["state"], sequence: number | null = null, code?: string): Standing => ({
  state, tier: null, estate: false, sequence, ...(code ? { code } : {}),
});

export async function readStanding(cfg: EntitlementConfig | null, org: string, now: Date = new Date(), kv?: Pick<KV, "get">): Promise<Standing> {
  if (!cfg) return nothing("unconfigured");
  const stored = (await (kv ?? (await portalStore())).get(entitlementKey(cfg, org), { type: "json" })) as StoredRecord | null;
  if (!stored) return nothing("none");
  const seq = typeof stored.sequence === "number" ? stored.sequence : null;
  if (stored.restored === true || stored.epoch !== cfg.store_epoch) return nothing("restored", seq);
  let v;
  try {
    v = verifyRecord(Buffer.from(String(stored.wire), "latin1"), { ...verifyArgs(cfg, org, now), store: null, fresh_pull: false });
  } catch (e) {
    if (!(e instanceof RecordError)) throw e;
    return nothing(e.code === "expired" ? "stale" : "invalid", seq, e.code);
  }
  // The text must be the very record the watermark was taken from.
  if (v.store.sequence !== stored.sequence || v.store.issued_at !== stored.issued_at || v.store.body_sha256 !== stored.body_sha256) {
    return nothing("invalid", seq, "watermark_mismatch");
  }
  const b = v.body;
  if (!grantsAccess(b, cfg.pins.audiences[cfg.audience])) {
    return nothing(b.status === "hold" ? "hold" : b.status === "canceled" || b.status === "incomplete_expired" ? "ended" : "dormant", seq);
  }
  const rule = cfg.plans[b.product + "/" + b.plan];
  if (!rule) return nothing("invalid", seq, "unmapped_plan");
  // A trial never grants an estate, whatever the plan map says.
  return { state: "entitled", tier: rule.tier, estate: rule.estate && b.status !== "trialing", sequence: seq };
}

// --- the feed ------------------------------------------------------------------------------------------------------

/** A source of signed records: the wire bytes published since the last pull, oldest first. */
export type RecordFeed = { pull(): Promise<Uint8Array[]> };

let testFeed: RecordFeed | null = null;

/** Install (or clear, with null) a feed for tests. */
export function setRecordFeedForTesting(feed: RecordFeed | null): void {
  testFeed = feed;
}

/** The configured feed. No client for a live feed is built yet: outside tests there is none. */
export function recordFeed(): RecordFeed | null {
  return testFeed;
}

export type RefreshCounts = { accepted: number; refused: Record<string, number> };

/** Pull once and offer every record to the account it names. A record for no account here is refused. */
export async function refreshRecords(cfg: EntitlementConfig, feed: RecordFeed, now: Date = new Date()): Promise<RefreshCounts> {
  const out: RefreshCounts = { accepted: 0, refused: {} };
  const refuse = (code: string) => (out.refused[code] = (out.refused[code] ?? 0) + 1);
  for (const wire of await feed.pull()) {
    let named: unknown;
    try {
      named = (parseWire(wire).record as any)?.organisation_id; // unverified: used only to find the account
    } catch {
      refuse("schema");
      continue;
    }
    const user = typeof named === "string" && /^[A-Za-z0-9-]{1,128}$/.test(named) ? await getUserById(named) : null;
    if (!user) {
      refuse("unknown_organisation");
      continue;
    }
    const r = await acceptRecord(cfg, organisationId(user), wire, now);
    if (r.accepted) out.accepted++;
    else refuse(r.code);
  }
  return out;
}
