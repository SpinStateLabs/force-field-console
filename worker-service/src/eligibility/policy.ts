// Trust policy (ADR-0182 D4; ADR-0184 Amendment 1 (viii), (ix); K3 "Revocation is monotonic"). The policy is built into
// the digest-pinned worker image; the worker never reads one at run time from anywhere else. Any defect refuses the
// whole policy (`elig-policy-absent`), so every image is refused.
//
// The file format is this module's (ADR-0182 names the fields, not their encoding): see README "Eligibility".
import { createPublicKey, type KeyObject } from "node:crypto";
import { JsonDupKey, isObject, parseStrict, utf8, type Json } from "./json";
import { pass, refuse, type Result } from "./types";

export const POLICY_TYPE = "ff.estate-trust-policy.v1";

const FIELDS = ["type", "keys", "signing_key_id", "revoked_key_ids", "threshold", "max_ttl_s", "skew_s",
  "reissue_interval_s", "genesis_seq", "adapt_caddy_digest", "ignored_withdrawals", "reattest_c0"] as const;
const KEY_FIELDS = ["keyid", "public_key", "epoch"] as const;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface PolicyKey { keyid: string; publicKey: KeyObject; raw: string; epoch: number; revoked: boolean }

export interface TrustPolicy {
  keys: Map<string, PolicyKey>;
  signingKeyId: string;
  revoked: string[];
  threshold: number;
  maxTtlS: number | null;
  skewS: number | null;
  reissueIntervalS: number | null;
  genesisSeq: number | null;
  reattestC0: string | null;
}

const posInt = (v: Json | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const optPosInt = (v: Json | undefined): v is number | null => v === null || posInt(v);
const isStrList = (v: Json | undefined): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0) && new Set(v).size === v.length;

