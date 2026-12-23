// C-W2-21a: the Console as an OIDC client (specs/handoff-protocol.md section 3, H1-H29). Local keys, fake fetch, no network.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { generateKeyPair, SignJWT, CompactSign } from "jose";
import { sign as nodeSign } from "node:crypto";
import { freshStore } from "./helpers";
import { createUser, getUserById, type User } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession, sessionCookie, checkSession } from "../src/lib/session";
import { startSignIn, completeCallback, pkceChallenge, preloginKey, setOidcDepsForTesting, PINNED_ISSUER, AUTHORIZE_URL, TOKEN_URL, JWKS_URL, REDIRECT_URI, REGISTERED_CALLBACKS, type OidcDeps } from "../src/lib/oidc";
import { getClaim, seatFor } from "../src/lib/claim";
import { subjectHash } from "../src/lib/claimstate";
import { portalStore } from "../src/lib/store";
import { withUserLock } from "../src/lib/locks";
import { queueEstate } from "../src/lib/estates";
import keysHandler from "../netlify/functions/keys.mts";
import { hasRepeatedKey } from "../src/lib/oidc";
import { resumeClaim } from "../src/lib/claim";
import { lookupKey } from "../src/lib/keys";
import authHandler from "../netlify/functions/auth.mts";
import { lookupKeyByHash } from "../src/lib/keys";
import oidcHandler from "../netlify/functions/oidc.mts";
import claimHandler from "../netlify/functions/claim.mts";
import { csrfHeaders } from "./helpers";

const CLIENT = "test-client-console";
const SUB = "auth0|0123456789abcdef01234567";
const NOW = new Date("2026-12-20T12:00:00Z");
const nowS = Math.floor(NOW.getTime() / 1000);

let priv: CryptoKey, pub: CryptoKey, otherPriv: CryptoKey;
let tokenBody: any;
let tokenStatus = 200;
let tokenCalls: { url: string; body: string }[] = [];

async function sign(over: Record<string, unknown> = {}, opts: { alg?: string; key?: CryptoKey; kid?: string } = {}, nonce = "NONCE"): Promise<string> {
  const payload: any = { iss: PINNED_ISSUER, aud: CLIENT, sub: SUB, exp: nowS + 300, iat: nowS - 10, nonce, ...over };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  return await new SignJWT(payload).setProtectedHeader({ alg: opts.alg ?? "RS256", kid: opts.kid ?? "k1" }).sign(opts.key ?? priv);
}
const deps = (): OidcDeps => ({
  now: () => NOW,
  fetch: (async (url: any, init: any) => {
    tokenCalls.push({ url: String(url), body: String(init?.body) });
    return new Response(JSON.stringify(tokenBody), { status: tokenStatus });
  }) as any,
  getKey: async (header: any) => {
    if (header.kid !== "k1") throw Object.assign(new Error("no key"), { code: "ERR_JWKS_NO_MATCHING_KEY" });
    return pub;
  },
});

/** Start a sign-in and return what the callback needs: the state and the nonce the record holds. */
async function begin(claim?: any) {
  const s = await startSignIn(claim, NOW);
  if (!s.ok) throw new Error(s.code);
  const rec = (await (await portalStore()).get(preloginKey(s.state), { type: "json" }))!;
  return { state: s.state, nonce: rec.nonce as string, verifier: rec.verifier as string, url: s.authorize_url };
}
const cb = (q: Record<string, string>) => new URL(REDIRECT_URI + "?" + new URLSearchParams(q).toString());

