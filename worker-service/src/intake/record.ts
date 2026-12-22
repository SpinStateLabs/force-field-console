// Verifier for the signed entitlement record (C1 sections 2 and 3; ADR-0161 E2, E3, E10-E12; C1 delta v5 for
// schema_version 2). Checks run in C1's order and the first failing code is returned. Proven against the C1 vectors
// by tests/worker-service/intake/record-vectors.test.ts (read that file for where the vectors come from).

import { createHash, createPublicKey, verify } from "node:crypto";

export const DOMAIN_PREFIX = "ff-entitlement-record\x00v1\x00";

const FIELDS = [
  "schema_version", "organisation_id", "audience", "product", "plan", "seats", "meters", "feature_flags", "status",
  "term", "mode", "sequence", "issued_at", "expires_at", "key_id", "source",
];
// C1 section 2 with the meter named by the C1 meter-catalogue delta.
const CATALOGUE: Record<"meters" | "feature_flags", ReadonlySet<string>> = {
  meters: new Set(["requests_per_min", "requests_per_day", "concurrent_sessions_per_seat"]),
  feature_flags: new Set(["custom_address", "defence_shield"]),
};
const FORBIDDEN = new Set([
  "role", "roles", "grant", "grants", "scope", "scopes", "tier", "tiers", "autonomy", "tool", "tools", "harness",
  "estate", "revocation", "revoked", "revoke", "admin", "permission", "permissions",
]);
const SOURCES: Record<number, readonly string[]> = { 1: ["stripe", "operator"], 2: ["stripe", "operator", "dispute"] };
const STRIPE_STATUSES = ["active", "trialing", "past_due", "unpaid", "paused", "canceled", "incomplete", "incomplete_expired"];
const OPERATOR_STATUSES = ["comp", "hold"];
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ORG = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_SEATS = 100_000;
const MAX_WIRE_BYTES = 65_536;

export interface RecordBody {
  schema_version: number; organisation_id: string; audience: string; product: string; plan: string; seats: number;
  meters: Record<string, number>; feature_flags: Record<string, boolean>; status: string;
  term: { start: number; end: number | null }; mode: string; sequence: number; issued_at: number;
  expires_at: number | null; key_id: string; source: string;
}

export interface AudiencePolicy { products: ReadonlySet<string>; standalone: boolean; trialProducts: ReadonlySet<string> }

export interface StoredRecord { sequence: number; issued_at: number; body_sha256: string; restored: boolean }

export interface VerifyContext {
  /** Pinned public keys, raw 32 bytes, by key id (in production the id is derived from the key, ADR-0161 E3). */
  keys: ReadonlyMap<string, Uint8Array>;
  audiences: ReadonlyMap<string, AudiencePolicy>;
  audience: string;
  organisationId: string;
  mode: string;
  nowS: number;
  maxGrantWindowS: number;
  skewS: number;
  /** Highest record schema_version this consumer's pins accept. */
  schemaVersion: number;
  store: StoredRecord | null;
  freshPull: boolean;
}

export interface VerifiedRecord { body: RecordBody; bodySha256: string; grants: boolean }

export class RecordError extends Error {
  /** Set on every refusal that follows the signature, audience, organisation, mode and product checks: the body is
   *  authentic and this consumer's, so its sequence counts even though the record is refused (ADR-0161 E11). */
  authentic?: VerifiedRecord;
  /** `verified` is set only for `equal_sequence`: every earlier check passed and the body is the one already held. */
  constructor(readonly code: string, readonly status?: string, readonly verified?: VerifiedRecord) { super(code); }
}

const refuse = (code: string): never => { throw new RecordError(code); };
const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const forbidden = (name: string) => name.split("_").some((t) => FORBIDDEN.has(t));

/** JSON with no duplicate keys and no fraction or exponent (`schema`); JSON.parse alone allows both. */
function strictParse(bytes: Uint8Array): unknown {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    return refuse("schema");
  }
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g) ?? [];
  const open: (Set<string> | null)[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "{") open.push(new Set());
    else if (t === "[") open.push(null);
    else if (t === "}" || t === "]") open.pop();
    else if (t[0] === '"') {
      const keys = open.at(-1);
      if (keys && tokens[i + 1] === ":") {
        const key = JSON.parse(t) as string;
        if (keys.has(key)) refuse("schema");
        keys.add(key);
      }
    } else if (/^-?\d.*[.eE]/.test(t)) refuse("schema");
  }
  return value;
}

/** C1 canonical JSON: sorted keys, printable ASCII, safe integers only. */
export function canonical(o: unknown): string {
  if (o === null || o === true || o === false) return String(o);
  if (typeof o === "number") return Number.isSafeInteger(o) ? String(o) : refuse("schema");
  if (typeof o === "string") return /^[\x20-\x7e]*$/.test(o) ? JSON.stringify(o) : refuse("schema");
  if (Array.isArray(o)) return `[${o.map(canonical).join(",")}]`;
  if (!isObject(o)) return refuse("schema");
  return `{${Object.keys(o).sort().map((k) => `${canonical(k)}:${canonical(o[k])}`).join(",")}}`;
}

