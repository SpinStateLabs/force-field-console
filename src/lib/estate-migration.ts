// Force-Field Console - count legacy estate records, and migrate them to organisation-keyed records (C-W4-18).
//
// countEstates is READ ONLY (get and list) and returns counts, no id, e-mail or name.
// migrateEstates is a DRY RUN unless `apply` is set. It never changes or deletes a legacy record. It classifies nothing
// by guesswork: the operator's mapping says which organisation, estate id, profile and display name each legacy record
// gets (SEAM for C-W2-11: the organisation id is an input, never derived from the user). A record with no mapping, or in
// a state whose new form is not known, is refused. Each migrated record gets one audit row.

import { createHash } from "node:crypto";
import type { Estate } from "./estates";
import { RELEASED_ESTATES_PREFIX } from "./estates";
import { createOrgEstate, getOrgEstate, isOrganisationId, ORG_ESTATES_PREFIX, OrgEstateRefused, parseOrgEstate, type OrgEstateRecord } from "./org-estate";
import type { KV } from "./store";

export const LEGACY_ESTATES_PREFIX = "estates/";
export const MIGRATION_AUDIT_PREFIX = "org_estate_audit/";

/** Keyed by legacy user id. */
export type EstateMapping = Record<string, { organisation_id: string; estate_id: string; profile: string; display_name: string }>;
export type MigrationAudit = { at: string; from_key: string; organisation_id: string; profile: string; legacy_sha256: string };

type ReadKV = Pick<KV, "get" | "list">;

