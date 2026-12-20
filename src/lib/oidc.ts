// Force-Field Console - OIDC client against the account plane's issuer (C-W2-21a).
//
// Authorization code + PKCE S256, state bound to a `__Host-ff_prelogin` cookie, nonce, exact issuer, audience equal to
// our client id, RS256 only (specs/handoff-protocol.md section 3, rules H1-H29; ADR-0159 I9). Only (iss, sub) is
// taken from the ID token: the membership envelope (section 4) is the organisation-and-seat slice, owed.
//
// Behind a flag, default OFF (`CONSOLE_OIDC` exactly "on"), so the legacy login is untouched until switch-off
// (C-W6-37..39). No network call is made here except through the injected `fetch`; the signature key comes from an
// injected resolver (tests use local keys).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { compactVerify } from "jose";
import type { CompactVerifyGetKey, KeyLike } from "jose";
import { env, portalStore } from "./store";

/** infra/auth0/ISSUER.md section 3 (FROZEN 2026-12-14): byte-exact, trailing slash included (H18). */
export const PINNED_ISSUER = "https://login.force-field.ai/";
/** infra/auth0/clients.yaml ff-console callbacks (path Proposed there). H1: configured value must equal it. */
export const REGISTERED_CALLBACKS = ["https://ops-console.force-field.ai/auth/callback"] as const;
export const REDIRECT_URI = REGISTERED_CALLBACKS[0];
// Endpoints are built from the pinned issuer, never discovered at run time (H27, H28 hold by construction).
export const AUTHORIZE_URL = PINNED_ISSUER + "authorize";
export const TOKEN_URL = PINNED_ISSUER + "oauth/token";
export const JWKS_URL = PINNED_ISSUER + ".well-known/jwks.json";
export const OIDC_FLAG = "CONSOLE_OIDC";
export const SCOPE = "openid"; // never offline_access (H29)
/** Fixture value from the vectors (oidc-client.json params.prelogin_ttl_s); [placeholder] until the spec fixes it. */
const PRELOGIN_TTL_S = 600;

export function oidcEnabled(): boolean {
  return env(OIDC_FLAG) === "on";
}

/** ID-token iat may be ahead of our clock by at most this; unset means 0 (strictest). Open value IAT_SKEW_S. */
function iatSkewS(): number {
  const v = Number(env("OIDC_IAT_SKEW_S"));
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

/** Token-exchange timeout, ms (H10 "timeout"). Open value: [placeholder] default 10000 until the spec fixes it. */
export const TOKEN_TIMEOUT_VAR = "OIDC_TOKEN_TIMEOUT_MS";
function tokenTimeoutMs(): number {
  const raw = env(TOKEN_TIMEOUT_VAR);
  const n = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : 10000;
}

export type OidcDeps = {
  fetch: typeof fetch;
  /** Resolves the verification key for a token header (production: the issuer's JWKS; tests: a local key). */
  getKey: CompactVerifyGetKey | ((header: { kid?: string; alg?: string }) => Promise<KeyLike | Uint8Array>);
  now?: () => Date;
};

export type PreLogin = {
  nonce: string;
  verifier: string;
  client_id: string;
  redirect_uri: string;
  created_at: number;
  expires_at: number;
  /** Set when this sign-in is a claim: what the callback must re-prove (ADR-0159 I3 (b)). */
  claim?: { user_id: string; key_hash: string; session_hash: string };
  consumed?: true;
};

const b64u = (n: number) => randomBytes(n).toString("base64url");
export const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
export const preloginKey = (state: string) => "prelogin/" + sha256hex(state);
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export type StartResult =
  | { ok: true; authorize_url: string; state: string }
  | { ok: false; code: "oidc_disabled" | "client_not_configured" | "redirect_uri_not_registered" };

/** H1-H3: start a sign-in. Stores the pre-login record (keyed by sha256(state)) and returns the authorization URL. */
export async function startSignIn(claim?: PreLogin["claim"], now: Date = new Date()): Promise<StartResult> {
  if (!oidcEnabled()) return { ok: false, code: "oidc_disabled" };
  const clientId = env("OIDC_CLIENT_ID");
  if (!clientId) return { ok: false, code: "client_not_configured" };
  const redirect = env("OIDC_REDIRECT_URI") ?? REDIRECT_URI;
  if (!(REGISTERED_CALLBACKS as readonly string[]).includes(redirect)) return { ok: false, code: "redirect_uri_not_registered" };
  await sweepPrelogin(now);
  const state = b64u(32);
  const nonce = b64u(32);
  const verifier = b64u(32); // 43 unreserved chars (RFC 7636 4.1)
  const t = Math.floor(now.getTime() / 1000);
  const rec: PreLogin = { nonce, verifier, client_id: clientId, redirect_uri: redirect, created_at: t, expires_at: t + PRELOGIN_TTL_S, ...(claim ? { claim } : {}) };
  await (await portalStore()).setJSON(preloginKey(state), rec);
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    scope: SCOPE,
    state,
    nonce,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
  });
  return { ok: true, authorize_url: AUTHORIZE_URL + "?" + q.toString(), state };
}

