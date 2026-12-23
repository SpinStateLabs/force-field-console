// C-W2-42: an unreadable claim blob (claim_subject/<uid>, claims/<uid>) is an audited, fail-closed outcome, not a throw.
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { freshStore, csrfHeaders, type MemStore } from "./helpers";
import { createUser, type User } from "../src/lib/users";
import { issueKey, lookupKey } from "../src/lib/keys";
import { issueSession, sessionCookie, checkSession } from "../src/lib/session";
import { completeClaim, resumeClaim, checkProof, proofKeyHash, processLapsedClaim, seatFor, claimKey, identityKey, type RevocationFeed } from "../src/lib/claim";
import { claimSubjectKey, subjectHash } from "../src/lib/claimstate";
import { countLegacy } from "../src/lib/legacy-counts";
import { startSignIn, preloginKey, setOidcDepsForTesting, PINNED_ISSUER, REDIRECT_URI } from "../src/lib/oidc";
import authHandler from "../netlify/functions/auth.mts";
import claimHandler from "../netlify/functions/claim.mts";
import oidcHandler from "../netlify/functions/oidc.mts";

const SUB_A = "auth0|0123456789abcdef01234567";
const SUB_B = "auth0|76543210fedcba9876543210";
const HA = subjectHash(PINNED_ISSUER, SUB_A);
const HB = subjectHash(PINNED_ISSUER, SUB_B);
const ctx = { ip: "203.0.113.7" } as any;
let n = 0;
let store: MemStore;
let logged: any[][];
let origErr: typeof console.error;

async function account(): Promise<{ user: User; key: string; spare: string }> {
  const user = await createUser(`unreadable${++n}@example.test`, "correct horse battery");
  const { plaintext } = await issueKey(user, "k");
  const spare = await issueKey(user, "spare");
  return { user, key: plaintext, spare: spare.plaintext };
}
const cookieOf = async (u: User) => sessionCookie(await issueSession(u.id, {})).split(";")[0];
const reqWith = (cookie: string) => new Request("http://portal.test/auth/callback", { headers: { cookie } });
async function bindOf(u: User, key: string) {
  const cookie = await cookieOf(u);
  const p = await checkProof(reqWith(cookie), proofKeyHash(key));
  if (!p.ok) throw new Error("setup: " + p.code);
  return { cookie, bind: { user_id: p.userId, key_hash: p.keyHash, session_hash: p.sessionHash } };
}
async function claim(u: User, key: string, sub: string, feed?: RevocationFeed) {
  const { cookie, bind } = await bindOf(u, key);
  return completeClaim(reqWith(cookie), bind, PINNED_ISSUER, sub, feed);
}
const failOn = (type: string): RevocationFeed => ({ emit: async (e) => { if (e.type === type) throw new Error("down"); } });
/** A claim cut before its first-claimant record: pending marker and seat row, no record. */
async function cut(u: User, key: string, sub = SUB_A) {
  expect((await claim(u, key, sub, failOn("claim_subject_recorded"))).ok).toBe(false);
  expect(await store.get(claimSubjectKey(u.id))).toBeNull();
}
const pending = (hash: string, expiresMs: number) => ({ issuer: PINNED_ISSUER, subject_hash: hash, status: "pending", proof_key: "x", at: "t", expires_at: new Date(Date.now() + expiresMs).toISOString() });
const done = (hash: string) => ({ issuer: PINNED_ISSUER, subject_hash: hash, status: "done", proof_key: "x", at: "t" });

/** Every stored blob but the outbox and the attempt counters, as bytes: what "no state change" means. */
async function state(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { key } of (await store.list()).blobs) {
    if (key.startsWith("revocation_outbox/") || key.startsWith("authlimit/")) continue;
    out[key] = Buffer.from(await store.get(key, { type: "arrayBuffer" })).toString("base64");
  }
  return out;
}
async function events(type?: string): Promise<any[]> {
  const { blobs } = await store.list({ prefix: "revocation_outbox/" });
  const all = await Promise.all(blobs.map((b) => store.get(b.key)));
  return all.filter((e) => !type || e.type === type);
}
const alerts = () => logged.filter((l) => l[0] === "ALERT claim_state_unreadable");
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");
async function expectReported(account: string, key: "claims" | "claim_subject", raw: string) {
  const evts = await events("claim_state_unreadable");
  expect(evts.length).toBeGreaterThan(0);
  for (const e of evts) expect(e).toMatchObject({ account, key, subject_hash: "unreadable", raw_sha256: sha(raw) });
  expect(alerts().length).toBeGreaterThanOrEqual(evts.length);
  expect(JSON.parse(alerts()[0][1])).toMatchObject({ account, key, raw_sha256: sha(raw) });
}
/** Damage `key` just before its nth raw read: the state changes between two reads of one request. */
function damageAtRead(key: string, nth: number, raw: string) {
  const real = store.get.bind(store);
  let reads = 0;
  store.get = async (k: string, o?: any) => {
    if (k === key && o?.type === "arrayBuffer" && ++reads === nth) store.setRaw(key, raw);
    return real(k, o);
  };
}

