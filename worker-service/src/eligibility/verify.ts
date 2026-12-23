// Release-index verifier (ADR-0182 D1; ADR-0184 Amendment 1 (v)). DSSE envelope, Ed25519 signatures checked over the
// pre-authentication encoding before the payload is parsed, then the payload checked as RFC 8785 canonical JSON with
// exactly the D1 fields. Returns the index, its (key epoch, seq) pair and its payload hash, or the refusal's test name.
import { createHash, verify as edVerify } from "node:crypto";
import { JsonDupKey, canonical, integersInRange, isObject, parseStrict, utf8, type Json } from "./json";
import type { TrustPolicy } from "./policy";
import {
  INDEX_PAYLOAD_TYPE, INDEX_TYPE, pass, refuse,
  type EntryState, type IndexEntry, type ReleaseIndex, type Result, type VerifiedIndex,
} from "./types";

const ENVELOPE_FIELDS = ["payloadType", "payload", "signatures"];
const SIG_FIELDS = ["keyid", "sig"];
const INDEX_FIELDS = ["type", "seq", "issued_at", "expires", "floor", "baseline_formats_digest", "d9_determination_ref",
  "d9_resolution_ref", "entries", "withdrawn_digests"];
const ENTRY_FIELDS = ["digest", "source_rev", "release_seq", "stage", "case", "allowlist_digest", "floor_version", "state",
  "withdrawn_ref", "reads", "writes", "rollback_bound", "not_reversible", "proof", "canary_ref"];
const STATES: readonly EntryState[] = ["canary", "eligible", "held", "withdrawn"];

