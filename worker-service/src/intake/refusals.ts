// The job types (ADR-0165 D4a) and the one table of refusal codes (C5 OPEN-2, owned by C-W4-51). README cites it.
// There is deliberately no `destroy` type (D4a: destruction is only the worker's own scheduled act, ADR-0170).
// `handoff` (D8) and `gateway-credential` (D7) are later items and are refused as unknown until then.

export const JOB_TYPES = ["provision", "status", "set-customer-key", "upgrade", "resume"] as const;
export type JobType = (typeof JOB_TYPES)[number];

/** Types for which the organisation's signed entitlement record is pulled and must grant (D4a). */
export const NEEDS_RECORD: ReadonlySet<JobType> = new Set(["provision", "upgrade", "resume"]);

/** code -> the check that returns it (C5 section 2 numbering; 0 = before check 1). */
export const REFUSALS = {
  intake_unconfigured: 0,
  job_malformed: 0,
  job_unknown_key: 1,
  job_wrong_purpose: 1,
  job_key_retired: 1,
  job_bad_signature: 1,
  job_wrong_audience: 2,
  job_expired: 3,
  job_not_yet_valid: 3,
  job_lifetime_too_long: 3,
  job_replayed: 4,
  job_unknown_type: 5,
  job_fields_invalid: 5,
  estate_not_bound: 5,
  proof_missing: 6,
  proof_max_age_unset: 6,
  proof_unverifiable: 6,
  proof_refused: 6,
  audience_unset: 7,
  entitlement_unconfigured: 7,
  feed_unavailable: 7,
  record_absent: 7,
  record_unverifiable: 7,
  record_wrong_audience: 7,
  record_mismatch: 7,
  record_stale: 7,
  record_unpaid: 7,
  lease_lost: 8,
} as const;
export type RefusalCode = keyof typeof REFUSALS;