beforeEach(() => {
  store = freshStore();
  process.env.CLAIM_PENDING_TTL_S = "259200";
  process.env.CONSOLE_OIDC = "on";
  process.env.OIDC_CLIENT_ID = "test-client-console";
  process.env.OIDC_CLIENT_SECRET = "test-only-client-secret";
  logged = [];
  origErr = console.error;
  console.error = (...a: any[]) => void logged.push(a);
});
afterEach(() => {
  console.error = origErr;
  for (const k of ["CLAIM_PENDING_TTL_S", "CONSOLE_OIDC", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]) delete process.env[k];
  setOidcDepsForTesting(null);
});

const KINDS: [string, string][] = [
  ["non-JSON", "not json{"],
  ["a stored null", "null"],
  ["a non-object", "[1,2]"],
  ["a bad subject_hash", JSON.stringify({ issuer: PINNED_ISSUER, subject_hash: "nothex", status: "done" })],
];

describe.each(KINDS)("unreadable marker: %s", (_name, raw) => {
  async function damaged() {
    const a = await account();
    const cookie = await cookieOf(a.user);
    store.setRaw(claimKey(a.user.id), raw);
    return { ...a, cookie };
  }

  it("the legacy session check is closed", async () => {
    const { user, cookie } = await damaged();
    const before = await state();
    expect(await checkSession(reqWith(cookie))).toEqual({ ok: false, reason: "claim_state_unreadable" });
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claims", raw);
  });

  it("checkProof is closed, through the session check and through activeClaim", async () => {
    const { user, key, cookie } = await damaged();
    const before = await state();
    expect(await checkProof(reqWith(cookie), proofKeyHash(key))).toEqual({ ok: false, code: "claim_state_unreadable" });
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claims", raw);
    const b = await account();
    const c = await cookieOf(b.user);
    damageAtRead(claimKey(b.user.id), 2, raw); // readable (absent) for the session check, damaged for activeClaim
    expect(await checkProof(reqWith(c), proofKeyHash(b.key))).toEqual({ ok: false, code: "claim_state_unreadable" });
  });

  it("password login is refused like a wrong password, with no session", async () => {
    const { user } = await damaged();
    const before = await state();
    const r = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), ctx);
    expect(r.status).toBe(401);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect((await r.json()).error.code).toBe("invalid_credentials");
    expect(await state()).toEqual(before);
    expect((await events("claim_state_unreadable")).length).toBe(1); // refused on the first read, before the lock
    await expectReported(user.id, "claims", raw);
  });

  it("a marker damaged after login's first read still ends in no session (the re-check under the lock)", async () => {
    const { user } = await account();
    damageAtRead(claimKey(user.id), 2, raw);
    const r = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), ctx);
    expect(r.status).toBe(401);
    await expectReported(user.id, "claims", raw);
  });

  it("a claim is refused and nothing changes", async () => {
    const { user, key } = await account();
    const { cookie, bind } = await bindOf(user, key);
    store.setRaw(claimKey(user.id), raw);
    const before = await state();
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claims", raw);
  });

  it("no lapse: processLapsedClaim leaves the marker", async () => {
    const { user } = await damaged();
    const before = await state();
    expect(await processLapsedClaim(user.id)).toBe(true);
    expect(await state()).toEqual(before);
    expect(await events("claim_expired")).toEqual([]);
    await expectReported(user.id, "claims", raw);
  });

  it.each([["259200"], [undefined]])("resumeClaim refuses, never 'no claim' (CLAIM_PENDING_TTL_S=%s)", async (ttl) => {
    const { user } = await damaged();
    await store.setJSON(identityKey(PINNED_ISSUER, SUB_A), { user_id: user.id });
    if (ttl === undefined) delete process.env.CLAIM_PENDING_TTL_S;
    const before = await state();
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_state_unreadable" });
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claims", raw);
  });

  it("seatFor gives the closed answer", async () => {
    const { user } = await damaged();
    await store.setJSON(identityKey(PINNED_ISSUER, SUB_A), { user_id: user.id });
    const before = await state();
    expect(await seatFor(PINNED_ISSUER, SUB_A)).toBeNull();
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claims", raw);
  });

  it("the scan skips it, reports it, and still resolves another subject", async () => {
    const bad = await damaged();
    const other = await account();
    await cut(other.user, other.key, SUB_B);
    await store.delete(identityKey(PINNED_ISSUER, SUB_B));
    await store.delete("claims-by-subject/" + HB);
    logged = [];
    expect(await resumeClaim(PINNED_ISSUER, SUB_B)).toMatchObject({ ok: true, userId: other.user.id });
    await expectReported(bad.user.id, "claims", raw);
  });

  it("legacy-counts counts it in its own column, writing nothing", async () => {
    await damaged();
    const before = await state();
    expect(await countLegacy(store)).toMatchObject({ unreadable_claims: 1, claimed_accounts: 0, pending_claims: 0 });
    expect(await state()).toEqual(before);
    expect(await events()).toEqual([]);
  });
});