/** Parse and check the policy. Every failure is `elig-policy-absent` (ADR-0182 D4 policy refusals). */
export function parsePolicy(bytes: Uint8Array | null): Result<TrustPolicy> {
  const bad = (why: string) => refuse("elig-policy-absent", `trust policy ${why}`);
  if (!bytes || bytes.length === 0) return bad("absent");
  let v: Json;
  try { v = parseStrict(utf8(bytes)); } catch (e) { return bad(e instanceof JsonDupKey ? "has a duplicate key" : "unparseable"); }
  if (!isObject(v)) return bad("not an object");
  for (const k of Object.keys(v)) if (!(FIELDS as readonly string[]).includes(k)) return bad(`has unknown field ${k}`);
  for (const k of FIELDS) if (!(k in v)) return bad(`lacks ${k}`);
  if (v.type !== POLICY_TYPE) return bad("has the wrong type");
  if (!Array.isArray(v.keys)) return bad("keys is not a list");
  if (!isStrList(v.revoked_key_ids)) return bad("revoked_key_ids is not a list of distinct key-ids");
  const revoked = v.revoked_key_ids;
  // reattest_c0 (Amendment 1 (viii)): present, null or an FFE commit id.
  if (!(v.reattest_c0 === null || (typeof v.reattest_c0 === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v.reattest_c0)))) {
    return bad("reattest_c0 is absent or unparseable");
  }
  const keys = new Map<string, PolicyKey>();
  let lastEpoch = 0;
  for (const k of v.keys) {
    if (!isObject(k)) return bad("has a key that is not an object");
    for (const f of Object.keys(k)) if (!(KEY_FIELDS as readonly string[]).includes(f)) return bad(`key has unknown field ${f}`);
    if (typeof k.keyid !== "string" || k.keyid.length === 0) return bad("has a key with no key-id");
    if (keys.has(k.keyid)) return bad(`lists key-id ${k.keyid} twice`);
    if (!posInt(k.epoch)) return bad(`key ${k.keyid} has no epoch`);
    // Keys are listed in the order they were added; each epoch is above every earlier one, revoked ones included.
    if (k.epoch <= lastEpoch) return bad(`key ${k.keyid} epoch is not above every earlier epoch`);
    lastEpoch = k.epoch;
    if (typeof k.public_key !== "string") return bad(`key ${k.keyid} has no public key`);
    const raw = Buffer.from(k.public_key, "base64");
    if (raw.length !== 32 || raw.toString("base64") !== k.public_key) return bad(`key ${k.keyid} public key is not 32 bytes of base64`);
    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
    } catch { return bad(`key ${k.keyid} public key is not Ed25519`); }
    keys.set(k.keyid, { keyid: k.keyid, publicKey, raw: k.public_key, epoch: k.epoch, revoked: revoked.includes(k.keyid) });
  }
  // A revoked key-id keeps its public key and epoch in the policy (Amendment 1 (i), D4 append).
  for (const r of revoked) if (!keys.has(r)) return bad(`revoked key-id ${r} is not listed with its key and epoch`);
  // A revoked key's public key is never reused under another key-id (a revocation could otherwise be undone by renaming).
  for (const k of keys.values()) {
    if (k.revoked && [...keys.values()].some((o) => o.keyid !== k.keyid && o.raw === k.raw)) {
      return bad(`revoked key-id ${k.keyid}'s public key is reused under another key-id`);
    }
  }
  const active = [...keys.values()].filter((k) => !k.revoked);
  if (active.length === 0) return bad("has no active key");
  if (typeof v.signing_key_id !== "string" || !active.some((k) => k.keyid === v.signing_key_id)) {
    return bad("signing_key_id is not an active key-id");
  }
  if (!posInt(v.threshold)) return bad("threshold is unset or below 1");
  const distinct = new Set(active.map((k) => k.raw)).size;
  if (v.threshold > distinct) return bad("threshold is above the number of active keys with distinct public keys");
  for (const f of ["max_ttl_s", "skew_s", "reissue_interval_s", "genesis_seq"] as const) {
    if (!optPosInt(v[f])) return bad(`${f} is not a positive integer or null`);
  }
  // D4 fields the release job uses: both are digests (D3 Provenance 4: caddy "pinned by digest"; D2: an ignored
  // withdrawal is listed by its OCI manifest digest). The worker refuses a policy in which either is malformed.
  if (typeof v.adapt_caddy_digest !== "string" || !DIGEST.test(v.adapt_caddy_digest)) return bad("adapt_caddy_digest is not a sha256 digest");
  if (!isStrList(v.ignored_withdrawals) || !v.ignored_withdrawals.every((x) => DIGEST.test(x))) {
    return bad("ignored_withdrawals is not a list of distinct sha256 digests");
  }
  return pass({
    keys, signingKeyId: v.signing_key_id, revoked, threshold: v.threshold,
    maxTtlS: v.max_ttl_s as number | null, skewS: v.skew_s as number | null,
    reissueIntervalS: v.reissue_interval_s as number | null, genesisSeq: v.genesis_seq as number | null,
    reattestC0: v.reattest_c0,
  });
}

/**
 * Deploy-path check (ADR-0184 K3b (g), `worker-deploy-stale-policy`): refuse a worker image whose built-in policy does
 * not revoke every key-id that the head policy revokes. Both policies must parse. Lift: deploy a current digest.
 * The history walk of K3 "Revocation is monotonic" and the `reattest_c0` descent check need FFE history and are not here.
 */
export function checkWorkerDeployPolicy(candidate: Uint8Array | null, head: Uint8Array | null): Result<null> {
  const c = parsePolicy(candidate);
  if (!c.ok) return refuse("elig-policy-absent", `worker image ${c.detail}`);
  const h = parsePolicy(head);
  if (!h.ok) return refuse("elig-policy-absent", `head ${h.detail}`);
  const missing = h.value.revoked.filter((id) => !c.value.revoked.includes(id));
  if (missing.length) return refuse("worker-deploy-stale-policy", `worker policy does not revoke ${missing.join(", ")}`);
  return pass(null);
}
