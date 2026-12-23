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

/** An audit row names one legacy key and one organisation. Anything else is unreadable: it could stand for any record. */
function isAuditRow(row: any): row is MigrationAudit {
  return typeof row?.from_key === "string" && row.from_key.startsWith(LEGACY_ESTATES_PREFIX) && typeof row.organisation_id === "string";
}

const LEGACY_STATUSES: readonly string[] = ["pending_manual", "provisioning", "ready", "suspended", "error"];

export type EstateCounts = {
  accounts: number;
  legacy_records: number;
  legacy_by_status: Record<string, number>;
  released_copies: number;
  org_records: number;
  /** Organisation records that cannot be read or do not validate. */
  org_records_invalid: number;
  /** Audit rows that cannot be read as a legacy key and an organisation. */
  unreadable_audit_rows: number;
  migrated: number;
  not_migrated: number;
  /** Audit rows with a valid organisation record whose legacy record no longer matches it, by reason. */
  drift: Record<string, number>;
  /** Estate ids held by more than one organisation record. */
  duplicate_estate_ids: number;
  /** Hosts named by more than one organisation record. */
  duplicate_hosts: number;
  /** Legacy records named by more than one audit row. */
  legacy_keys_audited_twice: number;
  /** Valid organisation records that no audit row of their own stands for. */
  unaudited_org_records: number;
  /** Audit rows with no valid organisation record, or filed under another organisation's key. */
  orphan_audit_rows: number;
  /**
   * Every organisation record is valid and audited, every audit row is readable and has its record, as many records are
   * audited as legacy records are migrated, every legacy record is migrated (there may be none), and there is no drift,
   * shared estate id, shared host or legacy record audited twice.
   */
  gate_met: boolean;
};

/**
 * Why a migrated record no longer stands for its legacy record, or null when it still does.
 * The audit row's legacy_sha256 is evidence of what was migrated and is deliberately not compared here: the health tick
 * rewrites every ready legacy record every 2 minutes, so the whole-record hash changes although nothing that was
 * migrated has. Only what the migration depends on is compared.
 */