describe.each(KINDS)("unreadable record: %s", (_name, raw) => {
  it("binds every claim: refused, nothing changed", async () => {
    const { user, key } = await account();
    const { cookie, bind } = await bindOf(user, key);
    store.setRaw(claimSubjectKey(user.id), raw);
    const before = await state();
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await state()).toEqual(before);
    await expectReported(user.id, "claim_subject", raw);
  });

  it("binds before the proof is looked at (lockedAgainst): even a callback with no session gets the lock refusal", async () => {
    const { user, key } = await account();
    const { bind } = await bindOf(user, key);
    store.setRaw(claimSubjectKey(user.id), raw);
    expect(await completeClaim(reqWith("__Host-ff_session=nope"), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    await expectReported(user.id, "claim_subject", raw);
  });

  it("settleStaleRecord: a record damaged after the proof still binds; no marker is written", async () => {
    const { user, key } = await account();
    const { cookie, bind } = await bindOf(user, key);
    damageAtRead(claimSubjectKey(user.id), 4, raw); // three lockedAgainst reads, then settleStaleRecord
    const writes: string[] = [];
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => (writes.push(k), realNew(k, v));
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(writes).not.toContain(claimKey(user.id)); // no marker was ever written
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A))).toBeNull();
    await expectReported(user.id, "claim_subject", raw);
  });

  it("ensureSubjectRecord: a record damaged before the first-path write is 'locked'; the marker and seat row are dropped", async () => {
    const { user, key, spare } = await account();
    const { cookie, bind } = await bindOf(user, key);
    damageAtRead(claimSubjectKey(user.id), 5, raw);
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await store.get(claimKey(user.id))).toBeNull();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A))).toBeNull();
    expect((await lookupKey(spare))!.ref.revoked).toBe(false);
    expect(await events("claim_subject_recorded")).toEqual([]); // refused at the read, before the record event
    await expectReported(user.id, "claim_subject", raw);
  });

  it("ensureSubjectRecord: the re-read after a lost create sees the damaged record and refuses", async () => {
    const { user, key } = await account();
    const real = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === claimSubjectKey(user.id)) { store.setRaw(k, raw); return false; }
      return real(k, v);
    };
    expect(await claim(user, key, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect((await events("claim_subject_record_lost")).length).toBe(1);
    await expectReported(user.id, "claim_subject", raw);
  });

  it("does not block a lapse: login processes it and the record is left as it was", async () => {
    const { user, key } = await account();
    await cut(user, key);
    await store.setJSON(claimKey(user.id), pending(HA, -1000));
    store.setRaw(claimSubjectKey(user.id), raw);
    const bytes = (await state())[claimSubjectKey(user.id)];
    const r = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), ctx);
    expect(r.status).toBe(200);
    expect(await store.get(claimKey(user.id))).toBeNull();
    expect((await state())[claimSubjectKey(user.id)]).toBe(bytes);
    expect((await events("claim_expired")).length).toBe(1);
    await expectReported(user.id, "claim_subject", raw);
  });
});