export const PRELOGIN_TTL = PRELOGIN_TTL_S;

export type Refusal =
  | "oidc_disabled" | "client_not_configured" | "callback_malformed" | "provider_error" | "unsolicited_callback" | "state_mismatch"
  | "state_not_live" | "issuer_param_mismatch" | "provider_unavailable" | "code_rejected" | "token_response_invalid"
  | "id_token_malformed" | "alg_not_allowed" | "key_not_found" | "signature_invalid" | "claim_missing" | "issuer_mismatch"
  | "audience_mismatch" | "azp_mismatch" | "time_claim_invalid" | "token_expired" | "token_not_yet_valid" | "nonce_mismatch"
  | "subject_invalid";

export type CallbackResult =
  | { ok: true; issuer: string; subject: string; prelogin: PreLogin }
  | { ok: false; code: Refusal };

const bad = (code: Refusal): { ok: false; code: Refusal } => ({ ok: false, code });
const clean = (s: string) => !s.includes("\0") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const eq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Strict JSON (spec section 2 rule 3): a repeated key at any depth is a refusal. JSON.parse already refuses NaN and
 * Infinity; this walks the text once more to find repeated keys, which JSON.parse silently collapses.
 */
export function hasRepeatedKey(text: string): boolean {
  let i = 0;
  // Unterminated input throws at once: no loop may run past the end of the text.
  const need = () => { if (i >= text.length) throw new Error("unterminated JSON"); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const str = (): string => {
    need();
    const start = i;
    i++; // opening quote
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    need();
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = (): boolean => {
    ws();
    need();
    const c = text[i];
    if (c === "{") {
      i++;
      const seen = new Set<string>();
      ws();
      if (text[i] === "}") { i++; return false; }
      for (;;) {
        ws(); need();
        const k = str();
        if (seen.has(k)) return true;
        seen.add(k);
        ws(); need(); i++; // colon
        if (value()) return true;
        ws(); need();
        if (text[i++] === "}") return false;
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (text[i] === "]") { i++; return false; }
      for (;;) {
        if (value()) return true;
        ws(); need();
        if (text[i++] === "]") return false;
      }
    }
    if (c === '"') { str(); return false; }
    while (i < text.length && !",]} \t\n\r".includes(text[i])) i++;
    return false;
  };
  return value();
}

/** Check an ID token in the order of the spec: H13 form, H14 algorithm, H15/H16 key and signature, then H17-H25 claims. */
export async function validateIdToken(idToken: string, p: PreLogin, deps: OidcDeps): Promise<{ ok: true; subject: string } | { ok: false; code: Refusal }> {
  const segs = idToken.split(".");
  // H13: three canonical unpadded base64url segments (decode, re-encode, compare byte for byte).
  const canonical = (s: string) => /^[A-Za-z0-9_-]+$/.test(s) && Buffer.from(s, "base64url").toString("base64url") === s;
  if (segs.length !== 3 || !segs.every(canonical)) return bad("id_token_malformed");
  let header: any, payload: any;
  try {
    const h = Buffer.from(segs[0], "base64url").toString("utf8");
    const pl = Buffer.from(segs[1], "base64url").toString("utf8");
    // Parse first: only well-formed JSON reaches the repeated-key scan, which also refuses unterminated text itself.
    header = JSON.parse(h);
    payload = JSON.parse(pl);
    if (hasRepeatedKey(h) || hasRepeatedKey(pl)) return bad("id_token_malformed");
  } catch {
    return bad("id_token_malformed");
  }
  const isObj = (o: unknown) => !!o && typeof o === "object" && !Array.isArray(o);
  if (!isObj(header) || !isObj(payload) || "crit" in header) return bad("id_token_malformed");
  if (header.alg !== "RS256") return bad("alg_not_allowed");
  // H15, H16: the signature is checked before any claim is believed.
  try {
    await compactVerify(idToken, deps.getKey as CompactVerifyGetKey, { algorithms: ["RS256"] });
  } catch (e: any) {
    const name = String(e?.code ?? e?.name ?? "");
    if (name.includes("KEY_NOT_FOUND") || name.includes("JWKS_NO_MATCHING_KEY")) return bad("key_not_found");
    return bad("signature_invalid");
  }
  for (const c of ["iss", "aud", "exp", "iat", "sub", "nonce"]) if (payload[c] === undefined || payload[c] === null) return bad("claim_missing");
  if (payload.iss !== PINNED_ISSUER) return bad("issuer_mismatch");
  const aud = payload.aud;
  if (!(aud === p.client_id || (Array.isArray(aud) && aud.length === 1 && aud[0] === p.client_id))) return bad("audience_mismatch");
  if (payload.azp !== undefined && payload.azp !== p.client_id) return bad("azp_mismatch");
  const okInt = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
  if (!okInt(payload.exp) || !okInt(payload.iat) || (payload.nbf !== undefined && !okInt(payload.nbf))) return bad("time_claim_invalid");
  const now = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  if (payload.exp <= now) return bad("token_expired");
  if (payload.iat > now + iatSkewS() || (payload.nbf !== undefined && payload.nbf > now)) return bad("token_not_yet_valid");
  if (typeof payload.nonce !== "string" || !eq(payload.nonce, p.nonce)) return bad("nonce_mismatch");
  if (typeof payload.sub !== "string" || payload.sub === "" || !clean(payload.sub)) return bad("subject_invalid");
  return { ok: true, subject: payload.sub };
}

/**
 * The callback, H4-H25 in order; the first failing step decides. `url` is the callback request URL, `cookieState` the
 * value of the pre-login cookie (or null).
 */
export async function completeCallback(url: URL, cookieState: string | null, deps: OidcDeps): Promise<CallbackResult> {
  if (!oidcEnabled()) return bad("oidc_disabled");
  const secret = env("OIDC_CLIENT_SECRET");
  if (!env("OIDC_CLIENT_ID") || !secret) return bad("client_not_configured");
  const get = (k: string) => url.searchParams.getAll(k);
  for (const k of ["code", "state", "error", "iss"]) if (get(k).length > 1) return bad("callback_malformed");
  const code = get("code")[0], state = get("state")[0], error = get("error")[0];
  if ((code && !clean(code)) || (state && !clean(state))) return bad("callback_malformed");
  if (code === undefined && error === undefined) return bad("callback_malformed");
  if (error !== undefined) {
    if (state && cookieState && eq(state, cookieState)) await consume(state);
    return bad("provider_error");
  }
  if (!cookieState || !state) return bad("unsolicited_callback");
  if (!eq(state, cookieState)) return bad("state_mismatch");
  const rec = await consume(state);
  const now = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  if (!rec || !(now < rec.expires_at)) return bad("state_not_live");
  const issParam = get("iss")[0];
  if (issParam !== undefined && issParam !== PINNED_ISSUER) return bad("issuer_param_mismatch");
  let res: Response;
  try {
    res = await deps.fetch(TOKEN_URL, {
      method: "POST",
      signal: AbortSignal.timeout(tokenTimeoutMs()),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: code!, redirect_uri: rec.redirect_uri, client_id: rec.client_id, client_secret: secret, code_verifier: rec.verifier }).toString(),
    });
  } catch {
    return bad("provider_unavailable");
  }
  if (res.status !== 200) return bad("code_rejected");
  let body: any;
  try { body = await res.json(); } catch { return bad("token_response_invalid"); }
  if (!body || typeof body !== "object" || typeof body.id_token !== "string" || body.id_token === "") return bad("token_response_invalid");
  const v = await validateIdToken(body.id_token, rec, deps);
  if (!v.ok) return v;
  return { ok: true, issuer: PINNED_ISSUER, subject: v.subject, prelogin: rec };
}

/** H8: take the record exactly once. The conditional write decides the winner; a replay or a race gets null. */
async function consume(state: string): Promise<PreLogin | null> {
  const store = await portalStore();
  const key = preloginKey(state);
  const cur = await store.getWithEtag(key);
  if (!cur || cur.data?.consumed) return null;
  const won = await store.setJSONIfMatch(key, { ...cur.data, consumed: true }, cur.etag);
  if (!won) return null;
  await store.delete(key);
  return cur.data as PreLogin;
}

/** The subject shapes frozen in infra/auth0/ISSUER.md section 3. Anything else is refused at claim (fail closed). */
export function subjectShapeOk(sub: string): boolean {
  return /^auth0\|[0-9a-f]{24}$/.test(sub) || /^google-oauth2\|[0-9]+$/.test(sub) || /^github\|[0-9]+$/.test(sub);
}

let testDeps: OidcDeps | null = null;
/** Install (or clear, with null) substitute network and key dependencies for tests. */
export function setOidcDepsForTesting(d: OidcDeps | null): void {
  testDeps = d;
}
export function oidcDepsOverride(): OidcDeps | null {
  return testDeps;
}

/**
 * Delete pre-login records past their expiry (abandoned sign-ins). Every record is read and the EXPIRED ones are picked
 * first, then up to `limit` of them are deleted, so live records listed first cannot starve the sweep. Best effort,
 * never blocks a start. A global cap on pending pre-login records is owed (open value, see c21a_open_values.md).
 */
export async function sweepPrelogin(now: Date, limit = 50): Promise<number> {
  let n = 0;
  try {
    const store = await portalStore();
    const t = Math.floor(now.getTime() / 1000);
    const { blobs } = await store.list({ prefix: "prelogin/" });
    const expired: string[] = [];
    for (const b of blobs) {
      const rec = (await store.get(b.key, { type: "json" })) as PreLogin | null;
      if (!rec || !(t < rec.expires_at)) expired.push(b.key);
    }
    for (const key of expired.slice(0, limit)) {
      await store.delete(key);
      n++;
    }
  } catch {
    // cleanup only
  }
  return n;
}