beforeEach(async () => {
  freshStore();
  process.env.CONSOLE_OIDC = "on";
  process.env.CLAIM_PENDING_TTL_S = "259200";
  process.env.OIDC_CLIENT_ID = CLIENT;
  process.env.OIDC_CLIENT_SECRET = "test-only-client-secret";
  ({ privateKey: priv, publicKey: pub } = await generateKeyPair("RS256"));
  ({ privateKey: otherPriv } = await generateKeyPair("RS256"));
  tokenStatus = 200;
  tokenCalls = [];
});
afterEach(() => {
  for (const k of ["CLAIM_PENDING_TTL_S", "OIDC_TOKEN_TIMEOUT_MS", "CONSOLE_OIDC", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_REDIRECT_URI", "OIDC_IAT_SKEW_S"]) delete process.env[k];
  setOidcDepsForTesting(null);
});

describe("start (H1-H3, H27-H29)", () => {
  it("is off by default and when the flag is anything but exactly 'on'", async () => {
    for (const v of [undefined, "ON", "true", "1", ""]) {
      if (v === undefined) delete process.env.CONSOLE_OIDC; else process.env.CONSOLE_OIDC = v;
      expect(await startSignIn(undefined, NOW)).toEqual({ ok: false, code: "oidc_disabled" });
    }
  });
  it("sends exactly the required parameters, S256 PKCE, openid only, to the pinned issuer's host", async () => {
    const b = await begin();
    const u = new URL(b.url);
    expect(b.url.startsWith(AUTHORIZE_URL + "?")).toBe(true);
    expect([...u.searchParams.keys()].sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "nonce", "redirect_uri", "response_type", "scope", "state"]);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("code_challenge")).toBe(pkceChallenge(b.verifier));
    expect(u.searchParams.get("scope")).toBe("openid");
    expect(u.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    for (const e of [AUTHORIZE_URL, TOKEN_URL, JWKS_URL]) {
      expect(new URL(e).protocol).toBe("https:");
      expect(new URL(e).host).toBe(new URL(PINNED_ISSUER).host);
    }
  });
  it("the redirect URI is the registered callback of ff-console; any other is refused (H1)", async () => {
    expect(REGISTERED_CALLBACKS).toEqual(["https://ops-console.force-field.ai/auth/callback"]);
    process.env.OIDC_REDIRECT_URI = "https://ops-console.force-field.ai/auth/callback/";
    expect(await startSignIn(undefined, NOW)).toEqual({ ok: false, code: "redirect_uri_not_registered" });
    process.env.OIDC_REDIRECT_URI = "https://evil.example/auth/callback";
    expect(await startSignIn(undefined, NOW)).toEqual({ ok: false, code: "redirect_uri_not_registered" });
  });
  it("refuses to start without a client id", async () => {
    delete process.env.OIDC_CLIENT_ID;
    expect(await startSignIn(undefined, NOW)).toEqual({ ok: false, code: "client_not_configured" });
  });
});

describe("callback (H4-H25): the first failing step decides", () => {
  it("accepts a good token and sends the verifier, secret and registered redirect to the token endpoint", async () => {
    const b = await begin();
    tokenBody = { id_token: await sign({}, {}, b.nonce) };
    const r = await completeCallback(cb({ code: "c1", state: b.state }), b.state, deps());
    expect(r).toMatchObject({ ok: true, issuer: PINNED_ISSUER, subject: SUB });
    const form = new URLSearchParams(tokenCalls[0].body);
    expect(tokenCalls[0].url).toBe(TOKEN_URL);
    expect(form.get("code_verifier")).toBe(b.verifier);
    expect(form.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(form.get("client_secret")).toBe("test-only-client-secret");
    expect(form.get("grant_type")).toBe("authorization_code");
  });
  it("accepts aud as a one-element array; refuses two audiences, an empty one, another client", async () => {
    for (const [aud, ok] of [[[CLIENT], true], [[CLIENT, "other"], false], [[], false], ["other", false]] as const) {
      const b = await begin();
      tokenBody = { id_token: await sign({ aud }, {}, b.nonce) };
      const r = await completeCallback(cb({ code: "c", state: b.state }), b.state, deps());
      expect(r.ok).toBe(ok);
      if (!r.ok) expect(r.code).toBe("audience_mismatch");
    }
  });

  async function run(mut: (b: { state: string; nonce: string }) => Promise<{ url?: URL; cookie?: string | null; token?: string; status?: number; body?: any }>) {
    const b = await begin();
    const m = await mut(b);
    tokenStatus = m.status ?? 200;
    tokenBody = m.body ?? (m.token ? { id_token: m.token } : { id_token: await sign({}, {}, b.nonce) });
    return completeCallback(m.url ?? cb({ code: "c", state: b.state }), m.cookie === undefined ? b.state : m.cookie, deps());
  }
  const refused = async (mut: Parameters<typeof run>[0], code: string) => expect(await run(mut)).toEqual({ ok: false, code });

  it("H4 repeated parameter, NUL in state, neither code nor error", async () => {
    await refused(async (b) => ({ url: new URL(REDIRECT_URI + `?code=c&state=${b.state}&state=${b.state}`) }), "callback_malformed");
    await refused(async (b) => ({ url: new URL(REDIRECT_URI + `?code=c&state=${b.state}%00`) }), "callback_malformed");
    await refused(async (b) => ({ url: cb({ state: b.state }) }), "callback_malformed");
  });
  it("H5 provider error consumes the live record", async () => {
    const b = await begin();
    expect(await completeCallback(cb({ error: "access_denied", state: b.state }), b.state, deps())).toEqual({ ok: false, code: "provider_error" });
    expect(await (await portalStore()).get(preloginKey(b.state), { type: "json" })).toBeNull();
  });
  it("H6 no cookie / H7 cookie of another state (unsolicited, state mismatch)", async () => {
    await refused(async () => ({ cookie: null }), "unsolicited_callback");
    await refused(async () => ({ url: cb({ code: "c" }) }), "unsolicited_callback");
    await refused(async () => ({ cookie: "another-state" }), "state_mismatch");
  });
  it("H8 unknown state, expired record, replay", async () => {
    await refused(async () => ({ url: cb({ code: "c", state: "never-issued" }), cookie: "never-issued" }), "state_not_live");
    const b = await begin();
    const late = { ...deps(), now: () => new Date(NOW.getTime() + 601_000) };
    tokenBody = { id_token: await sign({}, {}, b.nonce) };
    expect(await completeCallback(cb({ code: "c", state: b.state }), b.state, late)).toEqual({ ok: false, code: "state_not_live" });
    const b2 = await begin();
    tokenBody = { id_token: await sign({}, {}, b2.nonce) };
    expect((await completeCallback(cb({ code: "c", state: b2.state }), b2.state, deps())).ok).toBe(true);
    expect(await completeCallback(cb({ code: "c", state: b2.state }), b2.state, deps())).toEqual({ ok: false, code: "state_not_live" });
  });
  it("H9 iss parameter other than the pinned issuer", async () => {
    await refused(async (b) => ({ url: cb({ code: "c", state: b.state, iss: "https://login.force-field.ai" }) }), "issuer_param_mismatch");
  });
  it("H10 network error, H11 non-200, H12 body not an object / no id_token", async () => {
    const b = await begin();
    const failing = { ...deps(), fetch: (async () => { throw new Error("net"); }) as any };
    expect(await completeCallback(cb({ code: "c", state: b.state }), b.state, failing)).toEqual({ ok: false, code: "provider_unavailable" });
    await refused(async () => ({ status: 400, body: { error: "invalid_grant" } }), "code_rejected");
    await refused(async () => ({ body: "str" }), "token_response_invalid");
    await refused(async () => ({ body: { access_token: "x" } }), "token_response_invalid");
    await refused(async () => ({ body: { id_token: "" } }), "token_response_invalid");
  });
  it("H13 malformed token, crit header", async () => {
    await refused(async () => ({ token: "not.a.jwt!" }), "id_token_malformed");
    await refused(async () => ({ token: "a.b" }), "id_token_malformed");
    const crit = await new SignJWT({ iss: PINNED_ISSUER }).setProtectedHeader({ alg: "RS256", kid: "k1", crit: ["b64"], b64: true } as any).sign(priv);
    await refused(async () => ({ token: crit }), "id_token_malformed");
  });
  it("H14 algorithm: none, HS256 key confusion, RS384", async () => {
    const none = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "." + Buffer.from(JSON.stringify({ iss: PINNED_ISSUER })).toString("base64url") + ".c2ln";
    await refused(async () => ({ token: none }), "alg_not_allowed");
    const hs = await new SignJWT({ iss: PINNED_ISSUER }).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode("secret-secret-secret-secret-0123"));
    await refused(async () => ({ token: hs }), "alg_not_allowed");
    const rs384 = await new SignJWT({ iss: PINNED_ISSUER }).setProtectedHeader({ alg: "RS384", kid: "k1" }).sign(priv);
    await refused(async () => ({ token: rs384 }), "alg_not_allowed");
  });
  it("H15 unknown kid; H16 tampered payload, another key under the same kid", async () => {
    await refused(async (b) => ({ token: await sign({}, { kid: "unknown" }, b.nonce) }), "key_not_found");
    await refused(async (b) => {
      const t = await sign({}, {}, b.nonce);
      const [h, p, s] = t.split(".");
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), sub: "auth0|ffffffffffffffffffffffff" })).toString("base64url");
      return { token: `${h}.${forged}.${s}` };
    }, "signature_invalid");
    await refused(async (b) => ({ token: await sign({}, { key: otherPriv }, b.nonce) }), "signature_invalid");
  });
  it("H17 claim missing (nonce, iat, iss, sub, aud, exp)", async () => {
    for (const k of ["nonce", "iat", "iss", "sub", "aud", "exp"]) {
      await refused(async (b) => ({ token: await sign({ [k]: undefined }, {}, b.nonce) }), "claim_missing");
    }
  });
  it("H18 issuer: no trailing slash, the vendor domain, other case", async () => {
    for (const iss of ["https://login.force-field.ai", "https://dev-qmyfz22qd3mizaho.ca.auth0.com/", "https://LOGIN.force-field.ai/"]) {
      await refused(async (b) => ({ token: await sign({ iss }, {}, b.nonce) }), "issuer_mismatch");
    }
  });
  it("H20 azp other than the client", async () => {
    await refused(async (b) => ({ token: await sign({ azp: "other" }, {}, b.nonce) }), "azp_mismatch");
  });
  it("H21 time claims not integers or above the bound", async () => {
    await refused(async (b) => ({ token: await sign({ exp: "9" }, {}, b.nonce) }), "time_claim_invalid");
    await refused(async (b) => ({ token: await sign({ iat: true }, {}, b.nonce) }), "time_claim_invalid");
    await refused(async (b) => ({ token: await sign({ exp: 9007199254740992 }, {}, b.nonce) }), "time_claim_invalid");
  });
  it("H22 expired (exp equal to now counts as expired)", async () => {
    await refused(async (b) => ({ token: await sign({ exp: nowS }, {}, b.nonce) }), "token_expired");
    await refused(async (b) => ({ token: await sign({ exp: nowS - 1 }, {}, b.nonce) }), "token_expired");
  });
  it("H23 iat in the future (no skew unless configured) or nbf in the future", async () => {
    await refused(async (b) => ({ token: await sign({ iat: nowS + 3 }, {}, b.nonce) }), "token_not_yet_valid");
    await refused(async (b) => ({ token: await sign({ nbf: nowS + 3 }, {}, b.nonce) }), "token_not_yet_valid");
    process.env.OIDC_IAT_SKEW_S = "5";
    const b = await begin();
    tokenBody = { id_token: await sign({ iat: nowS + 3 }, {}, b.nonce) };
    expect((await completeCallback(cb({ code: "c", state: b.state }), b.state, deps())).ok).toBe(true);
  });
  it("H24 nonce of another sign-in", async () => {
    await refused(async () => ({ token: await sign({}, {}, "other-nonce") }), "nonce_mismatch");
  });
  it("H25 empty subject, non-string subject", async () => {
    await refused(async (b) => ({ token: await sign({ sub: "" }, {}, b.nonce) }), "subject_invalid");
    await refused(async (b) => ({ token: await sign({ sub: 7 }, {}, b.nonce) }), "subject_invalid");
  });
  it("is refused while the flag is off", async () => {
    const b = await begin();
    delete process.env.CONSOLE_OIDC;
    expect(await completeCallback(cb({ code: "c", state: b.state }), b.state, deps())).toEqual({ ok: false, code: "oidc_disabled" });
  });
});