describe("seatState unknown (the other account's marker is unreadable)", () => {
  const RAW = "not json{";

  it("lockedAgainst: a record whose subject is seated there binds", async () => {
    const x = await account();
    const y = await account();
    await store.setJSON(claimSubjectKey(x.user.id), { issuer: PINNED_ISSUER, subject_hash: HB, at: "t" });
    await store.setJSON("identity/" + HB, { user_id: y.user.id });
    const { cookie, bind } = await bindOf(x.user, x.key);
    store.setRaw(claimKey(y.user.id), RAW);
    const before = await state();
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await state()).toEqual(before);
    await expectReported(y.user.id, "claims", RAW);
  });

  it("settleStaleRecord: such a record, appearing after the proof, is not voided", async () => {
    const x = await account();
    const y = await account();
    await store.setJSON("identity/" + HB, { user_id: y.user.id });
    store.setRaw(claimKey(y.user.id), RAW);
    const { cookie, bind } = await bindOf(x.user, x.key);
    const real = store.get.bind(store);
    let reads = 0;
    store.get = async (k: string, o?: any) => {
      if (k === claimSubjectKey(x.user.id) && o?.type === "arrayBuffer" && ++reads === 4) await store.setJSON(k, { issuer: PINNED_ISSUER, subject_hash: HB, at: "t" });
      return real(k, o);
    };
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await store.get(claimKey(x.user.id))).toBeNull();
    expect(await events("claim_subject_released")).toEqual([]);
    await expectReported(y.user.id, "claims", RAW);
  });

  it("a lapse writes the record and goes ahead; the record binds until a done marker is restored, then it is voided", async () => {
    const x = await account();
    const y = await account();
    await cut(x.user, x.key);
    await store.setJSON(claimKey(x.user.id), pending(HA, -1000));
    await store.setJSON("identity/" + HA, { user_id: y.user.id });
    store.setRaw(claimKey(y.user.id), RAW);
    expect(await processLapsedClaim(x.user.id)).toBe(true);
    expect(await store.get(claimKey(x.user.id))).toBeNull();
    expect(await store.get(claimSubjectKey(x.user.id))).toMatchObject({ subject_hash: HA });
    expect(await store.get("identity/" + HA)).toEqual({ user_id: y.user.id });
    expect((await events("claim_expired")).length).toBe(1);
    await expectReported(y.user.id, "claims", RAW);
    expect(await claim(x.user, x.key, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" }); // still bound
    await store.setJSON(claimKey(y.user.id), done(HA)); // restored
    expect(await claim(x.user, x.key, SUB_B)).toMatchObject({ ok: true });
    expect((await events("claim_subject_released")).length).toBe(1);
  });

  it("finalize on the resume path refuses through refuseSeated: no seat row written, no revocation, no done marker", async () => {
    const x = await account();
    const y = await account();
    await cut(x.user, x.key);
    store.setRaw(claimKey(y.user.id), RAW);
    const idKey = identityKey(PINNED_ISSUER, SUB_A);
    const real = store.get.bind(store);
    let reads = 0;
    // the race: the seat row names this account when resume reads it, the other one afterwards
    store.get = async (k: string, o?: any) => (k === idKey && ++reads > 1 ? { user_id: y.user.id } : real(k, o));
    const writes: string[] = [];
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => (writes.push(k), realNew(k, v));
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(writes).not.toContain(idKey);
    expect((await events("claim_refused")).length).toBe(1);
    expect(await events("claim")).toEqual([]);
    expect((await lookupKey(x.spare))!.ref.revoked).toBe(false);
    expect(await store.get(claimKey(x.user.id))).toMatchObject({ status: "pending" });
    expect(await store.get(claimSubjectKey(x.user.id))).toMatchObject({ subject_hash: HA });
    await expectReported(y.user.id, "claims", RAW);
  });

  it("finalize on the first path (unknown forced): no revocation, no done marker, seat row and pending marker kept", async () => {
    const x = await account();
    const y = await account();
    store.setRaw(claimKey(y.user.id), RAW);
    const idKey = identityKey(PINNED_ISSUER, SUB_A);
    const realGet = store.get.bind(store);
    const realNew = store.setJSONIfNew.bind(store);
    let seated = false;
    store.setJSONIfNew = async (k: string, v: any) => {
      const ok = await realNew(k, v);
      if (k === idKey) seated = true;
      return ok;
    };
    store.get = async (k: string, o?: any) => (k === idKey && seated ? { user_id: y.user.id } : realGet(k, o));
    expect(await claim(x.user, x.key, SUB_A)).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect(await events("claim")).toEqual([]);
    expect((await lookupKey(x.spare))!.ref.revoked).toBe(false);
    expect(await store.get(claimKey(x.user.id))).toMatchObject({ status: "pending" });
    expect(await realGet(idKey)).toEqual({ user_id: x.user.id });
  });
});

