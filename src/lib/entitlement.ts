// Force-Field Console — the signed entitlement record: wire format and verification.
//
// A record states, for one organisation and one consumer (the "audience"), which plan is in force and until when. It
// is signed with Ed25519. This module only verifies; the Console holds no signing key. Any failure throws a
// RecordError with a stable code and the caller refuses (fail closed). The vectors in tests/vectors/entitlement/ fix
// every code and the order in which they are checked.
//
// Signed bytes: DOMAIN_PREFIX + canonical JSON of the record. Canonical JSON: keys sorted, no whitespace, printable
// ASCII strings with only \" and \\ escaped, integers only. The wire form is the canonical JSON of
// {"record": {...}, "signature": "<base64url, no padding>"}; anything that does not re-encode byte for byte is refused.

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

export const SCHEMA_VERSIONS: readonly number[] = [1, 2];
export const DOMAIN_PREFIX = "ff-entitlement-record\x00v1\x00";

const FIELDS: readonly string[] = [
  "schema_version", "organisation_id", "audience", "product", "plan", "seats", "meters", "feature_flags",
  "status", "term", "mode", "sequence", "issued_at", "expires_at", "key_id", "source",
];
/** Closed catalogues of limit and flag names; a name outside them is refused. */
const METERS = new Set(["requests_per_min", "requests_per_day", "concurrent_sessions_per_seat"]);
const FLAGS = new Set(["custom_address", "defence_shield"]);
/** A record gates capacity, never authority: a name carrying one of these words (split on "_") is refused. */
const FORBIDDEN = new Set([
  "role", "roles", "grant", "grants", "scope", "scopes", "tier", "tiers", "autonomy", "tool", "tools",
  "harness", "estate", "revocation", "revoked", "revoke", "admin", "permission", "permissions",
]);
const MAX_SEATS = 100000;
export const MODES = ["test", "live"] as const;
export type Mode = (typeof MODES)[number];
const SOURCES: Record<number, readonly string[]> = { 1: ["stripe", "operator"], 2: ["stripe", "operator", "dispute"] };
const STRIPE_STATUSES = ["active", "trialing", "past_due", "unpaid", "paused", "canceled", "incomplete", "incomplete_expired"];
const OPERATOR_SOURCES: Record<string, readonly string[]> = { comp: ["operator"], hold: ["operator", "dispute"] };

const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** Far above any real record (two levels of nesting, a few hundred bytes); bounds the parser. */
const MAX_DEPTH = 16;

export class RecordError extends Error {
  constructor(
    public code: string,
    detail = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type RecordBody = {
  schema_version: number;
  organisation_id: string;
  audience: string;
  product: string;
  plan: string;
  seats: number;
  meters: Record<string, number>;
  feature_flags: Record<string, boolean>;
  status: string;
  term: { start: number; end: number | null };
  mode: Mode;
  sequence: number;
  issued_at: number;
  expires_at: number | null;
  key_id: string;
  source: string;
};

/** What the consumer remembers of the last record it accepted. `restored`: the store is older than it claims to be. */
export type StoreState = { sequence: number; issued_at: number; body_sha256: string; restored: boolean };

/** What the consumer pins for its audience; the verifier never takes any of it from the record. */
export type AudiencePolicy = { products: readonly string[]; standalone: boolean; trial_products: readonly string[] };

export type Pins = {
  schema_version: number;
  max_grant_window: number;
  skew: number;
  audiences: Record<string, AudiencePolicy>;
};

// --- strict JSON -------------------------------------------------------------------------------------------------

/**
 * A JSON parser that refuses what JSON.parse lets through: duplicate keys, numbers with a fraction or an exponent,
 * integers outside the safe range. Objects have no prototype. Every refusal is "schema".
 */
function parseStrict(text: string): unknown {
  let i = 0;
  const bad = (why: string): never => {
    throw new RecordError("schema", why);
  };
  const ws = () => {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
  };
  const string = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text.charCodeAt(i) < 0x20) bad("control character in a string");
      i += text[i] === "\\" ? 2 : 1;
    }
    if (text[i] !== '"') bad("unterminated string");
    i++;
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return bad("bad string");
    }
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) bad("nested too deeply");
    ws();
    const c = text[i];
    if (c === '"') return string();
    if (c === "{" || c === "[") {
      const array = c === "[";
      const out: any = array ? [] : Object.create(null);
      const close = array ? "]" : "}";
      i++;
      ws();
      if (text[i] === close) {
        i++;
        return out;
      }
      for (;;) {
        ws();
        if (array) out.push(value(depth + 1));
        else {
          if (text[i] !== '"') bad("expected a key");
          const key = string();
          if (key in out) bad("duplicate key");
          ws();
          if (text[i++] !== ":") bad("expected a colon");
          out[key] = value(depth + 1);
        }
        ws();
        const sep = text[i++];
        if (sep === close) return out;
        if (sep !== ",") bad("expected a comma");
      }
    }
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    const m = /^-?(?:0|[1-9][0-9]*)/.exec(text.slice(i, i + 32));
    if (!m) bad("not JSON");
    i += m![0].length;
    if (/[.eE0-9]/.test(text[i] ?? "")) bad("only integers are allowed");
    const n = Number(m![0]);
    if (!Number.isSafeInteger(n)) bad("integer out of range");
    return n;
  };
  const out = value(0);
  ws();
  if (i !== text.length) bad("trailing data");
  return out;
}

