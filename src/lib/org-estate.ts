// Force-Field Console - the organisation-keyed estate record (C-W4-18), the Console's projection type.
// The fields are the C4 contract's section 1 (vendored cases: worker-service/contracts/C4-estate-records.json). The
// value sets come from the worker's types, so there is one profile table. Times are integer UTC epoch seconds.
//
// Keys: "org_estates/<organisation id>". The legacy records stay under "estates/<user id>"; the two prefixes are
// disjoint, so an organisation id and a user id can never name the same record.
//
// SEAM (C-W2-11): nothing here says where an organisation id comes from. The caller supplies it; it is checked for form
// only. Joining a sign-in or a user to an organisation is not built.
//
// Fails closed: a record that does not validate (no profile, an unknown profile, ...) is refused on write and on read.
// Nothing in the running app reads or writes these records yet (additive until C-W4-21).

import { PROFILES, STATES, STOP_REASONS, type EstateRecord } from "../../worker-service/src/lifetime/types";
import { portalStore, type KV } from "./store";

/** The C4 section 1 fields; the worker's own extension fields are not part of the projection. */
export type OrgEstateRecord = Pick<EstateRecord,
  | "organisation_id" | "estate_id" | "purchase_key" | "profile" | "display_name" | "host" | "state" | "stop_reason"
  | "ready_at" | "expires_at" | "stopped_at" | "destroy_after" | "destroy_hold" | "dispute_open"
  | "notice_t14_sent_at" | "notice_t1_sent_at" | "notice_stop_sent_at" | "notice_export_window_sent_at"
  | "export" | "tombstone" | "custom_address">;

export const ORG_ESTATES_PREFIX = "org_estates/";

export class OrgEstateRefused extends Error {
  constructor(readonly code: string) {
    super("organisation estate record refused: " + code);
  }
}

// The grammar the signed records use for an organisation id ("org-" then lower case, digits, . _ -), at most 128.
const ORG_ID = /^org-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
export function isOrganisationId(v: unknown): v is string {
  return typeof v === "string" && v.length <= 128 && ORG_ID.test(v);
}

export function orgEstateKey(organisationId: string): string {
  if (!isOrganisationId(organisationId)) throw new OrgEstateRefused("organisation_id");
  return ORG_ESTATES_PREFIX + organisationId;
}

const SANDBOX_SECONDS = 30 * 86_400; // C4 section 1: a Sandbox expires 30 days after ready
const MAX_EPOCH_S = 99_999_999_999; // above this a value is milliseconds read as seconds
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTime = (v: unknown): boolean => v === null || (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_EPOCH_S);
const oneOf = (set: readonly string[], v: unknown): boolean => typeof v === "string" && set.includes(v);

const TIMES = [
  "ready_at", "expires_at", "stopped_at", "destroy_after", "notice_t14_sent_at", "notice_t1_sent_at",
  "notice_stop_sent_at", "notice_export_window_sent_at",
] as const;
const BEFORE_ANY_STOP: readonly string[] = ["provisioning", "provision-failed", "running"];

/** The record with exactly the projected fields, or OrgEstateRefused naming the first field that is wrong. */
export function parseOrgEstate(input: unknown): OrgEstateRecord {
  const refuse = (code: string): never => { throw new OrgEstateRefused(code); };
  if (!isObject(input)) return refuse("not_a_record");
  const r = input;
  if (!oneOf(PROFILES, r.profile)) refuse("profile");
  if (!isOrganisationId(r.organisation_id)) refuse("organisation_id");
  for (const f of ["estate_id", "purchase_key", "display_name", "host"] as const) if (!isText(r[f])) refuse(f);
  if (!oneOf(STATES, r.state)) refuse("state");
  if (!(r.stop_reason === null || oneOf(STOP_REASONS, r.stop_reason))) refuse("stop_reason");
  if (r.stop_reason !== null && BEFORE_ANY_STOP.includes(r.state as string)) refuse("stop_reason");
  for (const f of TIMES) if (!isTime(r[f])) refuse(f);
  if (r.expires_at !== null && (r.profile !== "sandbox" || r.ready_at === null || r.expires_at !== (r.ready_at as number) + SANDBOX_SECONDS)) {
    refuse("expires_at");
  }
  const hold = r.destroy_hold;
  if (!(hold === null || (isObject(hold) && isText(hold.reason) && isText(hold.set_by) && isTime(hold.until)))) refuse("destroy_hold");
  if (typeof r.dispute_open !== "boolean" || r.dispute_open !== (r.stop_reason === "dispute")) refuse("dispute_open");
  const exp = r.export;
  if (!(isObject(exp) && isText(exp.state) && isTime(exp.built_at))) refuse("export");
  if (!(r.tombstone === null || isObject(r.tombstone))) refuse("tombstone");
  if (typeof r.custom_address !== "boolean") refuse("custom_address");
  const v = r as unknown as OrgEstateRecord;
  return {
    organisation_id: v.organisation_id, estate_id: v.estate_id, purchase_key: v.purchase_key, profile: v.profile,
    display_name: v.display_name, host: v.host, state: v.state, stop_reason: v.stop_reason, ready_at: v.ready_at,
    expires_at: v.expires_at, stopped_at: v.stopped_at, destroy_after: v.destroy_after,
    destroy_hold: v.destroy_hold && { reason: v.destroy_hold.reason, set_by: v.destroy_hold.set_by, until: v.destroy_hold.until },
    dispute_open: v.dispute_open, notice_t14_sent_at: v.notice_t14_sent_at, notice_t1_sent_at: v.notice_t1_sent_at,
    notice_stop_sent_at: v.notice_stop_sent_at, notice_export_window_sent_at: v.notice_export_window_sent_at,
    export: { state: v.export.state, built_at: v.export.built_at }, tombstone: v.tombstone, custom_address: v.custom_address,
  };
}

/** The stored record; null when there is none. An invalid record, or one filed under another organisation, throws. */
export async function getOrgEstate(organisationId: string, kv?: Pick<KV, "get">): Promise<OrgEstateRecord | null> {
  const key = orgEstateKey(organisationId);
  const stored = await (kv ?? (await portalStore())).get(key, { type: "json" });
  if (stored === null || stored === undefined) return null;
  const record = parseOrgEstate(stored);
  if (record.organisation_id !== organisationId) throw new OrgEstateRefused("organisation_id_mismatch");
  return record;
}

/** Create only: true when written, false when the organisation already has a record (which is left as it is). */
export async function createOrgEstate(record: unknown, kv?: Pick<KV, "setJSONIfNew">): Promise<boolean> {
  const valid = parseOrgEstate(record);
  return (kv ?? (await portalStore())).setJSONIfNew(orgEstateKey(valid.organisation_id), valid);
}