describe("strict parsing, order, timeout, sweep (fix round)", () => {
  async function run(token: string, nonce: string, state: string) {
    tokenBody = { id_token: token };
    return completeCallback(cb({ code: "c", state }), state, deps());
  }
  const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
  const rawSign = async (h: string, p: string) => {
    const sig = nodeSign("sha256", Buffer.from(h + "." + p), priv as any).toString("base64url");
    return `${h}.${p}.${sig}`;
  };
  const goodPayload = (nonce: string) => ({ iss: PINNED_ISSUER, aud: CLIENT, sub: SUB, exp: nowS + 300, iat: nowS - 10, nonce });

  it("H13: a repeated key in the payload or the header is refused, even under a valid signature", async () => {
    const b = await begin();
    const pl = JSON.stringify(goodPayload(b.nonce)).replace('"sub":"' + SUB + '"', '"sub":"auth0|aaaaaaaaaaaaaaaaaaaaaaaa","sub":"' + SUB + '"');
    expect(pl).toContain("aaaaaaaa");
    expect(await run(await rawSign(b64({ alg: "RS256", kid: "k1" }), b64(pl)), b.nonce, b.state)).toEqual({ ok: false, code: "id_token_malformed" });
    const b2 = await begin();
    expect(await run(await rawSign(b64('{"alg":"RS256","kid":"k1","kid":"k1"}'), b64(goodPayload(b2.nonce))), b2.nonce, b2.state)).toEqual({ ok: false, code: "id_token_malformed" });
    const b3 = await begin();
    expect(await run(await rawSign(b64('{"alg":"RS256","kid":"k1"}'), b64(JSON.stringify({ ...goodPayload(b3.nonce), x: { a: 1 } }).replace('{"a":1}', '{"a":1,"a":2}'))), b3.nonce, b3.state)).toEqual({ ok: false, code: "id_token_malformed" });
    const b5 = await begin();
    expect(await run(await rawSign(b64('{"alg":"RS256","kid":"k1"}'), b64(JSON.stringify({ ...goodPayload(b5.nonce), x: [1, { a: 1 }] }).replace('{"a":1}', '{"a":1,"a":2}'))), b5.nonce, b5.state)).toEqual({ ok: false, code: "id_token_malformed" });
    // control: the same construction without a repeat is accepted
    const b4 = await begin();
    expect((await run(await rawSign(b64('{"alg":"RS256","kid":"k1"}'), b64(goodPayload(b4.nonce))), b4.nonce, b4.state)).ok).toBe(true);
  });

  it("unterminated JSON is refused at once, by the scanner and in a token (no loop past the end)", async () => {
    for (const bad of ["[1", "{", '{"a"', '{"a":1', '{"a":[1,', '"abc', "[", '{"a":{"b":1}']) {
      expect(() => hasRepeatedKey(bad), bad).toThrow();
    }
    expect(hasRepeatedKey('{"a":1,"b":[1,{"c":2}]}')).toBe(false);
    expect(hasRepeatedKey('{"a":1,"a":2}')).toBe(true);
    for (const text of ["[1", '{"a":1']) {
      const b = await begin();
      const sigPart = (await sign({}, {}, b.nonce)).split(".")[2];
      const t = `${b64('{"alg":"RS256","kid":"k1"}')}.${b64(text)}.${sigPart}`;
      expect(await run(t, b.nonce, b.state), text).toEqual({ ok: false, code: "id_token_malformed" });
    }
  });

  it("H13: non-canonical base64url (padding, spare low bits in the last character) is refused in every segment", async () => {
    const b = await begin();
    const t = await sign({}, {}, b.nonce);
    const [h, p, sg] = t.split(".");
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const flip = (seg: string) => seg.slice(0, -1) + alpha[alpha.indexOf(seg.slice(-1)) ^ 1];
    for (const v of [`${h}=.${p}.${sg}`, `${h}.${p}=.${sg}`, `${h}.${p}.${sg}==`]) {
      const bb = await begin();
      expect(await run(v, bb.nonce, bb.state), v.slice(-6)).toEqual({ ok: false, code: "id_token_malformed" });
    }
    // a segment whose last character carries bits that decode to nothing: same bytes, different text
    const padLen = (s: string) => (s.length % 4 === 2 || s.length % 4 === 3);
    const candidates = [[h, 0], [p, 1], [sg, 2]].filter(([seg]) => padLen(seg as string));
    expect(candidates.length).toBeGreaterThan(0);
    for (const [seg, idx] of candidates as [string, number][]) {
      const parts = [h, p, sg];
      parts[idx] = flip(seg);
      expect(Buffer.from(parts[idx], "base64url").equals(Buffer.from(seg, "base64url"))).toBe(true); // same bytes
      const bb = await begin();
      expect(await run(parts.join("."), bb.nonce, bb.state)).toEqual({ ok: false, code: "id_token_malformed" });
    }
    // control
    const bc = await begin();
    expect((await run(await sign({}, {}, bc.nonce), bc.nonce, bc.state)).ok).toBe(true);
  });

  it("the codes follow H13 to H25: key and signature are judged before any claim", async () => {
    // unknown kid AND a wrong issuer: H15 decides
    const b = await begin();
    expect(await run(await sign({ iss: "https://evil.example/" }, { kid: "unknown" }, b.nonce), b.nonce, b.state)).toEqual({ ok: false, code: "key_not_found" });
    // another key's signature AND a missing claim AND an expired token: H16 decides
    const b2 = await begin();
    expect(await run(await sign({ exp: nowS - 5, sub: undefined }, { key: otherPriv }, b2.nonce), b2.nonce, b2.state)).toEqual({ ok: false, code: "signature_invalid" });
    // a valid signature then reaches the claims
    const b3 = await begin();
    expect(await run(await sign({ exp: nowS - 5 }, {}, b3.nonce), b3.nonce, b3.state)).toEqual({ ok: false, code: "token_expired" });
  });

  it("H10: the token exchange has a timeout; an exchange that never answers ends as provider_unavailable", async () => {
    process.env.OIDC_TOKEN_TIMEOUT_MS = "30";
    const b = await begin();
    let sawSignal = false;
    const slow: OidcDeps = {
      ...deps(),
      fetch: ((_u: any, init: any) => {
        sawSignal = init?.signal instanceof AbortSignal;
        return new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      }) as any,
    };
    const t0 = Date.now();
    expect(await completeCallback(cb({ code: "c", state: b.state }), b.state, slow)).toEqual({ ok: false, code: "provider_unavailable" });
    expect(sawSignal).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("the sweep reaches expired records even when live ones are listed first, and deletes at most its limit", async () => {
    const store = await portalStore();
    const t = Math.floor(Date.now() / 1000);
    // keys sort lexically: live ones "prelogin/a..." come first
    for (let i = 0; i < 60; i++) await store.setJSON("prelogin/a" + String(i).padStart(3, "0"), { expires_at: t + 600 });
    for (let i = 0; i < 55; i++) await store.setJSON("prelogin/z" + String(i).padStart(3, "0"), { expires_at: t - 5 });
    const { sweepPrelogin } = await import("../src/lib/oidc");
    expect(await sweepPrelogin(new Date(), 50)).toBe(50);
    const left = (await store.list({ prefix: "prelogin/" })).blobs.map((b) => b.key);
    expect(left.filter((k) => k.startsWith("prelogin/a"))).toHaveLength(60); // live ones untouched
    expect(left.filter((k) => k.startsWith("prelogin/z"))).toHaveLength(5);
  });

  it("abandoned pre-login records are swept at the next start; live ones stay", async () => {
    const store = await portalStore();
    const old = await begin();
    const rec = (await store.get(preloginKey(old.state), { type: "json" }))!;
    await store.setJSON(preloginKey(old.state), { ...rec, expires_at: Math.floor(Date.now() / 1000) - 5 });
    const live = await startSignIn(undefined, new Date());
    expect(live.ok).toBe(true);
    expect(await store.get(preloginKey(old.state), { type: "json" })).toBeNull();
    if (live.ok) expect(await store.get(preloginKey(live.state), { type: "json" })).not.toBeNull();
  });

  it("/auth/start is limited per source (the 31st call in a window is 429), without writing a record", async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await oidcHandler(new Request("https://ops-console.force-field.ai/auth/start"), { ip: "198.51.100.5" } as any)).status;
    expect(last).toBe(429);
    const { blobs } = await (await portalStore()).list({ prefix: "prelogin/" });
    expect(blobs.length).toBe(30);
  });
});