function driftOf(legacy: any, record: OrgEstateRecord, fromKey: string): string | null {
  if (legacy === null) return "legacy_missing";
  if (typeof legacy !== "object") return "unreadable";
  if (legacy.user_id !== fromKey.slice(LEGACY_ESTATES_PREFIX.length)) return "user_mismatch";
  if (legacy.status !== "ready") return "not_ready";
  if (legacy.suspend_pending) return "suspend_pending";
  if (legacy.resume_pending) return "resume_pending";
  if (legacy.test_hold) return "test_hold";
  if (record.host !== legacy.app + ".fly.dev") return "app_changed";
  if (record.ready_at !== Math.floor(Date.parse(legacy.ready_at) / 1000)) return "ready_at_changed";
  return null;
}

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
  const valid = new Map<string, OrgEstateRecord>();
  const estateIds = new Map<string, number>();
  const hosts = new Map<string, number>();
  const tally = (seen: Map<string, number>, v: unknown) => {
    if (typeof v === "string") seen.set(v, (seen.get(v) ?? 0) + 1);
  };
  for (const key of orgKeys) {
    const id = key.slice(ORG_ESTATES_PREFIX.length);
    const stored = await read(kv, key); // an invalid record still holds its estate id and host
    tally(estateIds, stored?.estate_id);
    tally(hosts, stored?.host);
    try {
      const record = await getOrgEstate(id, kv);
      if (record) valid.set(id, record);
    } catch (err) {
      if (!(err instanceof OrgEstateRefused) && !(err instanceof SyntaxError)) throw err;
    }
  }
  const audited = new Set<string>();
  const drift: Record<string, number> = {};
  const named = new Map<string, number>(); // audit rows per legacy key, whether or not the row counts
  const rowed = new Set<string>(); // valid organisation records with an audit row of their own
  let unreadableRows = 0;
  let orphanRows = 0;
  for (const key of await keys(MIGRATION_AUDIT_PREFIX)) {
    const row: unknown = await read(kv, key);
    if (!isAuditRow(row)) {
      unreadableRows++;
      continue;
    }
    named.set(row.from_key, (named.get(row.from_key) ?? 0) + 1);
    if (!valid.has(row.organisation_id) || key !== auditKey(row.organisation_id)) {
      orphanRows++;
      continue;
    }
    rowed.add(row.organisation_id);
    const reason = driftOf(await read(kv, row.from_key), valid.get(row.organisation_id)!, row.from_key);
    if (reason === null) audited.add(row.from_key);
    else drift[reason] = (drift[reason] ?? 0) + 1;
  }
  const shared = (seen: Map<string, number>) => [...seen.values()].filter((n) => n > 1).length;
  const duplicates = shared(estateIds);
  const duplicateHosts = shared(hosts);
  const auditedTwice = shared(named);
  const unaudited = valid.size - rowed.size;
  const migrated = legacy.filter((k) => audited.has(k)).length;
  return {
    accounts: (await keys("users/")).length,
    legacy_records: legacy.length,
    legacy_by_status: byStatus,
    released_copies: (await keys(RELEASED_ESTATES_PREFIX)).length,
    org_records: orgKeys.length,
    org_records_invalid: orgKeys.length - valid.size,
    unreadable_audit_rows: unreadableRows,
    migrated,
    not_migrated: legacy.length - migrated,
    drift,
    duplicate_estate_ids: duplicates,
    duplicate_hosts: duplicateHosts,
    legacy_keys_audited_twice: auditedTwice,
    unaudited_org_records: unaudited,
    orphan_audit_rows: orphanRows,
    gate_met:
      migrated === legacy.length && orgKeys.length === valid.size && unreadableRows === 0 &&
      unaudited === 0 && orphanRows === 0 && rowed.size === migrated &&
      Object.keys(drift).length === 0 && duplicates === 0 && duplicateHosts === 0 && auditedTwice === 0,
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
  // One organisation, one estate, one estate id (the worker files its records by estate id alone), one host: legacy
  // records that would share an organisation, an estate id or a host are all refused.
  const hostUses = new Map<string, number>();
  const uses = new Map<string, number>();
  const estateUses = new Map<string, number>();
  for (const key of keys) {
    const userId = key.slice(LEGACY_ESTATES_PREFIX.length);
    const m = Object.hasOwn(mapping, userId) ? mapping[userId] : undefined;
    if (m?.organisation_id) uses.set(m.organisation_id, (uses.get(m.organisation_id) ?? 0) + 1);
    if (m?.estate_id) estateUses.set(m.estate_id, (estateUses.get(m.estate_id) ?? 0) + 1);
    const app = m ? (await read(kv, key))?.app : undefined;
    if (typeof app === "string") hostUses.set(app + ".fly.dev", (hostUses.get(app + ".fly.dev") ?? 0) + 1);
  }
  // Estate ids and hosts already filed, with the organisation keys that hold them; an invalid record still holds its own.
  // A record that cannot be read at all may hold any, so then nothing is migrated.
  const held = new Map<unknown, string[]>();
  const heldHosts = new Map<unknown, string[]>();
  let unreadable = false;
  for (const b of (await kv.list({ prefix: ORG_ESTATES_PREFIX })).blobs) {
    const stored = await read(kv, b.key);
    if (stored === undefined) unreadable = true;
    else {
      const id = b.key.slice(ORG_ESTATES_PREFIX.length);
      held.set(stored?.estate_id, [...(held.get(stored?.estate_id) ?? []), id]);
      heldHosts.set(stored?.host, [...(heldHosts.get(stored?.host) ?? []), id]);
    }
  }
  // The audit keys that already name each legacy key: one legacy record is migrated to one organisation only. An
  // unreadable row may name any of them, so then nothing is migrated.
  const namedBy = new Map<unknown, string[]>();
  let unreadableAudit = false;
  for (const b of (await kv.list({ prefix: MIGRATION_AUDIT_PREFIX })).blobs) {
    const row = await read(kv, b.key);
    if (!isAuditRow(row)) unreadableAudit = true;
    else namedBy.set(row.from_key, [...(namedBy.get(row.from_key) ?? []), b.key]);
  }
  for (const key of keys) {
    try {
      const userId = key.slice(LEGACY_ESTATES_PREFIX.length);
      const legacy = await read(kv, key);
      const record = convert(userId, legacy, mapping);
      const org = record.organisation_id;
      if ((uses.get(org) ?? 0) > 1) throw new OrgEstateRefused("duplicate_organisation");
      if (unreadable) throw new OrgEstateRefused("unreadable_org_record");
      if (unreadableAudit) throw new OrgEstateRefused("unreadable_audit_row");
      // A row under this organisation's own audit key is judged below (a different estate id is then a record conflict).
      if (namedBy.get(key)?.some((k) => k !== auditKey(org))) throw new OrgEstateRefused("legacy_already_migrated");
      if ((estateUses.get(record.estate_id) ?? 0) > 1 || held.get(record.estate_id)?.some((other) => other !== org)) {
        throw new OrgEstateRefused("duplicate_estate");
      }
      if ((hostUses.get(record.host) ?? 0) > 1 || heldHosts.get(record.host)?.some((other) => other !== org)) {
        throw new OrgEstateRefused("duplicate_host");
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