/** A stored JSON value, or undefined when it cannot be read as JSON. */
async function read(kv: Pick<KV, "get">, key: string): Promise<any> {
  try {
    return await kv.get(key, { type: "json" });
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

const auditKey = (organisationId: string) => MIGRATION_AUDIT_PREFIX + organisationId;

const LEGACY_STATUSES: readonly string[] = ["pending_manual", "provisioning", "ready", "suspended", "error"];

export type EstateCounts = {
  accounts: number;
  legacy_records: number;
  legacy_by_status: Record<string, number>;
  released_copies: number;
  org_records: number;
  org_records_invalid: number;
  migrated: number;
  not_migrated: number;
  /** Zero legacy records, or every one of them has a valid organisation record and its audit row. */
  gate_met: boolean;
};

export async function countEstates(kv: ReadKV): Promise<EstateCounts> {
  const keys = async (prefix: string) => (await kv.list({ prefix })).blobs.map((b) => b.key);
  const legacy = await keys(LEGACY_ESTATES_PREFIX);
  const byStatus: Record<string, number> = {};
  for (const key of legacy) {
    const status = (await read(kv, key))?.status;
    const name = LEGACY_STATUSES.includes(status) ? status : "unreadable";
    byStatus[name] = (byStatus[name] ?? 0) + 1;
  }
  const orgKeys = await keys(ORG_ESTATES_PREFIX);
  const valid = new Set<string>();
  for (const key of orgKeys) {
    const id = key.slice(ORG_ESTATES_PREFIX.length);
    try {
      if (await getOrgEstate(id, kv)) valid.add(id);
    } catch (err) {
      if (!(err instanceof OrgEstateRefused) && !(err instanceof SyntaxError)) throw err;
    }
  }
  const audited = new Set<string>();
  for (const key of await keys(MIGRATION_AUDIT_PREFIX)) {
    const row = (await read(kv, key)) as MigrationAudit | undefined;
    if (row && valid.has(row.organisation_id) && key === auditKey(row.organisation_id)) audited.add(row.from_key);
  }
  const migrated = legacy.filter((k) => audited.has(k)).length;
  return {
    accounts: (await keys("users/")).length,
    legacy_records: legacy.length,
    legacy_by_status: byStatus,
    released_copies: (await keys(RELEASED_ESTATES_PREFIX)).length,
    org_records: orgKeys.length,
    org_records_invalid: orgKeys.length - valid.size,
    migrated,
    not_migrated: legacy.length - migrated,
    gate_met: migrated === legacy.length,
  };
}

/**
 * The new record for one legacy record, or why it cannot be made. Only a settled `ready` estate is migrated: the legacy
 * record holds no stop reason from the new set, so a suspended or unfinished one is left for an operator.
 */
function convert(userId: string, legacy: any, mapping: EstateMapping): OrgEstateRecord {
  const refuse = (code: string): never => { throw new OrgEstateRefused(code); };
  const e = legacy as Estate | undefined;
  if (!e || typeof e !== "object" || e.user_id !== userId || typeof e.app !== "string" || !/^[a-z0-9-]+$/.test(e.app)) refuse("unreadable_legacy_record");
  if (!Object.hasOwn(mapping, userId)) refuse("unmapped");
  const m = mapping[userId]!;
  if (!isOrganisationId(m?.organisation_id)) refuse("organisation_id");
  // A legacy dedicated estate belongs to a paying account; it is never a Sandbox.
  if (m.profile === "sandbox") refuse("sandbox_profile");
  const l = e as Estate;
  if (l.status !== "ready" || l.suspend_pending || l.resume_pending || l.test_hold) refuse("unsupported_state");
  const readyMs = Date.parse(l.ready_at ?? "");
  return parseOrgEstate({
    organisation_id: m.organisation_id, estate_id: m.estate_id, purchase_key: "org:" + m.organisation_id,
    profile: m.profile, display_name: m.display_name, host: l.app + ".fly.dev", state: "running", stop_reason: null,
    ready_at: Math.floor(readyMs / 1000), /* no ready time: NaN, refused by the parser */ expires_at: null, stopped_at: null, destroy_after: null, destroy_hold: null,
    dispute_open: false, notice_t14_sent_at: null, notice_t1_sent_at: null, notice_stop_sent_at: null,
    notice_export_window_sent_at: null, export: { state: "none", built_at: null }, tombstone: null, custom_address: false,
  });
}

export type MigrationResult = {
  applied: boolean;
  legacy_records: number;
  /** Would be migrated (dry run), or were migrated by this run. */
  migrated: number;
  already_migrated: number;
  refused: Record<string, number>;
};

export async function migrateEstates(
  kv: Pick<KV, "get" | "list" | "setJSONIfNew">,
  mapping: EstateMapping,
  opts: { apply?: boolean; now?: Date } = {},
): Promise<MigrationResult> {
  const apply = opts.apply === true;
  const keys = (await kv.list({ prefix: LEGACY_ESTATES_PREFIX })).blobs.map((b) => b.key);
  const result: MigrationResult = { applied: apply, legacy_records: keys.length, migrated: 0, already_migrated: 0, refused: {} };
  // One organisation, one estate, one estate id (the worker files its records by estate id alone): legacy records that
  // are mapped to the same organisation or the same estate id are all refused.
  const uses = new Map<string, number>();
  const estateUses = new Map<string, number>();
  for (const key of keys) {
    const userId = key.slice(LEGACY_ESTATES_PREFIX.length);
    const m = Object.hasOwn(mapping, userId) ? mapping[userId] : undefined;
    if (m?.organisation_id) uses.set(m.organisation_id, (uses.get(m.organisation_id) ?? 0) + 1);
    if (m?.estate_id) estateUses.set(m.estate_id, (estateUses.get(m.estate_id) ?? 0) + 1);
  }
  // Estate ids already filed, with the organisation keys that hold them; an invalid record still holds its id. A record
  // that cannot be read at all may hold any id, so then nothing is migrated.
  const held = new Map<unknown, string[]>();
  let unreadable = false;
  for (const b of (await kv.list({ prefix: ORG_ESTATES_PREFIX })).blobs) {
    const stored = await read(kv, b.key);
    if (stored === undefined) unreadable = true;
    else held.set(stored?.estate_id, [...(held.get(stored?.estate_id) ?? []), b.key.slice(ORG_ESTATES_PREFIX.length)]);
  }
  for (const key of keys) {
    try {
      const userId = key.slice(LEGACY_ESTATES_PREFIX.length);
      const legacy = await read(kv, key);
      const record = convert(userId, legacy, mapping);
      const org = record.organisation_id;
      if ((uses.get(org) ?? 0) > 1) throw new OrgEstateRefused("duplicate_organisation");
      if (unreadable) throw new OrgEstateRefused("unreadable_org_record");
      if ((estateUses.get(record.estate_id) ?? 0) > 1 || held.get(record.estate_id)?.some((other) => other !== org)) {
        throw new OrgEstateRefused("duplicate_estate");
      }
      const existing = await getOrgEstate(org, kv);
      const audit = (await read(kv, auditKey(org))) as MigrationAudit | null | undefined;
      if (audit !== null && (audit?.from_key !== key || !existing)) throw new OrgEstateRefused("audit_conflict");
      if (existing && JSON.stringify(existing) !== JSON.stringify(record)) throw new OrgEstateRefused("record_conflict");
      if (existing && audit) {
        result.already_migrated++;
        continue;
      }
      if (apply) {
        if (!existing && !(await createOrgEstate(record, kv))) throw new OrgEstateRefused("record_conflict");
        // Record first: an audit row never claims a record that was not written. A run that stops between the two is
        // finished by the next one (existing and equal, no audit row).
        const row: MigrationAudit = {
          at: (opts.now ?? new Date()).toISOString(), from_key: key, organisation_id: org, profile: record.profile,
          legacy_sha256: createHash("sha256").update(JSON.stringify(legacy)).digest("hex"),
        };
        if (!(await kv.setJSONIfNew(auditKey(org), row))) throw new OrgEstateRefused("audit_conflict");
      }
      result.migrated++;
    } catch (err) {
      const code = err instanceof OrgEstateRefused ? err.code : err instanceof SyntaxError ? "unreadable_org_record" : null;
      if (code === null) throw err;
      result.refused[code] = (result.refused[code] ?? 0) + 1;
    }
  }
  return result;
}
