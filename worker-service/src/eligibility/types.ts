// Image eligibility (C-W4-17; ADR-0182 D1, D2, D4, D6; ADR-0184 K4, K3b (g), Amendment 1 (v); ADR-0166 D2, A8).
// Shared types. Every refusal carries the name of the ADR test that covers it.

export const INDEX_PAYLOAD_TYPE = "application/vnd.force-field.estate-release-index.v1+json";
export const INDEX_TYPE = "ff.estate-release-index.v1";

export type Code =
  // ADR-0166 D6 and ADR-0182 D1/D2/D4/D6
  | "elig-pass" | "elig-no-w7b" | "elig-no-record" | "elig-bad-sig" | "elig-wrong-type" | "elig-dup-key"
  | "elig-noncanonical" | "elig-unknown-field" | "elig-seq-range" | "elig-dup-entry" | "elig-threshold"
  | "elig-key-unknown" | "elig-key-revoked" | "elig-policy-absent" | "elig-ttl-unset" | "elig-expired"
  | "elig-future-issued" | "elig-ttl-too-long" | "elig-clock-unset" | "elig-seq-replay" | "elig-seq-fork"
  | "elig-pin-restore-below-audit" | "elig-pin-deploy-lowered" | "elig-pin-empty-store" | "elig-pin-store-unreadable"
  | "elig-pin-audit-unreadable" | "elig-withdrawn-pinned" | "elig-tag" | "elig-label-mismatch" | "elig-stage"
  | "elig-case-unknown" | "elig-state-not-eligible" | "elig-withdrawn" | "elig-floor-rollback" | "elig-bound-mismatch"
  | "elig-rollback-bound" | "elig-rollback-live-unknown" | "elig-no-safe-target" | "elig-flycast"
  // ADR-0184 K4 and Amendment 1 (v)
  | "elig-floor-above-image" | "elig-floor-ceiling-unset" | "elig-floor-no-target" | "elig-withdrawn-digests-malformed"
  // ADR-0184 K3b (g), deploy path
  | "worker-deploy-stale-policy"
  // Not named by an ADR test; fail-closed catch-alls added here (see README "Eligibility").
  | "elig-malformed" | "elig-pin-record-unreadable" | "elig-not-open" | "elig-internal-error";

export interface Refusal { ok: false; code: Code; detail: string }
export interface Pass<T> { ok: true; value: T }
export type Result<T> = Pass<T> | Refusal;

export const refuse = (code: Code, detail: string): Refusal => ({ ok: false, code, detail });
export const pass = <T>(value: T): Pass<T> => ({ ok: true, value });

/** Thrown at open (start) when an A8 start check refuses. */
export class EligibilityError extends Error {
  constructor(readonly code: Code, detail: string) { super(`${code}: ${detail}`); }
}

export type EntryState = "canary" | "eligible" | "held" | "withdrawn";

export interface IndexEntry {
  digest: string; source_rev: string; release_seq: number; stage: string; case: string; allowlist_digest: string;
  floor_version: number; state: EntryState; withdrawn_ref: string | null; reads: string[]; writes: string[];
  rollback_bound: number; not_reversible: string[]; proof: Record<string, unknown>; canary_ref: string | null;
}

export interface ReleaseIndex {
  type: string; seq: number; issued_at: string; expires: string; floor: number; baseline_formats_digest: string;
  d9_determination_ref: string; d9_resolution_ref: string | null; entries: IndexEntry[]; withdrawn_digests: string[];
}

/** (key epoch, seq), compared in that order (ADR-0182 D2 "Pin"). */
export interface Pair { epoch: number; seq: number }

export interface VerifiedIndex { index: ReleaseIndex; pair: Pair; payloadHash: string }

/** The A8 durable record: pinned floor and pair, and the withdrawn set. Kept in its own file, apart from the audit log. */
export interface PinRecord {
  floor: number | null; epoch: number | null; seq: number | null; payload_hash: string | null; withdrawn: string[];
}

export interface PinStore {
  /** null when the record does not exist (lost); throws when it exists and cannot be read. */
  read(): PinRecord | null;
  write(rec: PinRecord): void;
}

/** The release-index store as the worker sees it (registry, `estate-release-index`, pulled with c4). Throws if unreadable. */
export interface IndexSource { read(): Promise<Uint8Array[]> }

/** Facts read from the registry by digest. Throws if unreadable. */
export interface ImageFacts { label(digest: string): Promise<{ stage: string; case: string } | null> }

/** Facts read from the Fly API for one estate. Each throws if unreadable. */
export interface EstateFacts {
  /** The live image digest, or null when there is none or it is not a digest. */
  liveImage(estate: string): Promise<string | null>;
  /** Count of private (Flycast) addresses allocated to the estate's app. */
  privateAddressCount(estate: string): Promise<number>;
}

/** What the worker image carries (ADR-0182 D4: the trust policy is built into the digest-pinned image; ADR-0184 K4). */
export interface ImageTrust { policy: Uint8Array | null; floorCeiling: number | null }

/** A pin value supplied by deployment (A8): accepted only if it equals the store's maximum. */
export interface DeploySuppliedPin { floor?: number; epoch?: number; seq?: number; withdrawn?: string[] }

export interface Alert { code: string; payload_hash?: string; epoch?: number; seq?: number; detail: string }

export interface ImageRequest { action: "provision" | "upgrade"; estate: string; image: string }

export interface Decision { ok: boolean; code: Code; detail: string; digest?: string; pair?: Pair }