// --- canonical form ----------------------------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (value === null || value === true || value === false) return String(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RecordError("schema", "not a safe integer");
    return String(value);
  }
  if (typeof value === "string") {
    if (!/^[\x20-\x7e]*$/.test(value)) throw new RecordError("schema", "string is not printable ASCII");
    return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    return "{" + Object.keys(o).sort().map((k) => canonicalJson(k) + ":" + canonicalJson(o[k])).join(",") + "}";
  }
  throw new RecordError("schema", "type not allowed");
}

export function bodyDigest(body: RecordBody): string {
  return createHash("sha256").update(canonicalJson(body), "latin1").digest("hex");
}

/** Parse wire bytes into record and signature; exactly those two, strictly. */
export function parseWire(wire: Uint8Array): { record: unknown; signature: unknown } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(wire);
  } catch {
    throw new RecordError("schema", "not UTF-8");
  }
  const obj = parseStrict(text) as any;
  if (!isObject(obj) || Object.keys(obj).sort().join() !== "record,signature") {
    throw new RecordError("schema", "wire object must have exactly record and signature");
  }
  return obj as { record: unknown; signature: unknown };
}

// --- schema and grant rule ---------------------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const forbidden = (name: string) => name.split("_").some((t) => FORBIDDEN.has(t));
const matches = (v: unknown, re: RegExp): boolean => typeof v === "string" && re.test(v);

function validateBody(body: unknown): asserts body is RecordBody {
  const schema = (what: string): never => {
    throw new RecordError("schema", what);
  };
  if (!isObject(body)) return void schema("record is not an object");
  for (const k of Object.keys(body)) if (forbidden(k)) throw new RecordError("forbidden_field", k);
  const extra = Object.keys(body).filter((k) => !FIELDS.includes(k));
  if (extra.length) throw new RecordError("unknown_field", extra.sort().join());
  const missing = FIELDS.filter((k) => !Object.hasOwn(body, k));
  if (missing.length) schema("missing " + missing.join());
  const b = body as Record<string, any>;
  const version = b.schema_version;
  if (!SCHEMA_VERSIONS.includes(version)) throw new RecordError("schema_version", String(version));
  if (!matches(b.organisation_id, ORG_RE)) schema("organisation_id");
  for (const k of ["audience", "product", "plan", "key_id"]) if (!matches(b[k], ID_RE)) schema(k);
  if (!isCount(b.seats) || b.seats > MAX_SEATS) schema("seats");
  for (const [field, names] of [["meters", METERS], ["feature_flags", FLAGS]] as const) {
    const m = b[field];
    if (!isObject(m)) schema(field);
    for (const [name, v] of Object.entries(m as Record<string, unknown>)) {
      if (!NAME_RE.test(name)) schema(field + " name");
      if (forbidden(name)) throw new RecordError("forbidden_field", field + "." + name);
      if (!names.has(name)) throw new RecordError("unknown_name", field + "." + name);
      if (field === "meters" ? !isCount(v) : typeof v !== "boolean") schema(field + "." + name);
    }
  }
  if (typeof b.status !== "string" || (!STRIPE_STATUSES.includes(b.status) && !Object.hasOwn(OPERATOR_SOURCES, b.status))) schema("status");
  if (!MODES.includes(b.mode)) schema("mode");
  if (!SOURCES[version].includes(b.source)) schema("source");
  if (b.source === "dispute" && b.status !== "hold") schema("source dispute carries status hold only");
  if (Object.hasOwn(OPERATOR_SOURCES, b.status) && !OPERATOR_SOURCES[b.status].includes(b.source)) schema("operator status from another source");
  if (b.source === "stripe" && !STRIPE_STATUSES.includes(b.status)) schema("status not valid for source stripe");
  const t = b.term;
  if (!(isObject(t) && Object.keys(t).sort().join() === "end,start" && isCount(t.start) && (t.end === null || (isCount(t.end) && t.end >= t.start)))) schema("term");
  if (!isCount(b.sequence) || b.sequence < 1) schema("sequence");
  if (!isCount(b.issued_at)) schema("issued_at");
  if (b.expires_at !== null && !isCount(b.expires_at)) schema("expires_at");
}