function validate(body: unknown): RecordBody {
  if (!isObject(body)) return refuse("schema");
  const keys = Object.keys(body);
  if (keys.some(forbidden)) refuse("forbidden_field");
  if (keys.some((k) => !FIELDS.includes(k))) refuse("unknown_field");
  if (FIELDS.some((k) => !Object.hasOwn(body, k))) refuse("schema");
  const version = body.schema_version;
  if (version !== 1 && version !== 2) refuse("schema_version");
  const text = (k: string, rx: RegExp) => { if (typeof body[k] !== "string" || !rx.test(body[k] as string)) refuse("schema"); };
  text("organisation_id", ORG);
  for (const k of ["audience", "product", "plan", "key_id"]) text(k, ID);
  if (!isInt(body.seats) || body.seats > MAX_SEATS) refuse("schema");
  for (const k of ["meters", "feature_flags"] as const) {
    const m = body[k];
    if (!isObject(m)) return refuse("schema");
    for (const [name, v] of Object.entries(m)) {
      if (!NAME.test(name)) refuse("schema");
      if (forbidden(name)) refuse("forbidden_field");
      if (!CATALOGUE[k].has(name)) refuse("unknown_name");
      if (k === "meters" ? !isInt(v) : typeof v !== "boolean") refuse("schema");
    }
  }
  const status = body.status as string;
  const source = body.source as string;
  if (![...STRIPE_STATUSES, ...OPERATOR_STATUSES].includes(status)) refuse("schema");
  if (body.mode !== "test" && body.mode !== "live") refuse("schema");
  if (!SOURCES[version as number].includes(source)) refuse("schema");
  if (source === "dispute" && status !== "hold") refuse("schema");
  if (source === "stripe" && !STRIPE_STATUSES.includes(status)) refuse("schema");
  const term = body.term;
  if (!isObject(term) || Object.keys(term).sort().join() !== "end,start" || !isInt(term.start) ||
      !(term.end === null || (isInt(term.end) && term.end >= term.start))) refuse("schema");
  if (!isInt(body.sequence) || body.sequence < 1) refuse("schema");
  if (!isInt(body.issued_at)) refuse("schema");
  if (!(body.expires_at === null || isInt(body.expires_at))) refuse("schema");
  return body as unknown as RecordBody;
}

/** Verify one pulled record. Every refusal throws a RecordError carrying C1's code. */
export function verifyRecord(wire: Uint8Array, ctx: VerifyContext): VerifiedRecord {
  const policy = ctx.audiences.get(ctx.audience) ?? refuse("unknown_audience");
  if (wire.length > MAX_WIRE_BYTES) refuse("schema");
  const envelope = strictParse(wire);
  if (!isObject(envelope) || Object.keys(envelope).sort().join() !== "record,signature") return refuse("schema");
  if (!Buffer.from(canonical(envelope)).equals(wire)) refuse("non_canonical");
  const body = validate(envelope.record);
  if (body.schema_version > ctx.schemaVersion) refuse("schema_version_unpinned");
  const raw = ctx.keys.get(body.key_id) ?? refuse("unknown_key");
  const signature = typeof envelope.signature === "string" ? Buffer.from(envelope.signature, "base64url") : null;
  if (!signature || signature.toString("base64url") !== envelope.signature || signature.length !== 64) refuse("bad_signature");
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
  if (!verify(null, Buffer.from(DOMAIN_PREFIX + canonical(body)), publicKey, signature as Buffer)) refuse("bad_signature");
  if (body.audience !== ctx.audience) refuse("wrong_audience");
  if (body.organisation_id !== ctx.organisationId) refuse("wrong_organisation");
  if (body.mode !== ctx.mode) refuse("wrong_mode");
  if (!policy.products.has(body.product)) refuse("wrong_product");
  const grants = body.status === "active" || body.status === "comp" ||
    (body.status === "trialing" && policy.trialProducts.has(body.product)) ||
    (body.status === "past_due" && policy.standalone);
  const verified = { body, bodySha256: createHash("sha256").update(canonical(body)).digest("hex"), grants };
  try {
    checkGrantAndReplay(verified, ctx);
  } catch (err) {
    if (err instanceof RecordError) err.authentic = verified;
    throw err;
  }
  return verified;
}

/** The checks of C1 section 3 that run on an authentic record: grant rule, times, then replay. */
function checkGrantAndReplay(verified: VerifiedRecord, ctx: VerifyContext): void {
  const { body, grants } = verified;
  const expires = body.expires_at;
  if (grants ? expires === null || expires <= body.issued_at : expires !== null) throw new RecordError("grant_rule", body.status);
  if (body.issued_at > ctx.nowS + ctx.skewS) refuse("issued_in_future");
  if (grants) {
    if ((expires as number) - body.issued_at > ctx.maxGrantWindowS) refuse("grant_window");
    if (body.term.end !== null && (expires as number) > body.term.end) refuse("expires_after_term");
    if (ctx.nowS >= (expires as number)) refuse("expired");
  }
  const held = ctx.store;
  if (held) {
    if (held.restored && !ctx.freshPull) refuse("store_restored");
    if (body.sequence < held.sequence) refuse("lower_sequence");
    if (body.sequence === held.sequence) {
      if (verified.bodySha256 !== held.body_sha256) refuse("equal_sequence_different_body");
      throw new RecordError("equal_sequence", body.status, verified);
    }
    if (body.issued_at < held.issued_at) refuse("issue_time_older");
  }
}
