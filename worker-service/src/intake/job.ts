// Checks 1 to 3 of C5 section 2 on one queued job, a compact JWS (Ed25519) signed by the Console job key
// (ADR-0165 D4a, section 5 item 1). Pure: no store, no clock of its own. Also the closed shape of the claims.

import { createPublicKey, verify } from "node:crypto";
import type { RefusalCode } from "./refusals.ts";

export const JOB_KEY_PURPOSE = "ff-estate-job";
export const JOB_AUDIENCE = "ff-estate-worker";

/** One entry of the release-shipped public key set (section 5 item 1). `x` is the raw key, base64url. */
export interface JobKey { kid: string; purpose: string; state: "current" | "next" | "retired"; x: string }

export interface JobTrust { keys: readonly JobKey[]; typ: string; maxLifetimeS: number; skewS: number }

export interface Claims {
  job_id: string;
  type: string;
  aud: string;
  organisation_id: string;
  user_id: string | null;
  estate_id: string | null;
  payload?: string;
  nonce: string;
  iat: number;
  exp: number;
  proof?: string;
}

export type Verified = { ok: true; claims: Claims } | { ok: false; code: RefusalCode };

const MAX_TOKEN_CHARS = 65_536;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
// The id grammar of the handoff protocol section 2, at most 128 characters (C5 section 1; contract C2 section 1).
const ORG = /^org-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const USER = /^usr-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/** Bytes of one unpadded base64url segment, only if it is the one canonical spelling of those bytes. */
function segment(s: string): Buffer | null {
  const b = Buffer.from(s, "base64url");
  return s.length > 0 && b.toString("base64url") === s ? b : null;
}

function object(bytes: Buffer): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function claimsOf(o: Record<string, unknown>): Claims | null {
  const required = ["job_id", "type", "aud", "organisation_id", "user_id", "estate_id", "nonce", "iat", "exp"];
  const allowed = new Set([...required, "payload", "proof"]);
  if (!required.every((k) => Object.hasOwn(o, k)) || !Object.keys(o).every((k) => allowed.has(k))) return null;
  const id = (v: unknown) => typeof v === "string" && ID.test(v);
  const optionalText = (k: string) => !Object.hasOwn(o, k) || typeof o[k] === "string";
  const ok = id(o.job_id) && id(o.nonce) && typeof o.type === "string" && typeof o.aud === "string" &&
    id(o.organisation_id) && ORG.test(o.organisation_id as string) &&
    (o.user_id === null || (id(o.user_id) && USER.test(o.user_id as string))) && (o.estate_id === null || id(o.estate_id)) &&
    Number.isSafeInteger(o.iat) && Number.isSafeInteger(o.exp) && (o.exp as number) > (o.iat as number) &&
    optionalText("payload") && optionalText("proof");
  return ok ? (o as unknown as Claims) : null;
}

export function verifyJob(token: string, trust: JobTrust, nowS: number): Verified {
  const no = (code: RefusalCode): Verified => ({ ok: false, code });
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) return no("job_malformed");
  const parts = token.split(".");
  if (parts.length !== 3) return no("job_malformed");
  const [head, body, signature] = parts.map(segment);
  if (!head || !body || !signature) return no("job_malformed");
  const header = object(head);
  if (!header || Object.keys(header).sort().join() !== "alg,kid,typ" || header.alg !== "EdDSA" ||
      header.typ !== trust.typ || typeof header.kid !== "string") return no("job_malformed");

  // 1. A known key of purpose ff-estate-job, current or next, and its signature.
  const key = trust.keys.find((k) => k.kid === header.kid);
  if (!key) return no("job_unknown_key");
  if (key.purpose !== JOB_KEY_PURPOSE) return no("job_wrong_purpose");
  if (key.state !== "current" && key.state !== "next") return no("job_key_retired");
  let good = false;
  try {
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" });
    good = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, signature);
  } catch {
    good = false;
  }
  if (!good) return no("job_bad_signature");

  const parsed = object(body);
  const claims = parsed && claimsOf(parsed);
  if (!claims) return no("job_malformed");
  // 2. Audience.
  if (claims.aud !== JOB_AUDIENCE) return no("job_wrong_audience");
  // 3. Time and lifetime. The skew widens only the start: an expired job is never accepted (fail closed).
  if (claims.exp - claims.iat > trust.maxLifetimeS) return no("job_lifetime_too_long");
  if (claims.iat > nowS + trust.skewS) return no("job_not_yet_valid");
  if (nowS >= claims.exp) return no("job_expired");
  return { ok: true, claims };
}