export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** DSSE v1 pre-authentication encoding: the payload type is bound into what is signed. */
export function pae(type: string, body: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${body.length} `), body]);
}

function b64(s: Json | undefined): Buffer | null {
  if (typeof s !== "string") return null;
  const b = Buffer.from(s, "base64");
  return b.toString("base64") === s ? b : null;
}

export const isTime = (s: Json | undefined): s is string =>
  typeof s === "string" && TIME_RE.test(s) && !Number.isNaN(Date.parse(s)) &&
  new Date(Date.parse(s)).toISOString().slice(0, 19) === s.slice(0, 19);

/** Verify one envelope from the store under the image's policy. */
export function verifyIndex(bytes: Uint8Array, policy: TrustPolicy): Result<VerifiedIndex> {
  // Envelope
  let env: Json;
  try { env = parseStrict(utf8(bytes)); } catch (e) {
    return e instanceof JsonDupKey ? refuse("elig-dup-key", "envelope has a duplicate key") : refuse("elig-malformed", "envelope is not JSON");
  }
  if (!isObject(env)) return refuse("elig-malformed", "envelope is not an object");
  for (const k of Object.keys(env)) if (!ENVELOPE_FIELDS.includes(k)) return refuse("elig-unknown-field", `envelope field ${k}`);
  if (env.payloadType !== INDEX_PAYLOAD_TYPE) return refuse("elig-wrong-type", "payloadType is not the release-index type");
  const body = b64(env.payload);
  if (!body) return refuse("elig-malformed", "payload is not base64");
  if (!Array.isArray(env.signatures)) return refuse("elig-malformed", "signatures is not a list");

  // Signatures: exactly `threshold`, distinct active key-ids with distinct public keys, each valid over PAE.
  const sigs = env.signatures;
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  let epoch = Number.MAX_SAFE_INTEGER;
  for (const s of sigs) {
    if (!isObject(s)) return refuse("elig-malformed", "a signature is not an object");
    for (const k of Object.keys(s)) if (!SIG_FIELDS.includes(k)) return refuse("elig-unknown-field", `signature field ${k}`);
    // `keyid` selects one policy key; an absent or unknown key-id matches none, and no other key is tried.
    const key = typeof s.keyid === "string" ? policy.keys.get(s.keyid) : undefined;
    if (!key || typeof s.keyid !== "string") return refuse("elig-key-unknown", "a signature's key-id is absent or not in the policy");
    if (key.revoked) return refuse("elig-key-revoked", `key-id ${s.keyid} is revoked`);
    if (seen.has(s.keyid) || seenKeys.has(key.raw)) return refuse("elig-threshold", "signatures are not from distinct keys");
    seen.add(s.keyid);
    seenKeys.add(key.raw);
    const sig = b64(s.sig);
    if (!sig || sig.length !== 64 || !edVerify(null, pae(INDEX_PAYLOAD_TYPE, body), key.publicKey, sig)) {
      return refuse("elig-bad-sig", `signature by ${s.keyid} does not verify`);
    }
    epoch = Math.min(epoch, key.epoch); // the pair's key epoch is the lowest among the signers
  }
  if (sigs.length !== policy.threshold) return refuse("elig-threshold", `${sigs.length} signatures, threshold ${policy.threshold}`);

  // Payload: parsed only after the signatures verify.
  let v: Json;
  try { v = parseStrict(utf8(body)); } catch (e) {
    return e instanceof JsonDupKey ? refuse("elig-dup-key", "payload has a duplicate key") : refuse("elig-malformed", "payload is not JSON");
  }
  if (!integersInRange(v)) return refuse("elig-seq-range", "a number is not an integer in 0..2^53-1");
  if (!Buffer.from(canonical(v)).equals(body)) return refuse("elig-noncanonical", "payload bytes are not RFC 8785 canonical");
  const idx = checkIndex(v);
  if (!idx.ok) return idx;
  const payloadHash = createHash("sha256").update(body).digest("hex");
  return pass({ index: idx.value, pair: { epoch, seq: idx.value.seq }, payloadHash });
}

const str = (v: Json | undefined): v is string => typeof v === "string" && v.length > 0;
const strOrNull = (v: Json | undefined): v is string | null => v === null || str(v);
const int = (v: Json | undefined): v is number => typeof v === "number"; // range already checked
const strList = (v: Json | undefined): v is string[] => Array.isArray(v) && v.every(str) && new Set(v).size === v.length;

function checkIndex(v: Json): Result<ReleaseIndex> {
  if (!isObject(v)) return refuse("elig-malformed", "payload is not an object");
  for (const k of Object.keys(v)) if (!INDEX_FIELDS.includes(k)) return refuse("elig-unknown-field", `index field ${k}`);
  if (v.type !== INDEX_TYPE) return refuse("elig-wrong-type", "index type is not ff.estate-release-index.v1");
  if (!int(v.seq) || !int(v.floor)) return refuse("elig-malformed", "seq or floor is missing");
  if (!isTime(v.issued_at) || !isTime(v.expires)) return refuse("elig-malformed", "issued_at or expires is not a UTC time");
  if (typeof v.baseline_formats_digest !== "string" || !DIGEST_RE.test(v.baseline_formats_digest)) {
    return refuse("elig-malformed", "baseline_formats_digest is malformed");
  }
  if (!str(v.d9_determination_ref) || !strOrNull(v.d9_resolution_ref)) return refuse("elig-malformed", "D9 refs are malformed");
  if (!Array.isArray(v.entries)) return refuse("elig-malformed", "entries is not a list");
  const entries: IndexEntry[] = [];
  for (const e of v.entries) {
    const r = checkEntry(e);
    if (!r.ok) return r;
    entries.push(r.value);
  }
  if (new Set(entries.map((e) => e.digest)).size !== entries.length ||
      new Set(entries.map((e) => e.release_seq)).size !== entries.length) {
    return refuse("elig-dup-entry", "two entries share a digest or a release_seq");
  }
  // Amendment 1 (v): present, sorted ascending, no duplicates, well formed, and no item is also an entry's digest.
  const w = v.withdrawn_digests;
  const malformed = (why: string) => refuse("elig-withdrawn-digests-malformed", `withdrawn_digests ${why}`);
  if (!Array.isArray(w)) return malformed("is absent or not a list");
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (typeof x !== "string" || !DIGEST_RE.test(x)) return malformed("has a malformed item");
    if (i > 0 && !((w[i - 1] as string) < x)) return malformed("is not sorted ascending without duplicates");
    if (entries.some((e) => e.digest === x)) return malformed("lists an entry's digest");
  }
  return pass({
    type: v.type, seq: v.seq, issued_at: v.issued_at, expires: v.expires, floor: v.floor,
    baseline_formats_digest: v.baseline_formats_digest, d9_determination_ref: v.d9_determination_ref,
    d9_resolution_ref: v.d9_resolution_ref, entries, withdrawn_digests: w as string[],
  });
}

function checkEntry(e: Json): Result<IndexEntry> {
  if (!isObject(e)) return refuse("elig-malformed", "an entry is not an object");
  for (const k of Object.keys(e)) if (!ENTRY_FIELDS.includes(k)) return refuse("elig-unknown-field", `entry field ${k}`);
  for (const k of ENTRY_FIELDS) if (!(k in e)) return refuse("elig-malformed", `an entry lacks ${k}`);
  const ok =
    typeof e.digest === "string" && DIGEST_RE.test(e.digest) && str(e.source_rev) && int(e.release_seq) &&
    typeof e.stage === "string" && typeof e.case === "string" &&
    typeof e.allowlist_digest === "string" && DIGEST_RE.test(e.allowlist_digest) && int(e.floor_version) &&
    typeof e.state === "string" && (STATES as readonly string[]).includes(e.state) && strOrNull(e.withdrawn_ref) &&
    strList(e.reads) && strList(e.writes) && int(e.rollback_bound) && Array.isArray(e.not_reversible) &&
    e.not_reversible.every(str) && isObject(e.proof) && strOrNull(e.canary_ref);
  if (!ok) return refuse("elig-malformed", "an entry field has the wrong shape");
  return pass(e as unknown as IndexEntry);
}