/** True when the record grants access (so it must expire); false when it removes access (so it never does). */
export function grantsAccess(body: Pick<RecordBody, "status" | "product">, policy: AudiencePolicy): boolean {
  switch (body.status) {
    case "active":
    case "comp":
      return true;
    case "trialing":
      return policy.trial_products.includes(body.product);
    case "past_due":
      return policy.standalone;
    default:
      return false;
  }
}

/** Whether a stored, already verified record is still in force at `now`. */
export function stillValid(body: unknown, now: number): boolean {
  if (!isObject(body) || !Object.hasOwn(body, "expires_at")) return false;
  const exp = body.expires_at;
  if (exp === null) return true;
  return isCount(exp) && isCount(now) && now < exp;
}

// --- verification ------------------------------------------------------------------------------------------------

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function signatureOk(publicKey: Buffer, message: Buffer, signature: Buffer): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: "der", type: "spki" });
    return verifySignature(null, message, key, signature);
  } catch {
    return false;
  }
}

function decodeSignature(s: unknown): Buffer {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) {
    throw new RecordError("bad_signature", "signature is not unpadded base64url");
  }
  return Buffer.from(s, "base64url");
}

export type VerifyArgs = {
  /** The pinned public keys (raw 32 bytes, hex) by key id. */
  keys: Record<string, string>;
  pins: Pins;
  audience: string;
  organisation_id: string;
  mode: Mode;
  /** Epoch seconds. */
  now: number;
  /** What was accepted before; null when nothing was. */
  store: StoreState | null;
  /** The bytes come from a pull made now, not from a cache or a copy of the store. */
  fresh_pull: boolean;
};

export type Verified = { body: RecordBody; store: StoreState };

/** Verify one record. An equal sequence is refused too and means "keep the stored record" (see stillValid). */
export function verifyRecord(wire: Uint8Array, a: VerifyArgs): Verified {
  const { store, pins, now } = a;
  if (store !== null && !(isCount(store.sequence) && store.sequence >= 1 && isCount(store.issued_at) && matches(store.body_sha256, HEX64) && typeof store.restored === "boolean")) {
    throw new RecordError("store", "stored state is malformed");
  }
  if (!isCount(now)) throw new RecordError("schema", "now must be an integer");
  if (!Object.hasOwn(pins.audiences, a.audience)) throw new RecordError("unknown_audience", a.audience);
  const policy = pins.audiences[a.audience];
  const obj = parseWire(wire);
  if (!Buffer.from(canonicalJson(obj), "latin1").equals(Buffer.from(wire))) throw new RecordError("non_canonical");
  const body = obj.record;
  validateBody(body);
  if (body.schema_version > pins.schema_version) throw new RecordError("schema_version_unpinned", String(body.schema_version));
  if (!Object.hasOwn(a.keys, body.key_id)) throw new RecordError("unknown_key", body.key_id);
  const message = Buffer.from(DOMAIN_PREFIX + canonicalJson(body), "latin1");
  if (!signatureOk(Buffer.from(a.keys[body.key_id], "hex"), message, decodeSignature(obj.signature))) {
    throw new RecordError("bad_signature");
  }
  if (body.audience !== a.audience) throw new RecordError("wrong_audience", body.audience);
  if (body.organisation_id !== a.organisation_id) throw new RecordError("wrong_organisation");
  if (body.mode !== a.mode) throw new RecordError("wrong_mode", body.mode);
  if (!policy.products.includes(body.product)) throw new RecordError("wrong_product", body.product);
  const grants = grantsAccess(body, policy);
  const exp = body.expires_at;
  if (grants ? exp === null || exp <= body.issued_at : exp !== null) {
    throw new RecordError("grant_rule", grants ? "a granting record needs an expiry after its issue time" : "a removing record never expires");
  }
  if (body.issued_at > now + pins.skew) throw new RecordError("issued_in_future");
  if (grants) {
    if (exp! - body.issued_at > pins.max_grant_window) throw new RecordError("grant_window");
    if (body.term.end !== null && exp! > body.term.end) throw new RecordError("expires_after_term");
    if (now >= exp!) throw new RecordError("expired");
  }
  const digest = bodyDigest(body);
  if (store !== null) {
    if (store.restored && !a.fresh_pull) throw new RecordError("store_restored", "a restored store refuses until a fresh pull");
    if (body.sequence < store.sequence) throw new RecordError("lower_sequence");
    if (body.sequence === store.sequence) throw new RecordError(digest === store.body_sha256 ? "equal_sequence" : "equal_sequence_different_body");
    if (body.issued_at < store.issued_at) throw new RecordError("issue_time_older");
  }
  return { body, store: { sequence: body.sequence, issued_at: body.issued_at, body_sha256: digest, restored: false } };
}