describe("event cap, client answers, scan of the subject's own marker", () => {
  const RAW = "not json{";

  it("caps the outbox events at the locked_event limit (50 per window); every read still logs", async () => {
    const { user } = await account();
    const cookie = await cookieOf(user);
    store.setRaw(claimKey(user.id), RAW);
    for (let i = 0; i < 55; i++) expect((await checkSession(reqWith(cookie))).ok).toBe(false);
    expect((await events("claim_state_unreadable")).length).toBe(50);
    expect(alerts().length).toBe(55);
    // other blob bytes are a different counter
    store.setRaw(claimKey(user.id), "other{");
    await checkSession(reqWith(cookie));
    expect((await events("claim_state_unreadable")).length).toBe(51);
  });

  it("claim start: the body carries key_unknown only", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const headers = await csrfHeaders(cookie);
    store.setRaw(claimKey(user.id), RAW);
    const r = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers, body: JSON.stringify({ api_key: key }) }), ctx);
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: { code: "key_unknown", message: "Claim refused: key_unknown" } });
    expect(logged.some((l) => l[0] === "claim refused" && l[1] === "claim_state_unreadable")).toBe(true);
  });

  /** A real callback for SUB_A through the route. */
  async function signIn() {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    let token = "";
    setOidcDepsForTesting({
      now: () => new Date(),
      fetch: (async () => new Response(JSON.stringify({ id_token: token }), { status: 200 })) as any,
      getKey: async () => publicKey,
    });
    const s = await startSignIn();
    if (!s.ok) throw new Error(s.code);
    const rec = await store.get(preloginKey(s.state));
    const nowS = Math.floor(Date.now() / 1000);
    token = await new SignJWT({ iss: PINNED_ISSUER, aud: "test-client-console", sub: SUB_A, exp: nowS + 300, iat: nowS - 10, nonce: rec.nonce }).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(privateKey);
    const url = REDIRECT_URI + "?" + new URLSearchParams({ code: "c", state: s.state });
    return () => oidcHandler(new Request(url, { headers: { cookie: "__Host-ff_prelogin=" + s.state } }), ctx);
  }
  const sessionCookies = (r: Response) => r.headers.getSetCookie().filter((c) => c.startsWith("__Host-ff_session="));

  it("callback with the seat row naming a damaged marker: the redirect carries key_unknown only, no session", async () => {
    const { user } = await account();
    await store.setJSON(identityKey(PINNED_ISSUER, SUB_A), { user_id: user.id });
    store.setRaw(claimKey(user.id), RAW);
    const r = await (await signIn())();
    expect(r.headers.get("location")).toBe("/app.html?claim_error=key_unknown");
    expect(sessionCookies(r)).toEqual([]);
    await expectReported(user.id, "claims", RAW);
  });

  it("the resolving subject's own damaged marker and no seat row: no_seat, no session, no claim-state write", async () => {
    const { user } = await account();
    store.setRaw(claimKey(user.id), RAW);
    const run = await signIn();
    const claimStateOnly = async () => Object.fromEntries(Object.entries(await state()).filter(([k]) => !k.startsWith("prelogin")));
    const before = await claimStateOnly();
    const r = await run();
    expect(r.headers.get("location")).toBe("/?error=sign_in_failed");
    expect(sessionCookies(r)).toEqual([]);
    expect(logged.some((l) => l[0] === "oidc callback refused" && l[1] === "no_seat")).toBe(true);
    expect(await claimStateOnly()).toEqual(before);
    await expectReported(user.id, "claims", RAW);
  });
});