describe("callback route end to end (claim, sign-in, subject change)", () => {
  async function legacy(): Promise<{ user: User; key: string; cookie: string }> {
    const user = await createUser(`oidc${Math.random().toString(16).slice(2)}@example.test`, "correct horse battery");
    const { plaintext } = await issueKey(user, "k");
    return { user, key: plaintext, cookie: sessionCookie(await issueSession(user.id)).split(";")[0] };
  }
  const callback = (state: string, cookies: string) =>
    oidcHandler(new Request(`${REDIRECT_URI}?code=c&state=${state}`, { headers: { cookie: cookies } }), {} as any);

  it("a full claim: start (password session + key) -> callback -> new OIDC session; the legacy session is dead; a new sign-in then lands on the same seat", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    expect(start.status).toBe(200);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await (await portalStore()).get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    const res = await callback(state, `${cookie}; __Host-ff_prelogin=${state}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app.html");
    const setCookies = res.headers.getSetCookie();
    expect(setCookies.every((c) => c.startsWith("__Host-"))).toBe(true);
    const newSession = setCookies.find((c) => c.startsWith("__Host-ff_session=") && !c.includes("Max-Age=0"))!;
    const c = await checkSession(new Request("http://portal.test/api/me", { headers: { cookie: newSession.split(";")[0] } }));
    expect(c).toMatchObject({ ok: true, userId: user.id });
    expect((c as any).record).toMatchObject({ via: "oidc", subject_hash: subjectHash(PINNED_ISSUER, SUB), issuer: PINNED_ISSUER });
    expect(JSON.stringify((c as any).record)).not.toContain(SUB); // SHOULD-B: no raw subject in a session record
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }))).ok).toBe(false);
    expect((await getClaim(user.id))!.status).toBe("done");
    expect(await seatFor(PINNED_ISSUER, SUB)).toBe(user.id);
    void second;
    // a later plain sign-in by the same subject reaches the same account
    const s2 = await begin();
    tokenBody = { id_token: await sign({}, {}, s2.nonce) };
    const again = await callback(s2.state, `__Host-ff_prelogin=${s2.state}`);
    expect(again.headers.get("location")).toBe("/app.html");
  });

  it("a callback for a claim from another browser (no legacy session) completes nothing, and names the reason", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await (await portalStore()).get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    const res = await callback(state, `__Host-ff_prelogin=${state}`);
    expect(res.headers.get("location")).toBe("/app.html?claim_error=no_password_session");
    expect(await getClaim(user.id)).toBeNull();
  });

  it("a sign-in by a subject with no seat is refused with the generic error only", async () => {
    setOidcDepsForTesting(deps());
    const b = await begin();
    tokenBody = { id_token: await sign({}, {}, b.nonce) };
    const res = await callback(b.state, `__Host-ff_prelogin=${b.state}`);
    expect(res.headers.get("location")).toBe("/?error=sign_in_failed");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-ff_session=") && !c.includes("Max-Age=0"))).toBe(false);
  });

  it("H26: a live session of another subject ends and no new one is created", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const SUB2 = "auth0|aaaaaaaaaaaaaaaaaaaaaaaa";
    const store = await portalStore();
    // two claimed seats
    const other = await legacy();
    await store.setJSON("claims/" + other.user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB2), status: "done", proof_key: "x", at: "t" });
    await store.setJSON("identity/" + (await import("../src/lib/oidc")).sha256hex(PINNED_ISSUER + "\n" + SUB2), { user_id: other.user.id });
    const live = sessionCookie(await issueSession(user.id, { via: "oidc", issuer: PINNED_ISSUER, subject: SUB })).split(";")[0];
    const b = await begin();
    tokenBody = { id_token: await sign({ sub: SUB2 }, {}, b.nonce) };
    const res = await callback(b.state, `${live}; __Host-ff_prelogin=${b.state}`);
    expect(res.headers.get("location")).toBe("/?error=sign_in_failed");
    expect((await checkSession(new Request("http://portal.test/", { headers: { cookie: live } }))).ok).toBe(false);
    void key; void cookie;
  });

  it("F3 at the route: a claim cut short by a feed failure is finished by the same subject signing in again; login stays closed meanwhile", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const store = (await portalStore()) as any;
    const realSet = store.setJSONIfNew.bind(store);
    let feedDown = true;
    store.setJSONIfNew = async (k: string, v: any) => {
      if (feedDown && k.startsWith("revocation_outbox/")) throw new Error("feed down");
      return realSet(k, v);
    };
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await store.get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    const cut = await callback(state, `${cookie}; __Host-ff_prelogin=${state}`);
    expect(cut.headers.get("location")).toBe("/app.html?claim_error=revocation_feed_failed");
    expect((await getClaim(user.id))!.status).toBe("pending");
    // the owner's password does not open the account while it is pending
    const login = await authHandlerLogin(user.email);
    expect(login.status).toBe(401);
    // the claim route cannot restart it either (no legacy session exists), and the key is still the proving one
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }))).ok).toBe(false);
    // signing in again while the feed is still down: refused by code, logged by code, still pending
    const sDown = await begin();
    tokenBody = { id_token: await sign({}, {}, sDown.nonce) };
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      const again = await callback(sDown.state, `__Host-ff_prelogin=${sDown.state}`);
      expect(again.headers.get("location")).toBe("/app.html?claim_error=revocation_feed_failed");
    } finally {
      console.error = orig;
    }
    expect(logged.some((a) => a[0] === "claim refused" && a[1] === "revocation_feed_failed")).toBe(true);
    expect((await getClaim(user.id))!.status).toBe("pending");
    // the same subject signs in again, the feed is back: the claim finishes and a session is issued
    feedDown = false;
    const s2 = await begin();
    tokenBody = { id_token: await sign({}, {}, s2.nonce) };
    const fin = await callback(s2.state, `__Host-ff_prelogin=${s2.state}`);
    expect(fin.headers.get("location")).toBe("/app.html");
    expect((await getClaim(user.id))!.status).toBe("done");
    expect((await lookupKeyHash(second.ref.hash)).revoked).toBe(true);
    const sess = fin.headers.getSetCookie().find((c) => c.startsWith("__Host-ff_session=") && !c.includes("Max-Age=0"))!;
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie: sess.split(";")[0] } }))).ok).toBe(true);
  });

  it("the callback refuses a claim with open_value_unset when the pending lifetime is not configured, and logs the code", async () => {
    setOidcDepsForTesting(deps());
    const { key, cookie } = await legacy();
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await (await portalStore()).get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    delete process.env.CLAIM_PENDING_TTL_S;
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      const res = await callback(state, `${cookie}; __Host-ff_prelogin=${state}`);
      expect(res.headers.get("location")).toBe("/app.html?claim_error=open_value_unset");
    } finally {
      console.error = orig;
    }
    expect(logged.some((a) => a[0] === "claim refused" && a[1] === "open_value_unset")).toBe(true);
    const noTtlStart = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.5" } as any);
    expect(noTtlStart.status).toBe(503);
    const noTtlBody = await noTtlStart.json();
    expect(noTtlBody.error.code).toBe("sign_in_unavailable");
    expect(JSON.stringify(noTtlBody)).not.toMatch(/CLAIM_PENDING|TTL|setting|open_value_unset/i);
  });

  it("H26 comes before the seat check: a different subject's live OIDC session ends even when the new subject has no seat", async () => {
    setOidcDepsForTesting(deps());
    const { user } = await legacy();
    const live = sessionCookie(await issueSession(user.id, { via: "oidc", issuer: PINNED_ISSUER, subject: SUB })).split(";")[0];
    const b = await begin();
    tokenBody = { id_token: await sign({ sub: "auth0|bbbbbbbbbbbbbbbbbbbbbbbb" }, {}, b.nonce) };
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      await callback(b.state, `${live}; __Host-ff_prelogin=${b.state}`);
    } finally {
      console.error = orig;
    }
    expect(logged.some((a) => a[1] === "subject_changed")).toBe(true);
    expect((await checkSession(new Request("http://portal.test/", { headers: { cookie: live } }))).ok).toBe(false);
  });

  it("logout needs the CSRF token of a live session; with no session it only clears the cookie", async () => {
    const { cookie } = await legacy();
    const out = (headers: Record<string, string>) => authHandler(new Request("http://portal.test/api/auth/logout", { method: "POST", headers, body: "{}" }), {} as any);
    expect((await out({ cookie })).status).toBe(403);
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }))).ok).toBe(true);
    expect((await out(await csrfHeaders(cookie))).status).toBe(204);
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }))).ok).toBe(false);
    expect((await out({})).status).toBe(204);
  });

  it("BLOCK: a claim that is pending when an estate is queued (a grant) is NOT finished by the resume: estate_secrets, and the claim ends (ruling (b))", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const store = (await portalStore()) as any;
    const realSet = store.setJSONIfNew.bind(store);
    let feedDown = true;
    store.setJSONIfNew = async (k: string, v: any) => {
      if (feedDown && k.startsWith("revocation_outbox/")) throw new Error("feed down");
      return realSet(k, v);
    };
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await store.get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    const cut = await callback(state, `${cookie}; __Host-ff_prelogin=${state}`);
    expect(cut.headers.get("location")).toBe("/app.html?claim_error=revocation_feed_failed");
    // a Stripe grant while the claim is pending queues an estate (billing.ts calls queueEstate): secrets are now derivable
    await queueEstate((await getUserById(user.id))!);
    feedDown = false;
    const s2 = await begin();
    tokenBody = { id_token: await sign({}, {}, s2.nonce) };
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    let fin: Response;
    try {
      fin = await callback(s2.state, `__Host-ff_prelogin=${s2.state}`);
    } finally {
      console.error = orig;
    }
    expect(fin.headers.get("location")).toBe("/app.html?claim_error=estate_secrets");
    expect(fin.headers.getSetCookie().some((c) => c.startsWith("__Host-ff_session=") && !c.includes("Max-Age=0"))).toBe(false);
    expect(logged.some((a) => a[0] === "claim refused" && a[1] === "estate_secrets")).toBe(true);
    // ruling (b): the refused resume ENDS the claim (marker and seat gone, audit written); the first-claimant record stays
    expect(await getClaim(user.id)).toBeNull();
    expect(await store.get("claim_subject/" + user.id, { type: "json" })).not.toBeNull();
    expect(await seatFor(PINNED_ISSUER, SUB)).toBeNull();
    void second;
  });

  it("N5: a claim cut after the marker and before the seat row is finished by the same subject signing in; sessions and keys end on that path too", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const other = sessionCookie(await issueSession(user.id)).split(";")[0];
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    let armed = true;
    store.setJSONIfNew = async (k: string, v: any) => {
      if (armed && k.startsWith("identity/")) {
        armed = false; // one-off throw at the seat row
        throw new Error("store hiccup");
      }
      return realNew(k, v);
    };
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await store.get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    await expect(callback(state, `${cookie}; __Host-ff_prelogin=${state}`)).rejects.toThrow("store hiccup");
    expect((await getClaim(user.id))!.status).toBe("pending");
    expect(await store.get("identity/" + (await import("../src/lib/oidc")).sha256hex(PINNED_ISSUER + "\n" + SUB), { type: "json" })).toBeNull();
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(false); // nothing revoked yet
    // the same subject signs in again: resumed from the marker's subject, seat row created, sessions and keys ended
    const s2 = await begin();
    tokenBody = { id_token: await sign({}, {}, s2.nonce) };
    const fin = await callback(s2.state, `__Host-ff_prelogin=${s2.state}`);
    expect(fin.headers.get("location")).toBe("/app.html");
    expect((await getClaim(user.id))!.status).toBe("done");
    expect(await seatFor(PINNED_ISSUER, SUB)).toBe(user.id);
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(true);
    expect((await lookupKey(key))!.ref.revoked).toBe(false);
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie: other } }))).ok).toBe(false);
    expect((await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }))).ok).toBe(false);
    // the records themselves are gone (not only refused by the marker): they cannot revive when a claim lapses later
    const { sessionKey } = await import("../src/lib/session");
    expect(await store.get(sessionKey(other.split("=")[1]), { type: "json" })).toBeNull();
    expect(await store.get(sessionKey(cookie.split("=")[1]), { type: "json" })).toBeNull();
  });

  it("N2 at the route: a second subject's callback gets the neutral answer (key_unknown), the log and the audit carry claim_subject_locked", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const store = (await portalStore()) as any;
    // S1 (SUB) opens a claim that fails on the feed and lapses
    const realSet = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k.startsWith("revocation_outbox/") && v?.type === "claim") throw new Error("feed down");
      return realSet(k, v);
    };
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const st = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const r1 = (await store.get(preloginKey(st), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, r1.nonce) };
    await callback(st, `${cookie}; __Host-ff_prelogin=${st}`);
    store.setJSONIfNew = realSet;
    const m = (await getClaim(user.id))!;
    await store.setJSON("claims/" + user.id, { ...m, expires_at: new Date(Date.now() - 1000).toISOString() });
    // the owner signs in with the password again (this processes the lapse), then S2 holds a password session and the key
    const login = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), { ip: "5.5.5.5" } as any);
    const cookie2 = login.headers.get("set-cookie")!.split(";")[0];
    const start2 = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie2), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    expect(start2.status).toBe(200);
    const st2 = new URL((await start2.json()).authorize_url).searchParams.get("state")!;
    const r2 = (await store.get(preloginKey(st2), { type: "json" }))!;
    tokenBody = { id_token: await sign({ sub: "auth0|cccccccccccccccccccccccc" }, {}, r2.nonce) };
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    let res: Response;
    try {
      res = await callback(st2, `${cookie2}; __Host-ff_prelogin=${st2}`);
    } finally {
      console.error = orig;
    }
    expect(res.headers.get("location")).toBe("/app.html?claim_error=key_unknown");
    expect(res.headers.get("location")).not.toContain("locked");
    expect(logged.some((a) => a[0] === "claim refused" && a[1] === "claim_subject_locked")).toBe(true);
    const { blobs } = await store.list({ prefix: "revocation_outbox/" });
    const types = await Promise.all(blobs.map(async (b: any) => (await store.get(b.key, { type: "json" })).type));
    expect(types).toContain("claim_subject_locked");
    expect(await getClaim(user.id)).toBeNull();
  });

  it("a lock that stays taken answers 503 retryable (login, key create) and a cleared, neutral failure at the callback (its pre-login record is spent), with no session and no change", async () => {
    setOidcDepsForTesting(deps());
    const { user, key, cookie } = await legacy();
    const start = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: key }) }), { ip: "1.2.3.4" } as any);
    const state = new URL((await start.json()).authorize_url).searchParams.get("state")!;
    const rec = (await (await portalStore()).get(preloginKey(state), { type: "json" }))!;
    tokenBody = { id_token: await sign({}, {}, rec.nonce) };
    let release!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    const [login, keyPost, cb2] = await Promise.all([
      authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), { ip: "7.7.7.7" } as any),
      (async () => keysHandler(new Request("http://portal.test/api/keys", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ label: "x" }) }), {} as any))(),
      callback(state, `${cookie}; __Host-ff_prelogin=${state}`),
    ]);
    release();
    await held;
    for (const r of [login, keyPost]) {
      expect(r.status).toBe(503);
      expect(r.headers.get("retry-after")).toBeTruthy();
    }
    expect(login.headers.get("set-cookie")).toBeNull();
    // the callback's pre-login record is already consumed: no retryable 503, the cookie is cleared, a neutral failure
    expect(cb2.status).toBe(302);
    expect(cb2.headers.get("location")).toBe("/app.html?claim_error=busy");
    expect(cb2.headers.get("retry-after")).toBeNull();
    expect(cb2.headers.getSetCookie().some((c) => c.startsWith("__Host-ff_prelogin=") && c.includes("Max-Age=0"))).toBe(true);
    expect(cb2.headers.getSetCookie().some((c) => c.startsWith("__Host-ff_session=") && !c.includes("Max-Age=0"))).toBe(false);
    expect(await getClaim(user.id)).toBeNull();
    expect((await getUserById(user.id))!.keys).toHaveLength(1);
  }, 20000);

  it("a lock that stays taken also answers 503 for a lapsed claim being processed at login, and for a key revoke", async () => {
    const { user, key } = await legacy();
    const plain = await legacy(); // no claim: a valid session reaches the key lock
    const second = await issueKey((await getUserById(plain.user.id))!, "second");
    const store = await portalStore();
    await store.setJSON("claims/" + user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB), status: "pending", proof_key: "x", at: "t", expires_at: new Date(Date.now() - 1000).toISOString() });
    let release!: () => void;
    let release2!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    const held2 = withUserLock(plain.user.id, () => new Promise<void>((r) => (release2 = r)));
    await new Promise((r) => setTimeout(r, 20));
    const [login, del] = await Promise.all([
      authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), { ip: "8.8.8.8" } as any),
      (async () => keysHandler(new Request("http://portal.test/api/keys/" + second.ref.hash, { method: "DELETE", headers: await csrfHeaders(plain.cookie) }), {} as any))(),
    ]);
    release();
    release2();
    await held;
    await held2;
    expect(login.status).toBe(503);
    expect(login.headers.get("set-cookie")).toBeNull();
    expect(del.status).toBe(503);
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(false);
    void key;
  }, 20000);

  it("R4-3: a wrong password answers 401 at once, with the lock held and a lapsed claim in place; only a right password reaches the 503", async () => {
    const { user } = await legacy();
    const store = await portalStore();
    await store.setJSON("claims/" + user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB), status: "pending", proof_key: "x", at: "t", expires_at: new Date(Date.now() - 1000).toISOString() });
    let release!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    const wrong = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "wrong horse battery" }) }), { ip: "4.4.4.4" } as any);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).error.code).toBe("invalid_credentials");
    release();
    await held;
  }, 20000);

  it("logout with no live session answers 204 with NO Set-Cookie (a cross-site POST cannot clear a cookie)", async () => {
    const out = (headers: Record<string, string>) => authHandler(new Request("http://portal.test/api/auth/logout", { method: "POST", headers, body: "{}" }), {} as any);
    for (const h of [{} as Record<string, string>, { cookie: "__Host-ff_session=unknown" }]) {
      const r = await out(h);
      expect(r.status).toBe(204);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    const { cookie } = await legacy();
    const ok = await out(await csrfHeaders(cookie));
    expect(ok.status).toBe(204);
    expect(ok.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("every path answers 404 while the flag is off", async () => {
    delete process.env.CONSOLE_OIDC;
    expect((await oidcHandler(new Request("https://ops-console.force-field.ai/auth/start"), {} as any)).status).toBe(404);
    expect((await oidcHandler(new Request(REDIRECT_URI + "?code=c&state=s"), {} as any)).status).toBe(404);
  });
});

const lookupKeyHash = async (h: string) => (await lookupKeyByHash(h))!.ref;
const authHandlerLogin = (email: string) =>
  authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email, password: "correct horse battery" }) }), { ip: "5.5.5.5" } as any);
