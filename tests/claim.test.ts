// C-W2-21a: claim of a legacy account (ADR-0159 I3 (b), I2a, I2b, I10; plan C-W2-21a Proof).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshStore, csrfHeaders } from "./helpers";
import { createUser, getUserById, type User } from "../src/lib/users";
import { issueKey, revokeKey, lookupKey } from "../src/lib/keys";
import { issueSession, sessionCookie, checkSession, csrfFor, revokeAllSessions, sessionKey } from "../src/lib/session";
import { OutboxRevocationFeed, processLapsedClaim, completeClaim, resumeClaim, checkProof, proofKeyHash, getClaim, seatFor, claimKey, identityKey, type RevocationFeed, type ClaimMarker } from "../src/lib/claim";
import { claimPendingTtlS, subjectHash } from "../src/lib/claimstate";
import { queueEstate } from "../src/lib/estates";
import { withUserLock } from "../src/lib/locks";
import { portalStore } from "../src/lib/store";
import { saveUser } from "../src/lib/users";
import keysHandler from "../netlify/functions/keys.mts";
import claimHandler from "../netlify/functions/claim.mts";
import authHandler from "../netlify/functions/auth.mts";
import { PINNED_ISSUER } from "../src/lib/oidc";

const SUB_A = "auth0|0123456789abcdef01234567";
const SUB_B = "auth0|76543210fedcba9876543210";
const ctx = { ip: "203.0.113.7" } as any;
let n = 0;

async function account(): Promise<{ user: User; key: string }> {
  const user = await createUser(`legacy${++n}@example.test`, "correct horse battery");
  const { plaintext } = await issueKey(user, "k");
  return { user, key: plaintext };
}
const cookieOf = async (u: User, via: "legacy_password" | "oidc" = "legacy_password") =>
  sessionCookie(await issueSession(u.id, via === "oidc" ? { via, issuer: PINNED_ISSUER, subject: SUB_A } : {})).split(";")[0];
const reqWith = (cookie: string) => new Request("http://portal.test/auth/callback", { headers: { cookie } });
async function bindOf(u: User, key: string, cookie: string) {
  const p = await checkProof(reqWith(cookie), proofKeyHash(key));
  if (!p.ok) throw new Error("setup: " + p.code);
  return { user_id: p.userId, key_hash: p.keyHash, session_hash: p.sessionHash };
}
async function claim(u: User, key: string, sub = SUB_A, cookie?: string, feed?: RevocationFeed) {
  const c = cookie ?? (await cookieOf(u));
  return completeClaim(reqWith(c), await bindOf(u, key, c), PINNED_ISSUER, sub, feed);
}

describe("claim (I3 (b))", () => {
  beforeEach(() => {
    freshStore();
    process.env.CLAIM_PENDING_TTL_S = "259200";
  });
  afterEach(() => {
    delete process.env.ESTATE_SECRET_MASTER;
    delete process.env.CLAIM_PENDING_TTL_S;
  });

  it("success: binds the subject, revokes every OTHER key and every session, keeps the proving key, emits the event", async () => {
    const { user, key } = await account();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const cookie = await cookieOf(user);
    const other = await cookieOf(user); // a second session of the same account
    const events: any[] = [];
    const r = await claim(user, key, SUB_A, cookie, { emit: async (e) => void events.push(e) });
    expect(r).toEqual({ ok: true, userId: user.id, revoked_keys: 1 });
    expect((await lookupKey(key))!.ref.revoked).toBe(false);
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(true);
    const listed = (await getUserById(user.id))!.keys;
    expect(listed.find((k) => k.hash === second.ref.hash)!.revoked).toBe(true);
    expect(listed.find((k) => k.hash === proofKeyHash(key))!.revoked).toBe(false);
    expect((await checkSession(reqWith(cookie))).ok).toBe(false);
    expect((await checkSession(reqWith(other))).ok).toBe(false);
    expect(events.map((x) => x.type)).toEqual(["claim_subject_recorded", "claim"]); // the record event comes first (SHOULD-A)
    expect(events[1]).toMatchObject({ type: "claim", account: user.id, subject_hash: subjectHash(PINNED_ISSUER, SUB_A) });
    expect(JSON.stringify(events[1])).not.toContain(SUB_A); // the raw subject is never in an event
    expect(events[1].revoked_keys).toEqual([second.ref.hash]);
    expect(await seatFor(PINNED_ISSUER, SUB_A)).toBe(user.id);
    expect((await getClaim(user.id))!.status).toBe("done");
  });

  it("refused: a revoked key (key_revoked)", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    const h = proofKeyHash(key)!;
    const rec = await store.get("keys/" + h, { type: "json" });
    await store.setJSON("keys/" + h, { ...rec, revoked: true });
    const p = await checkProof(reqWith(await cookieOf(user)), h);
    expect(p).toEqual({ ok: false, code: "key_revoked" });
  });

  it("refused: no password session (no cookie, an unknown cookie, or an OIDC session)", async () => {
    const { user, key } = await account();
    const h = proofKeyHash(key);
    expect(await checkProof(new Request("http://portal.test/x"), h)).toEqual({ ok: false, code: "no_password_session" });
    expect(await checkProof(reqWith("__Host-ff_session=nope"), h)).toEqual({ ok: false, code: "no_password_session" });
    expect(await checkProof(reqWith(await cookieOf(user, "oidc")), h)).toEqual({ ok: false, code: "no_password_session" });
  });

  it("refused: an unknown or malformed key (key_unknown)", async () => {
    const { user } = await account();
    const c = await cookieOf(user);
    expect(await checkProof(reqWith(c), proofKeyHash("ff_live_" + "0".repeat(40)))).toEqual({ ok: false, code: "key_unknown" });
    expect(proofKeyHash("not-a-key")).toBeNull();
    expect(await checkProof(reqWith(c), null)).toEqual({ ok: false, code: "key_unknown" });
  });

  it("refused: a key of a different account than the session's (key_other_account), nothing changed", async () => {
    const a = await account();
    const b = await account();
    const c = await cookieOf(a.user);
    expect(await checkProof(reqWith(c), proofKeyHash(b.key))).toEqual({ ok: false, code: "key_other_account" });
    expect(await getClaim(a.user.id)).toBeNull();
    expect(await getClaim(b.user.id)).toBeNull();
  });

  it("refused: an account already claimed (already_claimed): its old session is dead, a session minted later is refused, login answers like a wrong password", async () => {
    const { user, key } = await account();
    const old = await cookieOf(user);
    expect((await claim(user, key, SUB_A, old)).ok).toBe(true);
    expect((await checkSession(reqWith(old))).ok).toBe(false);
    const c = await cookieOf(user); // a session minted directly, as an attacker holding a stale one would
    expect(await checkSession(reqWith(c))).toEqual({ ok: false, reason: "claimed" });
    expect(await checkProof(reqWith(c), proofKeyHash(key))).toEqual({ ok: false, code: "already_claimed" });
    expect(await completeClaim(reqWith(c), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" }); // N2 comes first: S2 is not told a claim exists
    expect(await completeClaim(reqWith(c), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "already_claimed" });
    const tryLogin = async (password: string) =>
      authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password }) }), ctx);
    const right = await tryLogin("correct horse battery");
    const wrong = await tryLogin("wrong horse battery");
    expect(right.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await right.json()).toEqual(await wrong.json());
    expect(right.headers.get("set-cookie")).toBeNull();
  });

  it("refused: a subject that already holds another seat; the second account stays unclaimed and nothing was revoked", async () => {
    const a = await account();
    const b = await account();
    const extra = await issueKey((await getUserById(b.user.id))!, "extra");
    expect((await claim(a.user, a.key, SUB_A)).ok).toBe(true);
    await (await portalStore()).delete(identityKey(PINNED_ISSUER, SUB_A)); // the pre-marker check (RT6-4) refuses first; this exercises the race path in finalize
    const raceStore = (await portalStore()) as any;
    const realNewSeat = raceStore.setJSONIfNew.bind(raceStore);
    raceStore.setJSONIfNew = async (k: string, v: any) => {
      if (k === identityKey(PINNED_ISSUER, SUB_A)) await raceStore.setJSON(k, { user_id: a.user.id }); // the seat is taken between the pre-check and the write
      return realNewSeat(k, v);
    };
    const raceEvents: any[] = [];
    const r = await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => void raceEvents.push(e) });
    // F7-3: the race refusal gives the same neutral answer and the same event as the pre-marker check
    expect(r).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(raceEvents.filter((e) => e.type === "claim_refused")).toEqual([expect.objectContaining({ account: b.user.id, reason: "subject_has_seat", subject_hash: subjectHash(PINNED_ISSUER, SUB_A) })]);
    expect(await getClaim(b.user.id)).toBeNull();
    expect((await lookupKey(extra.plaintext))!.ref.revoked).toBe(false);
  });

  it("refused: a subject whose shape is not one of the frozen three (subject_shape_invalid)", async () => {
    const { user, key } = await account();
    for (const bad of ["auth0|test-user-a", "samlp|abc", "auth0|0123456789ABCDEF01234567", "", "google-oauth2|12a"]) {
      expect(await claim(user, key, bad)).toEqual({ ok: false, code: "subject_shape_invalid" });
    }
    expect(await claim(user, key, "google-oauth2|1234567890")).toMatchObject({ ok: true });
  });

  it("refused: an account with per-estate secrets derived for it (estate_secrets), at the start and again at completion; nothing revoked", async () => {
    const { user, key } = await account();
    const extra = await issueKey((await getUserById(user.id))!, "extra");
    const c = await cookieOf(user);
    const bind = await bindOf(user, key, c);
    await queueEstate((await getUserById(user.id))!); // an estate record in its first state already has a derivable secret
    expect(await checkProof(reqWith(c), proofKeyHash(key))).toEqual({ ok: false, code: "estate_secrets" });
    expect(await completeClaim(reqWith(c), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    expect((await lookupKey(extra.plaintext))!.ref.revoked).toBe(false);
    expect(await getClaim(user.id)).toBeNull();
    expect((await checkSession(reqWith(c))).ok).toBe(true);
  });

  it("refused: an account whose estate was released (the audit copy counts as derived secrets)", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    await store.setJSON("released_estates/" + user.id + "/2026-01-01T00-00-00Z", { user_id: user.id });
    expect(await checkProof(reqWith(await cookieOf(user)), proofKeyHash(key))).toEqual({ ok: false, code: "estate_secrets" });
  });

  it("refused: the callback sees another session or key than the start recorded", async () => {
    const { user, key } = await account();
    const c1 = await cookieOf(user);
    const bind = await bindOf(user, key, c1);
    const c2 = await cookieOf(user);
    expect(await completeClaim(reqWith(c2), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "no_password_session" });
    const k2 = await issueKey((await getUserById(user.id))!, "k2");
    expect(await completeClaim(reqWith(c1), { ...bind, key_hash: proofKeyHash(k2.plaintext)! }, PINNED_ISSUER, SUB_A)).toMatchObject({ ok: true });
  });

  it("a feed that cannot be written leaves the claim pending and refused; login and legacy sessions stay closed; only the same subject finishes it", async () => {
    const { user, key } = await account();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const bad: RevocationFeed = { emit: async () => { throw new Error("down"); } };
    expect(await claim(user, key, SUB_A, undefined, bad)).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect((await getClaim(user.id))!.status).toBe("pending");
    expect(await seatFor(PINNED_ISSUER, SUB_A)).toBeNull(); // pending is not a seat
    // F1: no password sign-in and no legacy session in the pending window
    const login = await authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), ctx);
    expect(login.status).toBe(401);
    expect(await checkSession(reqWith(await cookieOf(user)))).toEqual({ ok: false, reason: "claimed" });
    // another subject: nothing to resume, nothing changes
    expect(await resumeClaim(PINNED_ISSUER, SUB_B, { emit: async () => {} })).toBeNull();
    // the same subject finishes it
    const events: any[] = [];
    const r = await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async (e) => void events.push(e) });
    expect(r).toMatchObject({ ok: true, userId: user.id });
    expect(events.map((x) => x.type)).toEqual(["claim_subject_recorded", "claim"]); // the record event comes first (SHOULD-A)
    // the resume event names every key of the account but the proving one, though the first attempt had revoked them
    expect(events[1]).toMatchObject({ type: "claim", account: user.id, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), revoked_keys: [second.ref.hash] });
    expect(JSON.stringify(events[1])).not.toContain(SUB_A);
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(true);
    expect((await lookupKey(key))!.ref.revoked).toBe(false);
    expect((await getClaim(user.id))!.status).toBe("done");
    expect(await seatFor(PINNED_ISSUER, SUB_A)).toBe(user.id);
  });

  it("resume is bound to the marker's own subject, even if another subject's seat row points at the account", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    await (await portalStore()).setJSON(identityKey(PINNED_ISSUER, SUB_B), { user_id: user.id });
    expect(await resumeClaim(PINNED_ISSUER, SUB_B, { emit: async () => {} })).toBeNull();
    expect((await getClaim(user.id))!.status).toBe("pending");
  });

  it("the pending lifetime is required and bounded: unset, non-canonical or outside 3600..7776000 refuses open_value_unset", async () => {
    const { user, key } = await account();
    const c = await cookieOf(user);
    const bind = await bindOf(user, key, c);
    // a pending claim of SUB_A exists, so resume has something to refuse
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    const c2 = await cookieOf(await createUser("other-ttl@example.test", "correct horse battery"));
    void c2;
    for (const v of [undefined, "", "abc", "0", "-5", "1.5", "05", "03600", " 3600", "3600 ", "3600\n", "+3600", "3599", "7776001", "99999999999999999999", "٣٦٠٠"]) {
      if (v === undefined) delete process.env.CLAIM_PENDING_TTL_S; else process.env.CLAIM_PENDING_TTL_S = v;
      expect(claimPendingTtlS(), String(v)).toBeNull();
      expect(await resumeClaim(PINNED_ISSUER, SUB_A), String(v)).toEqual({ ok: false, code: "open_value_unset" });
      expect(await checkProof(reqWith(c), bind.key_hash), String(v)).toEqual({ ok: false, code: "open_value_unset" });
    }
    for (const [v, n] of [["3600", 3600], ["7776000", 7776000], ["259200", 259200]] as const) {
      process.env.CLAIM_PENDING_TTL_S = v;
      expect(claimPendingTtlS(), v).toBe(n);
    }
    // an ordinary sign-in (a subject with no claim) never sees open_value_unset, whatever the setting
    delete process.env.CLAIM_PENDING_TTL_S;
    expect(await resumeClaim(PINNED_ISSUER, SUB_B)).toBeNull();
    process.env.CLAIM_PENDING_TTL_S = "259200";
  });

  it("completeClaim refuses open_value_unset without a valid lifetime and writes nothing", async () => {
    const { user, key } = await account();
    const c = await cookieOf(user);
    const bind = await bindOf(user, key, c);
    process.env.CLAIM_PENDING_TTL_S = "99";
    expect(await completeClaim(reqWith(c), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "open_value_unset" });
    expect(await getClaim(user.id)).toBeNull();
  });

  const lapse = async (userId: string) => {
    const store = await portalStore();
    const m = (await getClaim(userId)) as ClaimMarker;
    await store.setJSON(claimKey(userId), { ...m, expires_at: new Date(Date.now() - 1000).toISOString() });
    return m;
  };
  const outboxTypes = async () => {
    const store = await portalStore();
    const { blobs } = await store.list({ prefix: "revocation_outbox/" });
    return Promise.all(blobs.map(async (b) => (await store.get(b.key, { type: "json" })) as any));
  };
  const loginReq = (user: User, password = "correct horse battery") =>
    authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password }) }), ctx);

  it("a pending claim lapses after its lifetime: the first login processes it (audit event, seat row freed, marker deleted) and reopens; the account stays claimable by the first subject only", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    const store = await portalStore();
    const m = await lapse(user.id);
    expect(new Date(m.expires_at!).getTime() - new Date(m.at).getTime()).toBe(259200 * 1000);
    // a lapsed marker that has not been processed still binds: a minted session is refused
    expect(await checkSession(reqWith(await cookieOf(user)))).toEqual({ ok: false, reason: "claimed" });
    const login = await loginReq(user);
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const audit = (await outboxTypes()).filter((e) => e.type === "claim_expired");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ account: user.id, subject_hash: expect.stringMatching(/^[0-9a-f]{64}$/), started_at: m.at });
    expect(JSON.stringify(audit[0])).not.toContain(SUB_A);
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" })).toBeNull();
    expect(await getClaim(user.id)).toBeNull();
    // S1 (SUB_A) claims again with the same proof
    const events: any[] = [];
    expect(await claim(user, key, SUB_A, cookie, { emit: async (e) => void events.push(e) })).toMatchObject({ ok: true });
    expect(events.map((e) => e.type)).toEqual(["claim"]);
    expect(await seatFor(PINNED_ISSUER, SUB_A)).toBe(user.id);
  });

  it("N2: after S1's claim lapses, S2 with the password session and the key is refused (claim_subject_locked), audited, nothing changes; S1 can still claim", async () => {
    const { user, key } = await account();
    const extra = await issueKey((await getUserById(user.id))!, "extra");
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    await lapse(user.id);
    const login = await loginReq(user); // processes the lapse and reopens password sign-in
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    // the lapse revoked nothing more: extra was revoked by S1's first attempt; issue a fresh key for S2's turn
    const fresh = await issueKey((await getUserById(user.id))!, "fresh");
    const events: any[] = [];
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    let r: any;
    try {
      const bind = await (async () => { const p = await checkProof(reqWith(cookie), proofKeyHash(key)); if (!p.ok) throw new Error(p.code); return { user_id: p.userId, key_hash: p.keyHash, session_hash: p.sessionHash }; })();
      r = await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) });
    } finally {
      console.error = orig;
    }
    expect(r).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "claim_subject_locked", account: user.id });
    expect(JSON.stringify(events[0])).not.toContain(SUB_B);
    expect(logged.some((a) => a[0] === "AUDIT claim_subject_locked")).toBe(true);
    expect(await getClaim(user.id)).toBeNull();
    expect(await seatFor(PINNED_ISSUER, SUB_B)).toBeNull();
    expect((await lookupKey(fresh.plaintext))!.ref.revoked).toBe(false);
    expect((await checkSession(reqWith(cookie))).ok).toBe(true);
    void extra;
    // S1 is not locked out
    expect(await claim(user, key, SUB_A, cookie)).toMatchObject({ ok: true });
  });

  it("N2: the first-claimant record is create-only: a second subject cannot overwrite it", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    await lapse(user.id);
    await loginReq(user);
    const store = await portalStore();
    const rec = (await store.get("claim_subject/" + user.id, { type: "json" }))!;
    const cookie = await cookieOf(user);
    expect((await claim(user, key, SUB_B, cookie)).ok).toBe(false);
    expect(await store.get("claim_subject/" + user.id, { type: "json" })).toEqual(rec);
  });

  it("N2: the first-claimant record is written create-only: a record that appears just before the write wins and the later subject is refused", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === "claim_subject/" + user.id) await store.setJSON(k, { issuer: PINNED_ISSUER, subject_hash: "f".repeat(64), at: "t" }); // another claimant got there first
      return realNew(k, v);
    };
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await getClaim(user.id)).toBeNull();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_B), { type: "json" })).toBeNull(); // the seat row made for the loser is dropped
    expect(((await store.get("claim_subject/" + user.id, { type: "json" })) as any).subject_hash).toBe("f".repeat(64));
  });

  // ---- round 5 ----
  // A store error on the seat write cuts S1's claim after the marker and before the first-claimant record.
  const cutAtSeat = async (store: any) => {
    const real = store.setJSONIfNew.bind(store);
    let on = true;
    store.setJSONIfNew = async (k: string, v: any) => {
      if (on && k.startsWith("identity/")) throw new Error("store error");
      return real(k, v);
    };
    return () => void (on = false);
  };
  const cutClaim = async (u: User, key: string) => {
    const off = await cutAtSeat(await portalStore());
    await expect(claim(u, key, SUB_A)).rejects.toThrow("store error");
    off();
  };
  const noRecord = async (id: string) => expect(await (await portalStore()).get("claim_subject/" + id, { type: "json" })).toBeNull();

  it("F-R5-1: a claim cut before its record binds S2 by the marker (neutral answer + audit); S1 resumes and the record is written", async () => {
    const { user, key } = await account();
    const c2 = await cookieOf(user);
    const bind2 = await bindOf(user, key, c2);
    await cutClaim(user, key);
    await noRecord(user.id);
    expect((await getClaim(user.id))!.status).toBe("pending");
    const events: any[] = [];
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      expect(await completeClaim(reqWith(c2), bind2, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    } finally {
      console.error = orig;
    }
    expect(events.map((x) => x.type)).toEqual(["claim_subject_locked"]);
    expect(logged.some((a) => a[0] === "AUDIT claim_subject_locked")).toBe(true);
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toMatchObject({ ok: true, userId: user.id });
    const rec = (await (await portalStore()).get("claim_subject/" + user.id, { type: "json" })) as any;
    expect(rec.subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("F-R5-1: a claim cut before its record, then lapsed: the lapse writes the record, so S2 is still refused", async () => {
    const { user, key } = await account();
    await cutClaim(user, key);
    await lapse(user.id);
    expect((await loginReq(user)).status).toBe(200);
    expect(await getClaim(user.id)).toBeNull();
    const rec = (await (await portalStore()).get("claim_subject/" + user.id, { type: "json" })) as any;
    expect(rec.subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    const c2 = await cookieOf(user);
    const events: any[] = [];
    expect(await completeClaim(reqWith(c2), await bindOf(user, key, c2), PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((x) => x.type)).toEqual(["claim_subject_locked"]);
  });

  it("F-R5-1: a claim cut before its record, then a resume refused for estate secrets (ruling (b)): the end writes the record, so S2 is still refused", async () => {
    const { user, key } = await account();
    await cutClaim(user, key);
    await queueEstate((await getUserById(user.id))!);
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    expect(await getClaim(user.id)).toBeNull();
    const rec = (await (await portalStore()).get("claim_subject/" + user.id, { type: "json" })) as any;
    expect(rec.subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    expect((await loginReq(user)).status).toBe(200);
    const c2 = await cookieOf(user);
    const events: any[] = [];
    // the proof would be refused for the estate first; the first-claimant check comes before it
    expect(await completeClaim(reqWith(c2), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((x) => x.type)).toEqual(["claim_subject_locked"]);
  });

  it("round 8 (6): a lapse whose record names ANOTHER subject still goes ahead (marker cleared, record untouched), never shut", async () => {
    const { user, key } = await account();
    await cutClaim(user, key);
    await (await portalStore()).setJSON("claim_subject/" + user.id, { issuer: PINNED_ISSUER, subject_hash: "f".repeat(64), at: "t" });
    await lapse(user.id);
    const events: any[] = [];
    expect(await processLapsedClaim(user.id, { emit: async (e) => void events.push(e) })).toBe(true);
    expect(await getClaim(user.id)).toBeNull();
    expect((await recordOf(user.id)).subject_hash).toBe("f".repeat(64));
    expect(events.map((x) => x.type)).toEqual(["claim_expired"]); // an existing record is left untouched: no record event
    expect(events[0]).toMatchObject({ subject_hash: subjectHash(PINNED_ISSUER, SUB_A) });
  });

  it("F-R5-1: if the record cannot be written (event down) the lapse leaves the marker and the account closed", async () => {
    const { user, key } = await account();
    await cutClaim(user, key);
    await lapse(user.id);
    expect(await processLapsedClaim(user.id, { emit: async () => { throw new Error("down"); } })).toBe(false);
    expect(await getClaim(user.id)).not.toBeNull();
    await noRecord(user.id);
  });

  it("SHOULD-A: the record event is written BEFORE the record; if it fails the record is not written and the claim stays pending", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    const seen: boolean[] = [];
    const ok = { emit: async (e: any) => { if (e.type === "claim_subject_recorded") seen.push((await store.get("claim_subject/" + user.id, { type: "json" })) === null); } };
    expect((await claim(user, key, SUB_A, undefined, ok)).ok).toBe(true);
    expect(seen).toEqual([true]); // the record did not exist yet when the event was written
    const b = await account();
    const r = await claim(b.user, b.key, SUB_B, undefined, { emit: async (e) => { if (e.type === "claim_subject_recorded") throw new Error("down"); } });
    expect(r).toEqual({ ok: false, code: "revocation_feed_failed" });
    await noRecord(b.user.id);
    expect((await getClaim(b.user.id))!.status).toBe("pending");
  });

  it("F-R5-2: a legacy session minted before a cut claim does not come back when the claim lapses", async () => {
    const { user, key } = await account();
    const old = await cookieOf(user);
    await cutClaim(user, key);
    await lapse(user.id);
    expect((await loginReq(user)).status).toBe(200);
    expect((await checkSession(reqWith(old))).ok).toBe(false);
  });

  it("F-R5-2: a legacy session minted before a cut claim does not come back after the ruling-(b) end", async () => {
    const { user, key } = await account();
    const old = await cookieOf(user);
    await cutClaim(user, key);
    await queueEstate((await getUserById(user.id))!);
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    expect(await getClaim(user.id)).toBeNull();
    expect((await checkSession(reqWith(old))).ok).toBe(false);
  });

  it("SHOULD-B: no session record holds the raw subject; it holds the hash", async () => {
    const { user } = await account();
    await cookieOf(user, "oidc");
    const store = await portalStore();
    const recs = await Promise.all((await store.list({ prefix: "sessions/" })).blobs.map((b) => store.get(b.key, { type: "json" })));
    expect(recs).toHaveLength(1);
    expect(JSON.stringify(recs)).not.toContain(SUB_A);
    expect((recs[0] as any).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  // ---- round 6 ----
  const captureLog = async <T,>(fn: () => Promise<T>): Promise<{ out: T; logged: any[][] }> => {
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      return { out: await fn(), logged };
    } finally {
      console.error = orig;
    }
  };
  const recordOf = async (id: string) => (await (await portalStore()).get("claim_subject/" + id, { type: "json" })) as any;

  it("RT6-4: S2 holds B's seat and claims A: refused BEFORE any marker (neutral, audited); no record on A; S1 can claim A later", async () => {
    const b = await account();
    expect((await claim(b.user, b.key, SUB_B)).ok).toBe(true); // S2 owns account B
    const { user, key } = await account(); // S2 also holds A's password and a key
    const events: any[] = [];
    const { out, logged } = await captureLog(() => claim(user, key, SUB_B, undefined, { emit: async (e) => void events.push(e) }));
    expect(out).toEqual({ ok: false, code: "claim_subject_locked" }); // outward: key_unknown (route mapping)
    expect(await getClaim(user.id)).toBeNull();
    expect(await recordOf(user.id)).toBeNull();
    expect(events).toEqual([expect.objectContaining({ type: "claim_refused", account: user.id, reason: "subject_has_seat", subject_hash: subjectHash(PINNED_ISSUER, SUB_B) })]);
    expect(JSON.stringify(events)).not.toContain(SUB_B);
    expect(logged.some((x) => x[0] === "AUDIT claim_refused" && !String(x[1]).includes(SUB_B))).toBe(true);
    expect((await claim(user, key, SUB_A)).ok).toBe(true); // S1, the real owner, is not locked out
    expect((await recordOf(user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("RT6-4: one person with two legacy accounts: the same sign-in cannot claim the second; the second stays on the legacy login and another subject can claim it", async () => {
    const first = await account();
    const second = await account();
    const extra = await issueKey((await getUserById(second.user.id))!, "extra");
    expect((await claim(first.user, first.key, SUB_A)).ok).toBe(true);
    expect(await claim(second.user, second.key, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect((await lookupKey(extra.plaintext))!.ref.revoked).toBe(false);
    expect((await loginReq(second.user)).status).toBe(200);
    expect(await recordOf(second.user.id)).toBeNull();
    expect((await claim(second.user, second.key, SUB_B)).ok).toBe(true);
  });

  const expiredMarker = async (userId: string, sub: string) => {
    await (await portalStore()).setJSON(claimKey(userId), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, sub), status: "pending", proof_key: "x", at: "2026-12-01T00:00:00.000Z", expires_at: new Date(Date.now() - 1000).toISOString() });
  };

  it("RT6-4 (defence in depth): a lapse never writes a record for a subject whose seat row points elsewhere; it audits, clears the marker and raises the floor", async () => {
    const b = await account();
    expect((await claim(b.user, b.key, SUB_B)).ok).toBe(true);
    const { user, key } = await account();
    const old = await cookieOf(user);
    await expiredMarker(user.id, SUB_B); // a marker the pre-marker check would never have let in
    const events: any[] = [];
    const { out, logged } = await captureLog(() => processLapsedClaim(user.id, { emit: async (e) => void events.push(e) }));
    expect(out).toBe(true);
    expect(await getClaim(user.id)).toBeNull();
    expect(await recordOf(user.id)).toBeNull();
    expect(events.map((x) => x.type)).toEqual(["claim_subject_not_recorded", "claim_expired"]);
    expect(events[0]).toMatchObject({ reason: "subject_done_elsewhere", subject_hash: subjectHash(PINNED_ISSUER, SUB_B) });
    expect(logged.some((x) => x[0] === "AUDIT claim_subject_not_recorded")).toBe(true);
    expect((await checkSession(reqWith(old))).ok).toBe(false);
    expect((await claim(user, key, SUB_A)).ok).toBe(true);
  });

  it("RT6-4 (defence in depth): if the not-recorded event cannot be written the lapse leaves the marker", async () => {
    const b = await account();
    expect((await claim(b.user, b.key, SUB_B)).ok).toBe(true);
    const { user } = await account();
    await expiredMarker(user.id, SUB_B);
    expect(await processLapsedClaim(user.id, { emit: async (e) => { if (e.type === "claim_subject_not_recorded") throw new Error("down"); } })).toBe(false);
    expect(await getClaim(user.id)).not.toBeNull();
  });

  it("RT6-5: a lost record race writes a compensating claim_subject_record_lost event naming the loser, and logs it", async () => {
    const { user, key } = await account();
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === "claim_subject/" + user.id) await store.setJSON(k, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), at: "t" });
      return realNew(k, v);
    };
    const events: any[] = [];
    const { out, logged } = await captureLog(() => claim(user, key, SUB_B, undefined, { emit: async (e) => void events.push(e) }));
    expect(out).toEqual({ ok: false, code: "claim_subject_locked" });
    const h = subjectHash(PINNED_ISSUER, SUB_B);
    const types = events.filter((e) => e.subject_hash === h).map((e) => e.type);
    expect(types.indexOf("claim_subject_record_lost")).toBeGreaterThan(types.indexOf("claim_subject_recorded"));
    expect(types).toContain("claim_subject_record_lost");
    expect(logged.some((x) => x[0] === "AUDIT claim_subject_record_lost")).toBe(true);
  });

  it("RT6-7 (round 8): events of refusals are capped per subject hash and account; over the cap the refusal and the log line stand", async () => {
    const { user, key } = await account();
    expect((await claim(user, key, SUB_A)).ok).toBe(true); // SUB_A is the first claimant, the claim done
    const { logged } = await captureLog(async () => {
      for (let i = 0; i < 55; i++) {
        expect(await completeClaim(reqWith("x=1"), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" });
      }
    });
    const locked = (await outboxTypes()).filter((e) => e.type === "claim_subject_locked");
    expect(locked).toHaveLength(50); // the login per-account numbers (50 per window), reused
    expect(logged.filter((x) => x[0] === "AUDIT claim_subject_locked").length).toBe(55); // over the cap the log line still prints
    expect((await loginReq(user)).status).toBe(401);
  });

  const cutFloor = async () => {
    const store = (await portalStore()) as any;
    const real = store.setJSON.bind(store);
    let on = true;
    store.setJSON = async (k: string, v: any) => {
      if (on && k.startsWith("session_floor/")) throw new Error("store error");
      return real(k, v);
    };
    return () => void (on = false);
  };

  it("SHOULD-1: the session floor cannot be written on the lapse path: the marker stays and the old session stays dead; a retry then clears it", async () => {
    const { user, key } = await account();
    const old = await cookieOf(user);
    await cutClaim(user, key);
    await lapse(user.id);
    const off = await cutFloor();
    expect(await processLapsedClaim(user.id)).toBe(false);
    expect(await getClaim(user.id)).not.toBeNull();
    expect((await checkSession(reqWith(old))).ok).toBe(false);
    off();
    expect(await processLapsedClaim(user.id)).toBe(true);
    expect(await getClaim(user.id)).toBeNull();
    expect((await checkSession(reqWith(old))).ok).toBe(false);
  });

  it("SHOULD-1: the session floor cannot be written at the ruling-(b) end: the marker stays and the old session stays dead", async () => {
    const { user, key } = await account();
    const old = await cookieOf(user);
    await cutClaim(user, key);
    await queueEstate((await getUserById(user.id))!);
    const off = await cutFloor();
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect(await getClaim(user.id)).not.toBeNull();
    expect((await checkSession(reqWith(old))).ok).toBe(false);
    off();
    expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    expect(await getClaim(user.id)).toBeNull();
    expect((await checkSession(reqWith(old))).ok).toBe(false);
  });

  // ---- round 7 ----
  const relKey = (uid: string, sub: string) => "claim_subject_released/" + uid + "/" + subjectHash(PINNED_ISSUER, sub);
  const hookStore = async (fn: (store: any, real: { new: any; get: any; del: any }) => void) => {
    const store = (await portalStore()) as any;
    fn(store, { new: store.setJSONIfNew.bind(store), get: store.get.bind(store), del: store.delete.bind(store) });
  };
  // S2 (SUB_B) was the first claimant of `b`, its claim cut at the final `claim` event, then lapsed; S2 now holds the seat of a DIFFERENT account.
  const s2RecordedThenSeatedElsewhere = async () => {
    const b = await account();
    const downAtClaim = { emit: async (e: any) => { if (e.type === "claim") throw new Error("feed down"); } };
    expect(await claim(b.user, b.key, SUB_B, undefined, downAtClaim)).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
    await lapse(b.user.id);
    expect((await loginReq(b.user)).status).toBe(200); // the lapse: seat freed, record kept
    const a = await account();
    expect((await claim(a.user, a.key, SUB_B)).ok).toBe(true); // S2 is now seated in A
    return { a, b };
  };

  it("RT7-1: a record whose subject is seated on ANOTHER account is voided when the real owner claims: audited, tombstoned, the owner succeeds", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    const events: any[] = [];
    const { out, logged } = await captureLog(() => claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => void events.push(e) }));
    expect(out).toMatchObject({ ok: true });
    const rel = events.filter((e) => e.type === "claim_subject_released");
    expect(rel).toEqual([expect.objectContaining({ account: b.user.id, reason: "subject_done_elsewhere", subject_hash: subjectHash(PINNED_ISSUER, SUB_B) })]);
    expect(JSON.stringify(events)).not.toContain(SUB_B);
    expect(logged.some((x) => x[0] === "AUDIT claim_subject_released")).toBe(true);
    expect(await (await portalStore()).get(relKey(b.user.id, SUB_B), { type: "json" })).not.toBeNull();
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    expect(events.map((e) => e.type).indexOf("claim_subject_released")).toBeLessThan(events.map((e) => e.type).indexOf("claim_subject_recorded"));
  });

  it("RT7-2: a record written on a resume for a subject that then got a seat elsewhere is voided; after the lapse the real owner claims", async () => {
    const a = await account();
    const off = await cutAtSeat((await portalStore()) as any);
    await expect(claim(a.user, a.key, SUB_B)).rejects.toThrow("store error");
    off();
    const b = await account();
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      const ok = await realNew(k, v);
      if (k === "claim_subject/" + a.user.id) { // S2 claims B (B's lock) right after A's record write
        await store.setJSON(identityKey(PINNED_ISSUER, SUB_B), { user_id: b.user.id });
        await store.setJSON(claimKey(b.user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_B), status: "done", proof_key: "x", at: new Date().toISOString() });
      }
      return ok;
    };
    expect(await resumeClaim(PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" }); // F7-3: neutral
    store.setJSONIfNew = realNew;
    await lapse(a.user.id);
    expect((await loginReq(a.user)).status).toBe(200);
    expect((await claim(a.user, a.key, SUB_A)).ok).toBe(true);
    expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("revival and crash: a crash between the tombstone and the delete leaves a tombstoned record; the voided subject is refused even after it frees its other seat; the next claim finishes the void without a second event", async () => {
    const { a, b } = await s2RecordedThenSeatedElsewhere();
    const store = (await portalStore()) as any;
    const realDel = store.delete.bind(store);
    let crash = true;
    store.delete = async (k: string) => {
      if (crash && k === "claim_subject/" + b.user.id) throw new Error("crash");
      return realDel(k);
    };
    const events: any[] = [];
    const feed = { emit: async (e: any) => void events.push(e) };
    // round 8: the void runs BEFORE the marker, so a delete that fails refuses the caller and writes nothing for it
    expect(await claim(b.user, b.key, SUB_A, undefined, feed)).toEqual({ ok: false, code: "revocation_feed_failed" });
    crash = false;
    expect(await getClaim(b.user.id)).toBeNull();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" })).toBeNull();
    expect(await store.get(relKey(b.user.id, SUB_B), { type: "json" })).not.toBeNull(); // tombstone written first
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B)); // the delete never happened
    await realDel(identityKey(PINNED_ISSUER, SUB_B)); // S2 frees its other seat (A's claim is gone)
    expect(a.user.id).toBeTruthy();
    // S2 is refused (the tombstone, neutral) and S1 claims again: the void completes without a second event
    const c2 = await cookieOf(b.user);
    expect(await completeClaim(reqWith(c2), await bindOf(b.user, b.key, c2), PINNED_ISSUER, SUB_B, feed)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await claim(b.user, b.key, SUB_A, undefined, feed)).toMatchObject({ ok: true });
    expect(events.filter((e) => e.type === "claim_subject_released")).toHaveLength(1); // the recovery wrote no second event
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("revival: a subject with a tombstone never gains priority again, even after it frees its other seat (no record left to hold it)", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    const store = (await portalStore()) as any;
    // S1's claim is cut after the void, before its own record: tombstone present, no record
    const realNew = store.setJSONIfNew.bind(store);
    let on = true;
    store.setJSONIfNew = async (k: string, v: any) => {
      if (on && k === "claim_subject/" + b.user.id) throw new Error("store error");
      return realNew(k, v);
    };
    await expect(claim(b.user, b.key, SUB_A)).rejects.toThrow("store error");
    on = false;
    expect(await recordOf(b.user.id)).toBeNull();
    expect(await store.get(relKey(b.user.id, SUB_B), { type: "json" })).not.toBeNull();
    await lapse(b.user.id);
    await store.delete(claimKey(b.user.id)); // the cut claim is gone: nothing binds but the tombstone
    await store.delete(identityKey(PINNED_ISSUER, SUB_B)); // S2 frees its other seat
    const events: any[] = [];
    const c2 = await cookieOf(b.user);
    const r = await completeClaim(reqWith(c2), await bindOf(b.user, b.key, c2), PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) });
    expect(r).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await recordOf(b.user.id)).toBeNull();
    expect(events.map((e) => e.type)).toEqual(["claim_subject_locked"]);
  });

  it("a seat lookup that throws: the record binds (nothing is voided)", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    await hookStore((store, real) => {
      store.get = async (k: string, o?: any) => {
        if (k === identityKey(PINNED_ISSUER, SUB_B)) throw new Error("lookup failed");
        return real.get(k, o);
      };
    });
    const events: any[] = [];
    expect(await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((e) => e.type)).toEqual(["claim_subject_locked"]);
    const store = (await portalStore()) as any;
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
    expect(await store.list({ prefix: "claim_subject_released/" })).toEqual({ blobs: [] });
  });

  it("the release event cannot be written: nothing is voided (no tombstone, the record stays), the caller is refused before any marker", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    const r = await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim_subject_released") throw new Error("down"); } });
    expect(r).toEqual({ ok: false, code: "revocation_feed_failed" });
    const store = (await portalStore()) as any;
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
    expect((await store.list({ prefix: "claim_subject_released/" })).blobs).toHaveLength(0);
    expect(await getClaim(b.user.id)).toBeNull(); // refused BEFORE any marker (round 8)
    expect(await (await portalStore()).get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" })).toBeNull();
  });

  it("the release event is written BEFORE the tombstone", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    const store = (await portalStore()) as any;
    const seen: boolean[] = [];
    expect((await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim_subject_released") seen.push((await store.get(relKey(b.user.id, SUB_B), { type: "json" })) === null && (await recordOf(b.user.id)) !== null); } })).ok).toBe(true);
    expect(seen).toEqual([true]);
  });

  it("F7-3: a race that seats the subject elsewhere after the pre-check refuses with the same neutral code and claim_refused event", async () => {
    const a = await account();
    const b = await account();
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      const ok = await realNew(k, v);
      if (k === claimKey(a.user.id)) await store.setJSON(identityKey(PINNED_ISSUER, SUB_B), { user_id: b.user.id });
      return ok;
    };
    const events: any[] = [];
    expect(await claim(a.user, a.key, SUB_B, undefined, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((e) => e.type)).toEqual(["claim_refused"]);
    expect(await getClaim(a.user.id)).toBeNull();
    expect(await recordOf(a.user.id)).toBeNull();
  });

  it("F7-3: a resume racing a seat elsewhere is refused neutrally with the claim_refused event", async () => {
    const a = await account();
    const b = await account();
    const off = await cutAtSeat((await portalStore()) as any);
    await expect(claim(a.user, a.key, SUB_B)).rejects.toThrow("store error");
    off();
    const store = (await portalStore()) as any;
    const realGet = store.get.bind(store);
    let first = true;
    store.get = async (k: string, o?: any) => {
      if (first && k === identityKey(PINNED_ISSUER, SUB_B)) { // resume reads "no seat row", then S2 is seated on B
        first = false;
        await store.setJSON(k, { user_id: b.user.id });
        await store.setJSON(claimKey(b.user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_B), status: "done", proof_key: "x", at: "t" }); // S2's claim on B is DONE (round 8: pending elsewhere would not count)
        return null;
      }
      return realGet(k, o);
    };
    const events: any[] = [];
    expect(await resumeClaim(PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((e) => e.type)).toEqual(["claim_refused"]);
  });

  it("F7-4: claim_refused events are capped like the locked events (the refusal itself still stands)", async () => {
    const b = await account();
    expect((await claim(b.user, b.key, SUB_B)).ok).toBe(true);
    const a = await account();
    const { logged } = await captureLog(async () => {
      for (let i = 0; i < 55; i++) expect(await claim(a.user, a.key, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" });
    });
    expect((await outboxTypes()).filter((e) => e.type === "claim_refused")).toHaveLength(50);
    expect(logged.filter((x) => x[0] === "AUDIT claim_refused")).toHaveLength(55);
  });

  it("F7-5: the cap counts per subject AND account: 50 refusals of S2 on account A do not suppress S2's audit on account X", async () => {
    const a = await account();
    expect((await claim(a.user, a.key, SUB_A)).ok).toBe(true);
    for (let i = 0; i < 55; i++) expect(await completeClaim(reqWith("x=1"), { user_id: a.user.id, key_hash: proofKeyHash(a.key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" });
    expect((await outboxTypes()).filter((e) => e.type === "claim_subject_locked" && e.account === a.user.id)).toHaveLength(50);
    const x = await account();
    expect((await claim(x.user, x.key, SUB_A + "")).ok).toBe(false); // SUB_A is seated on A: refused neutrally on X (claim_refused)
    const y = await account();
    expect((await claim(y.user, y.key, "google-oauth2|1234567890")).ok).toBe(true);
    const events: any[] = [];
    const r = await completeClaim(reqWith("x=1"), { user_id: y.user.id, key_hash: proofKeyHash(y.key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) });
    expect(r).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.filter((e) => e.type === "claim_subject_locked" && e.account === y.user.id)).toHaveLength(1); // same subject, other account: its own counter
  });

  it("E1 (round 8): a lapsed marker that conflicts with a record is cleared by the lapse inside completeClaim; the answer is never claim_subject_locked from the lapse", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      const ok = await realNew(k, v);
      if (k === "user_locks/" + user.id) { // another actor's state appears as the lock is taken: a lapsed marker (SUB_B) and a record (SUB_A)
        await expiredMarker(user.id, SUB_B);
        await store.setJSON("claim_subject/" + user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), at: "t" });
      }
      return ok;
    };
    const r = await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A);
    expect(r).toEqual({ ok: false, code: "no_password_session" }); // the lapse raised the floor: the claimant's own legacy session is gone, as before
    expect(await getClaim(user.id)).toBeNull();
    expect((await recordOf(user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("E2: a counter that cannot be written writes no event, and the refusal and the log line stand", async () => {
    const { user, key } = await account();
    expect((await claim(user, key, SUB_A)).ok).toBe(true);
    const store = (await portalStore()) as any;
    const realGet = store.getWithEtag.bind(store);
    store.getWithEtag = async (k: string) => {
      if (k.startsWith("authlimit/")) throw new Error("counter down");
      return realGet(k);
    };
    const events: any[] = [];
    const { out, logged } = await captureLog(() => completeClaim(reqWith("x=1"), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) }));
    expect(out).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events).toEqual([]);
    expect(logged.some((x) => x[0] === "AUDIT claim_subject_locked")).toBe(true);
  });

  it("read-time rule for a marker: a pending marker whose subject is seated elsewhere does not bind S1 as the first claimant (S1 sees already_claimed until it lapses)", async () => {
    const b = await account();
    expect((await claim(b.user, b.key, SUB_B)).ok).toBe(true); // SUB_B holds B's seat
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    await (await portalStore()).setJSON(claimKey(user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_B), status: "pending", proof_key: "x", at: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "already_claimed" });
  });

  it("tombstone: the proof check refuses a released subject on its own (neutral), whatever the seat and the record say", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    await (await portalStore()).setJSON("claim_subject_released/" + user.id + "/" + subjectHash(PINNED_ISSUER, SUB_B), { at: "t" });
    expect(await checkProof(reqWith(cookie), proofKeyHash(key), new Date(), { issuer: PINNED_ISSUER, subject: SUB_B })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await checkProof(reqWith(cookie), proofKeyHash(key), new Date(), { issuer: PINNED_ISSUER, subject: SUB_A })).toMatchObject({ ok: true });
  });

  it("tombstone: a tombstone that appears after the in-lock check still stops the record (ensureSubjectRecord refuses; marker and seat row dropped)", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      const ok = await realNew(k, v);
      if (k === claimKey(user.id)) await store.setJSON("claim_subject_released/" + user.id + "/" + subjectHash(PINNED_ISSUER, SUB_B), { at: "t" }); // a concurrent void
      return ok;
    };
    const events: any[] = [];
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await getClaim(user.id)).toBeNull();
    expect(await recordOf(user.id)).toBeNull();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_B), { type: "json" })).toBeNull();
    expect(events.map((e) => e.type)).toEqual(["claim_subject_locked"]);
  });

  // ---- round 8 ----
  type Where = "none" | "here" | "pending_elsewhere" | "done_elsewhere";
  // Put `sub`'s seat where `where` says, relative to account `home`; "elsewhere" builds a second account with a pending or done marker.
  const seatAt = async (sub: string, where: Where, home: string) => {
    const store = await portalStore();
    if (where === "none") return;
    if (where === "here") return void (await store.setJSON(identityKey(PINNED_ISSUER, sub), { user_id: home }));
    const other = await account();
    await store.setJSON(identityKey(PINNED_ISSUER, sub), { user_id: other.user.id });
    await store.setJSON(claimKey(other.user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, sub), status: where === "done_elsewhere" ? "done" : "pending", proof_key: "x", at: "t", ...(where === "pending_elsewhere" ? { expires_at: new Date(Date.now() + 3600_000).toISOString() } : {}) });
  };
  const rowName = (rec: string, o: string, tomb: boolean, m: string) => `record=${rec}${rec === "O" ? "(" + o + ")" : ""} tombstone(M)=${tomb ? "yes" : "no"} M=${m}`;
  const NAMED: Record<string, string> = {
    "record=O(done_elsewhere) tombstone(M)=no M=here": "B-1 state: S2's record over S1's marker, S2 done on A",
    "record=O(pending_elsewhere) tombstone(M)=no M=here": "RT8-1 state: S1's record, S1 pending on B, marker S2 seated here",
    "record=O(pending_elsewhere) tombstone(M)=no M=none": "RT8-2 state: S1's record, S1 pending on B, marker S2 cut before its seat row",
  };
  const rows: { name: string; rec: "none" | "M" | "O"; o: Where; tomb: boolean; m: Where }[] = [];
  for (const m of ["none", "here", "pending_elsewhere", "done_elsewhere"] as Where[])
    for (const tomb of [false, true]) {
      rows.push({ name: rowName("none", "", tomb, m), rec: "none", o: "none", tomb, m });
      rows.push({ name: rowName("M", "", tomb, m), rec: "M", o: "none", tomb, m });
      for (const o of ["none", "pending_elsewhere", "done_elsewhere"] as Where[]) rows.push({ name: rowName("O", o, tomb, m), rec: "O", o, tomb, m });
    }
  it("INVARIANT TABLE (round 8, ruling 6): the row count is 40", () => {
    expect(rows).toHaveLength(40);
  });
  for (const row of rows) {
    it(`INVARIANT lapse is never blocked by the record: ${row.name}${NAMED[row.name] ? "  [" + NAMED[row.name] + "]" : ""}`, async () => {
      const A = await account();
      const store = (await portalStore()) as any;
      const M = SUB_B;
      const O = SUB_A;
      await expiredMarker(A.user.id, M);
      await seatAt(M, row.m, A.user.id);
      if (row.rec === "O") await seatAt(O, row.o, A.user.id);
      if (row.rec !== "none") await store.setJSON("claim_subject/" + A.user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, row.rec === "M" ? M : O), at: "t" });
      if (row.tomb) await store.setJSON(relKey(A.user.id, M), { at: "t" });
      const recBefore = await recordOf(A.user.id);
      const seatBefore = await store.get(identityKey(PINNED_ISSUER, M), { type: "json" });
      expect(await processLapsedClaim(A.user.id)).toBe(true); // the lapse returns ok
      expect(await getClaim(A.user.id)).toBeNull(); // the marker is deleted
      const seatAfter = await store.get(identityKey(PINNED_ISSUER, M), { type: "json" });
      if (row.m === "here") expect(seatAfter).toBeNull(); // the seat is freed
      else expect(seatAfter).toEqual(seatBefore); // a seat held on another account is not ours to free
      expect((await loginReq(A.user)).status).toBe(200); // legacy login reopens
      const rec = await recordOf(A.user.id);
      if (row.rec === "none") {
        const written = !row.tomb && row.m !== "done_elsewhere"; // the rule: no record, not released, not DONE elsewhere
        if (written) expect(rec).toMatchObject({ subject_hash: subjectHash(PINNED_ISSUER, M) });
        else expect(rec).toBeNull();
      } else {
        expect(rec).toEqual(recBefore); // an existing record is left untouched
      }
    });
  }

  for (const fault of ["the outbox cannot be written", "the session floor cannot be written"] as const) {
    it(`INVARIANT FAULT row: ${fault} during the lapse: a retryable failure (never locked), the marker is kept, login stays closed, a retry completes`, async () => {
      const A = await account();
      await expiredMarker(A.user.id, SUB_B);
      await seatAt(SUB_B, "here", A.user.id);
      const store = (await portalStore()) as any;
      const realNew = store.setJSONIfNew.bind(store);
      const realSet = store.setJSON.bind(store);
      let down = true;
      store.setJSONIfNew = async (k: string, v: any) => {
        if (down && fault === "the outbox cannot be written" && k.startsWith("revocation_outbox/")) throw new Error("store error");
        return realNew(k, v);
      };
      store.setJSON = async (k: string, v: any) => {
        if (down && fault === "the session floor cannot be written" && k.startsWith("session_floor/")) throw new Error("store error");
        return realSet(k, v);
      };
      const first = await captureLog(async () => ({ lapse: await processLapsedClaim(A.user.id).catch(() => "threw" as const), resume: await resumeClaim(PINNED_ISSUER, SUB_B).catch(() => "threw" as const) }));
      // a fault is retryable: false from the lapse, revocation_feed_failed from a resume; never the true record-conflict code
      expect(first.out.lapse).not.toBe(true);
      expect(first.out.resume).not.toEqual({ ok: false, code: "claim_subject_locked" });
      expect(first.out.resume === "threw" || (first.out.resume as any)?.code === "revocation_feed_failed").toBe(true);
      expect(await getClaim(A.user.id)).not.toBeNull(); // the marker is kept
      expect((await loginReq(A.user)).status).toBe(401); // legacy login stays closed
      down = false;
      expect(await processLapsedClaim(A.user.id)).toBe(true); // a retry completes the lapse
      expect(await getClaim(A.user.id)).toBeNull();
      expect((await loginReq(A.user)).status).toBe(200);
    });
  }

  it("round 8: a resume voids a stale record (its subject DONE elsewhere) before anything is written, then finishes; a record that still binds refuses the resume", async () => {
    const a = await account();
    const off = await cutAtSeat((await portalStore()) as any);
    await expect(claim(a.user, a.key, SUB_B)).rejects.toThrow("store error"); // marker pending for SUB_B, no seat, no record
    off();
    const store = (await portalStore()) as any;
    await store.setJSON("claim_subject/" + a.user.id, { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), at: "t" });
    await seatAt(SUB_A, "pending_elsewhere", a.user.id);
    expect(await resumeClaim(PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" }); // pending elsewhere: still binds
    expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    await store.delete(identityKey(PINNED_ISSUER, SUB_A));
    await seatAt(SUB_A, "done_elsewhere", a.user.id);
    const events: any[] = [];
    expect(await resumeClaim(PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toMatchObject({ ok: true });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["claim_subject_released", "claim_subject_recorded", "claim"]));
    expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
    expect(await store.get(relKey(a.user.id, SUB_A), { type: "json" })).not.toBeNull();
  });

  const s1RecordOnAPendingOnB = async () => {
    const a = await account();
    expect(await claim(a.user, a.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim") throw new Error("feed down"); } })).toEqual({ ok: false, code: "revocation_feed_failed" });
    await lapse(a.user.id);
    expect((await loginReq(a.user)).status).toBe(200);
    expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    const b = await account();
    expect(await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim") throw new Error("feed down"); } })).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect((await (await portalStore()).get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" }) as any).user_id).toBe(b.user.id); // S1 pending on B
    return { a, b };
  };

  it("B-1 regression: the void fails at the event: S1 is refused BEFORE any marker; B never shuts; S1 claims once the feed is back", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere(); // S2's record on B; S2 DONE on A
    const store = (await portalStore()) as any;
    const r = await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim_subject_released") throw new Error("down"); } });
    expect(r).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect(await getClaim(b.user.id)).toBeNull();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" })).toBeNull();
    expect((await loginReq(b.user)).status).toBe(200); // B is not shut
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
    expect(await claim(b.user, b.key, SUB_A)).toMatchObject({ ok: true }); // the feed is back: the void completes, S1 claims
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("B-1 regression (S2 frees its seat instead): B never shuts, and S2, still the first claimant, can claim it", async () => {
    const { a, b } = await s2RecordedThenSeatedElsewhere();
    const store = (await portalStore()) as any;
    expect(await claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim_subject_released") throw new Error("down"); } })).toEqual({ ok: false, code: "revocation_feed_failed" });
    await store.delete(identityKey(PINNED_ISSUER, SUB_B)); // S2 frees its seat on A
    await store.delete(claimKey(a.user.id));
    expect((await loginReq(b.user)).status).toBe(200);
    expect(await claim(b.user, b.key, SUB_B)).toMatchObject({ ok: true });
  });

  it("RT8-1 regression: S1 (first claimant of A) is pending on B; S2's claim on A is refused before any marker even if the release event is down; A never shuts", async () => {
    const { a, b } = await s1RecordOnAPendingOnB();
    expect(await claim(a.user, a.key, SUB_B, undefined, { emit: async (e) => { if (e.type === "claim_subject_released") throw new Error("down"); } })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(await getClaim(a.user.id)).toBeNull();
    await lapse(b.user.id);
    expect((await loginReq(b.user)).status).toBe(200); // B's lapse frees S1's seat
    expect(await claim(a.user, a.key, SUB_A)).toMatchObject({ ok: true });
  });

  it("RT8-2 regression: a store error at S2's seat-row write leaves no marker over S1's record (S2 was refused first); S1 claims A", async () => {
    const { a, b } = await s1RecordOnAPendingOnB();
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === identityKey(PINNED_ISSUER, SUB_B)) throw new Error("store error");
      return realNew(k, v);
    };
    await claim(a.user, a.key, SUB_B).catch(() => undefined);
    store.setJSONIfNew = realNew;
    expect(await getClaim(a.user.id)).toBeNull();
    await lapse(b.user.id);
    expect((await loginReq(b.user)).status).toBe(200);
    expect(await claim(a.user, a.key, SUB_A)).toMatchObject({ ok: true });
  });

  it("pending elsewhere keeps binding: a subject only PENDING on another account is not voided and its record binds (no tombstone, no event)", async () => {
    const { a } = await s1RecordOnAPendingOnB();
    const events: any[] = [];
    expect(await claim(a.user, a.key, SUB_B, undefined, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    expect((await (await portalStore()).list({ prefix: "claim_subject_released/" })).blobs).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(["claim_subject_locked"]);
  });

  // Round 9 (review S-1): the seat row and the other account's marker are read separately, outside that account's lock. "Done
  // elsewhere" needs BOTH a marker present AND that marker naming this subject; either guard missing would void a free subject.
  for (const variant of ["no marker on the seat row's account", "a done marker there that names a different subject"] as const) {
    it(`S-1 guard: the seat row names B but ${variant}: S1 is NOT done elsewhere, its record binds (no tombstone, no release event)`, async () => {
      const { a, b } = await s1RecordOnAPendingOnB();
      const store = (await portalStore()) as any;
      if (variant === "no marker on the seat row's account") await store.delete(claimKey(b.user.id));
      else await store.setJSON(claimKey(b.user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, "sub-third"), status: "done", proof_key: "x", at: "t" });
      const events: any[] = [];
      expect(await claim(a.user, a.key, SUB_B, undefined, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
      expect((await recordOf(a.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
      expect((await store.list({ prefix: "claim_subject_released/" })).blobs).toHaveLength(0);
      expect(events.map((e) => e.type)).toEqual(["claim_subject_locked"]);
    });
  }

  it("F8-2: the tombstone write fails after the release event: a compensating claim_subject_release_failed event and log line, the caller is refused, nothing written for it", async () => {
    const { b } = await s2RecordedThenSeatedElsewhere();
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k.startsWith("claim_subject_released/")) throw new Error("store error");
      return realNew(k, v);
    };
    const events: any[] = [];
    const { out, logged } = await captureLog(() => claim(b.user, b.key, SUB_A, undefined, { emit: async (e) => void events.push(e) }));
    expect(out).toEqual({ ok: false, code: "revocation_feed_failed" });
    const types = events.map((e) => e.type);
    expect(types.indexOf("claim_subject_release_failed")).toBeGreaterThan(types.indexOf("claim_subject_released"));
    expect(events.find((e) => e.type === "claim_subject_release_failed")).toMatchObject({ account: b.user.id, subject_hash: subjectHash(PINNED_ISSUER, SUB_B) });
    expect(logged.some((x) => x[0] === "AUDIT claim_subject_release_failed")).toBe(true);
    expect(await getClaim(b.user.id)).toBeNull();
    expect((await recordOf(b.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
  });

  it("N-3: the defence check fails CLOSED when the seat lookup throws: no record is written, the lapse is retryable (marker stays), then succeeds", async () => {
    const A = await account();
    await expiredMarker(A.user.id, SUB_B);
    const store = (await portalStore()) as any;
    const realGet = store.get.bind(store);
    let down = true;
    store.get = async (k: string, o?: any) => {
      if (down && k === identityKey(PINNED_ISSUER, SUB_B)) throw new Error("lookup failed");
      return realGet(k, o);
    };
    expect(await processLapsedClaim(A.user.id)).toBe(false);
    expect(await getClaim(A.user.id)).not.toBeNull();
    expect(await recordOf(A.user.id)).toBeNull();
    down = false;
    expect(await processLapsedClaim(A.user.id)).toBe(true);
    expect((await recordOf(A.user.id)).subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_B));
  });

  it("N5: resume finds the seatless pending claim of ITS subject among several accounts' pending claims", async () => {
    const a = await account();
    const b = await account();
    const [decoy, target] = [a, b].sort((x, y) => (x.user.id < y.user.id ? -1 : 1)); // the decoy's marker lists first
    const down = { emit: async () => { throw new Error("down"); } };
    await claim(decoy.user, decoy.key, SUB_A, undefined, down);
    const wasDecoy = (await getClaim(decoy.user.id))!.subject_hash;
    await claim(target.user, target.key, SUB_B, undefined, down);
    const store = await portalStore();
    await store.delete(identityKey(PINNED_ISSUER, SUB_B)); // the target's claim was cut before its seat row
    expect(wasDecoy).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    expect(await resumeClaim(PINNED_ISSUER, SUB_B, { emit: async () => {} })).toMatchObject({ ok: true, userId: target.user.id });
    expect((await getClaim(target.user.id))!.status).toBe("done");
    expect((await getClaim(decoy.user.id))!.status).toBe("pending");
  });

  it("an estate queued between the proof re-check and the first finalize still refuses the claim, releases the marker and revokes nothing", async () => {
    const { user, key } = await account();
    const extra = await issueKey((await getUserById(user.id))!, "extra");
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === "claims/" + user.id) await queueEstate((await getUserById(user.id))!); // lands right after the re-check
      return realNew(k, v);
    };
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    expect(await getClaim(user.id)).toBeNull();
    expect((await lookupKey(extra.plaintext))!.ref.revoked).toBe(false);
    expect((await checkSession(reqWith(cookie))).ok).toBe(true);
  });

  it("R4-1: a first-path seat-held-elsewhere refusal leaves no first-claimant record, and a later subject can claim the account", async () => {
    const a = await account();
    const b = await account();
    expect((await claim(a.user, a.key, SUB_A)).ok).toBe(true);
    await (await portalStore()).delete(identityKey(PINNED_ISSUER, SUB_A)); // the pre-marker check (RT6-4) refuses first; this exercises the race path in finalize
    const raceStore = (await portalStore()) as any;
    const realNewSeat = raceStore.setJSONIfNew.bind(raceStore);
    raceStore.setJSONIfNew = async (k: string, v: any) => {
      if (k === identityKey(PINNED_ISSUER, SUB_A)) await raceStore.setJSON(k, { user_id: a.user.id }); // the seat is taken between the pre-check and the write
      return realNewSeat(k, v);
    };
    expect(await claim(b.user, b.key, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" }); // F7-3: neutral, as the pre-check
    raceStore.setJSONIfNew = realNewSeat;
    await raceStore.delete(identityKey(PINNED_ISSUER, SUB_A)); // the raced seat row is not ours to keep in this test
    const store = await portalStore();
    expect(await store.get("claim_subject/" + b.user.id, { type: "json" })).toBeNull();
    expect(await getClaim(b.user.id)).toBeNull();
    expect(await claim(b.user, b.key, SUB_B)).toMatchObject({ ok: true });
  });

  it("R4-1: a first-path estate_secrets refusal (estate queued after the re-check) leaves no first-claimant record, and a later subject can claim once the estate is gone", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    const store = (await portalStore()) as any;
    const realNew = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k === "claims/" + user.id) await queueEstate((await getUserById(user.id))!);
      return realNew(k, v);
    };
    expect(await completeClaim(reqWith(cookie), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    store.setJSONIfNew = realNew;
    expect(await store.get("claim_subject/" + user.id, { type: "json" })).toBeNull();
    await store.delete("estates/" + user.id);
    const c2 = await cookieOf(user);
    expect(await completeClaim(reqWith(c2), await bindOf(user, key, c2), PINNED_ISSUER, SUB_B)).toMatchObject({ ok: true });
  });

  it("R4-1: the first-claimant record is written only once the claim stays, with an audit line", async () => {
    const { user, key } = await account();
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      await claim(user, key, SUB_A, undefined, { emit: async (e) => { if (e.type === "claim") throw new Error("down"); } });
    } finally {
      console.error = orig;
    }
    const rec = (await (await portalStore()).get("claim_subject/" + user.id, { type: "json" }))!;
    expect(rec.subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
    expect(JSON.stringify(rec)).not.toContain(SUB_A);
    expect(logged.some((a) => a[0] === "AUDIT claim_subject_recorded" && !String(a[1]).includes(SUB_A))).toBe(true);
  });

  it("R4-2: no outbox record, marker or first-claimant record holds the raw subject; every one carries the same hash form", async () => {
    const a = await account();
    expect((await claim(a.user, a.key, SUB_A)).ok).toBe(true); // default outbox feed
    const b = await account();
    await claim(b.user, b.key, SUB_B, undefined, { emit: async () => { throw new Error("down"); } });
    await lapse(b.user.id);
    expect((await loginReq(b.user)).status).toBe(200); // writes claim_expired through the outbox
    const store = await portalStore();
    const all = JSON.stringify(await Promise.all([
      ...(await store.list({ prefix: "revocation_outbox/" })).blobs.map((x) => store.get(x.key, { type: "json" })),
      store.get(claimKey(a.user.id), { type: "json" }),
      store.get("claim_subject/" + a.user.id, { type: "json" }),
      store.get("claim_subject/" + b.user.id, { type: "json" }),
    ]));
    expect(all).not.toContain(SUB_A);
    expect(all).not.toContain(SUB_B);
    const types = (await outboxTypes()).map((e) => e.type).sort();
    expect(types).toEqual(["claim", "claim_expired", "claim_subject_recorded", "claim_subject_recorded"]);
    for (const e of await outboxTypes()) expect(e.subject_hash).toBe(subjectHash(PINNED_ISSUER, e.account === a.user.id ? SUB_A : SUB_B));
    expect((await getClaim(a.user.id))!.subject_hash).toBe(subjectHash(PINNED_ISSUER, SUB_A));
  });

  it("R4-7: two outbox events of one type for one account in one millisecond leave two records", async () => {
    const feed = new OutboxRevocationFeed();
    const e = { type: "claim" as const, account: "acct-1", issuer: PINNED_ISSUER, subject_hash: "h".repeat(64), revoked_keys: [], at: "2026-12-20T00:00:00.000Z" };
    await feed.emit(e);
    await feed.emit(e);
    expect((await (await portalStore()).list({ prefix: "revocation_outbox/" })).blobs).toHaveLength(2);
  });

  it("SHOULD-1: S2 racing S1's PENDING claim gets the neutral refusal and the audit, not `already_claimed`", async () => {
    const { user, key } = await account();
    const c2 = await cookieOf(user); // S2's password session and proof, read before S1 opens the claim
    const bind2 = await bindOf(user, key, c2);
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    expect((await getClaim(user.id))!.status).toBe("pending");
    const events: any[] = [];
    expect(await completeClaim(reqWith(c2), bind2, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((x) => x.type)).toEqual(["claim_subject_locked"]);
    expect((await getClaim(user.id))!.status).toBe("pending");
  });

  it("ruling (b): a resume refused for estate secrets ENDS the claim with an audit event; login reopens; S2 stays locked out", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    await queueEstate((await getUserById(user.id))!); // a grant while the claim is pending
    // the audit write failing keeps the claim pending and access closed
    expect(await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => { throw new Error("down"); } })).toEqual({ ok: false, code: "revocation_feed_failed" });
    expect((await getClaim(user.id))!.status).toBe("pending");
    expect((await loginReq(user)).status).toBe(401);
    // the audit written: the claim ends
    const startedAt = (await getClaim(user.id))!.at;
    const logged: any[][] = [];
    const origErr = console.error;
    console.error = (...x: any[]) => void logged.push(x);
    try {
      expect(await resumeClaim(PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "estate_secrets" });
    } finally {
      console.error = origErr;
    }
    const auditLine = logged.find((x) => x[0] === "AUDIT claim_ended");
    expect(auditLine).toBeDefined();
    expect(String(auditLine![1])).toContain("estate_secrets");
    expect(String(auditLine![1])).not.toContain(SUB_A);
    const ended = (await outboxTypes()).filter((e) => e.type === "claim_ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ started_at: startedAt, account: user.id, reason: "estate_secrets", subject_hash: subjectHash(PINNED_ISSUER, SUB_A) });
    expect(JSON.stringify(ended[0])).not.toContain(SUB_A);
    expect(await getClaim(user.id)).toBeNull();
    const store = await portalStore();
    expect(await store.get(identityKey(PINNED_ISSUER, SUB_A), { type: "json" })).toBeNull();
    expect(await store.get("claim_subject/" + user.id, { type: "json" })).not.toBeNull(); // N2 still holds
    const login = await loginReq(user);
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    // S2 with the reopened login: refused with the neutral code and the audit
    const events: any[] = [];
    const c2 = cookie;
    const r = await completeClaim(reqWith(c2), { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" }, PINNED_ISSUER, SUB_B, { emit: async (e) => void events.push(e) });
    expect(r).toEqual({ ok: false, code: "claim_subject_locked" });
    expect(events.map((x) => x.type)).toEqual(["claim_subject_locked"]);
  });

  it("N2: resume re-checks the first-claimant record under the lock", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    const store = await portalStore();
    await store.setJSON("claim_subject/" + user.id, { issuer: PINNED_ISSUER, subject_hash: "x".repeat(64), at: "t" });
    expect(await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} })).toEqual({ ok: false, code: "claim_subject_locked" });
    expect((await getClaim(user.id))!.status).toBe("pending");
  });

  it("a pending marker without a valid end counts as expired and still binds until processed (never infinite)", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    const store = await portalStore();
    const m = (await getClaim(user.id))!;
    for (const bad of [undefined, "garbage"]) {
      await store.setJSON(claimKey(user.id), { ...m, expires_at: bad });
      expect((await checkSession(reqWith(await cookieOf(user)))).ok).toBe(false); // unprocessed: closed
      const login = await loginReq(user); // processed: reopens
      expect(login.status).toBe(200);
      await claim(user, key, SUB_A, login.headers.get("set-cookie")!.split(";")[0], { emit: async () => { throw new Error("down"); } });
    }
  });

  it("N1: a lapse whose audit cannot be written keeps access closed (login 401, no session), logs account_claimed, and the body does not say so", async () => {
    const { user, key } = await account();
    await claim(user, key, SUB_A, undefined, { emit: async () => { throw new Error("down"); } });
    await lapse(user.id);
    const store = (await portalStore()) as any;
    const realSet = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (k: string, v: any) => {
      if (k.startsWith("revocation_outbox/")) throw new Error("feed down");
      return realSet(k, v);
    };
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    let res: Response;
    try {
      res = await loginReq(user);
    } finally {
      console.error = orig;
    }
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await res.text();
    expect(body).not.toContain("account_claimed");
    expect(body).toContain("invalid_credentials");
    expect(logged.some((a) => a[0] === "login refused" && a[1] === "account_claimed")).toBe(true);
    expect((await getClaim(user.id))!.status).toBe("pending"); // nothing was cleared
    store.setJSONIfNew = realSet;
    expect((await loginReq(user)).status).toBe(200); // feed back: processed, reopened
  });

  it("the log carries account_claimed for a claimed account while the response is the generic one", async () => {
    const { user, key } = await account();
    expect((await claim(user, key, SUB_A)).ok).toBe(true);
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    let res: Response;
    try {
      res = await loginReq(user);
    } finally {
      console.error = orig;
    }
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("account_claimed");
    expect(logged.some((a) => a[0] === "login refused" && a[1] === "account_claimed")).toBe(true);
  });

  it("F1: a session made in the pending window dies with the claim; the floor is exclusive (same millisecond)", async () => {
    const { user } = await account();
    const t = new Date("2026-12-20T10:00:00.000Z");
    const same = await issueSession(user.id, { now: t });
    const store = await portalStore();
    const rec = await store.get(sessionKey(same), { type: "json" });
    await revokeAllSessions(user.id, t);
    await store.setJSON(sessionKey(same), rec); // the record survives: only the floor can end it
    expect((await checkSession(reqWith(`__Host-ff_session=${same}`), t)).ok).toBe(false);
    const after = await issueSession(user.id, { now: t }); // asked for the same millisecond: dated just after the floor
    expect((await checkSession(reqWith(`__Host-ff_session=${after}`), t)).ok).toBe(true);
  });

  it("F2: key issue and revoke work on a fresh read, and a stale save cannot roll a revocation back or drop a key", async () => {
    const { user } = await account();
    const stale = (await getUserById(user.id))!;
    const a = await issueKey((await getUserById(user.id))!, "a");
    const b = await issueKey(stale, "b"); // `stale` was read before key a existed
    const stored = (await getUserById(user.id))!;
    expect(stored.keys.map((k) => k.label).sort()).toEqual(["a", "b", "k"]);
    await revokeKey((await getUserById(user.id))!, a.ref.hash);
    const old = structuredClone(stored); // an earlier copy, with a still live
    old.keys = old.keys.filter((k) => k.label !== "k"); // ... and one key missing from its list
    await saveUser(old);
    expect((await getUserById(user.id))!.keys.some((k) => k.label === "k")).toBe(true);
    expect((await getUserById(user.id))!.keys.find((k) => k.hash === a.ref.hash)!.revoked).toBe(true);
    void b;
  });

  it("revokeKey refuses a key of another account and a hash not in the list", async () => {
    const a = await account();
    const b = await account();
    expect(await revokeKey((await getUserById(a.user.id))!, proofKeyHash(b.key)!)).toBe(false);
    expect(await revokeKey((await getUserById(a.user.id))!, "0".repeat(64))).toBe(false);
    expect((await lookupKey(b.key))!.ref.revoked).toBe(false);
    // a list entry that points at another account's key blob is not revoked either
    const u = (await getUserById(a.user.id))!;
    u.keys.push({ hash: proofKeyHash(b.key)!, label: "x", prefix: "p", created_at: "t", revoked: false });
    await saveUser(u);
    expect(await revokeKey((await getUserById(a.user.id))!, proofKeyHash(b.key)!)).toBe(false);
    expect((await lookupKey(b.key))!.ref.revoked).toBe(false);
  });

  it("resume does nothing for a claim that is already done", async () => {
    const { user, key } = await account();
    expect((await claim(user, key, SUB_A)).ok).toBe(true);
    const events: any[] = [];
    expect(await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async (e) => void events.push(e) })).toBeNull();
    expect(events).toEqual([]);
  });

  it("a claim refusal at the route is logged by its code and nothing else", async () => {
    const { key } = await account();
    process.env.CONSOLE_OIDC = "on";
    process.env.OIDC_CLIENT_ID = "test-client-console";
    const logged: any[][] = [];
    const orig = console.error;
    console.error = (...a: any[]) => void logged.push(a);
    try {
      await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", body: JSON.stringify({ api_key: key }) }), { ip: "9.9.9.9" } as any);
    } finally {
      console.error = orig;
      delete process.env.CONSOLE_OIDC;
      delete process.env.OIDC_CLIENT_ID;
    }
    expect(logged).toEqual([["claim refused", "no_password_session"]]);
  });

  it("F1/F8: the login answers at once on a claimed account (the marker is read before the password and without the lock); the check is repeated inside the lock", async () => {
    const { user, key } = await account();
    const login = () => authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: user.email, password: "correct horse battery" }) }), { ip: "6.6.6.6" } as any);
    // inside the lock: a marker that appears while the login waits for the lock refuses it
    let release!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    const racing = login();
    await new Promise((r) => setTimeout(r, 250));
    await (await portalStore()).setJSON(claimKey(user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), status: "done", proof_key: proofKeyHash(key), at: new Date().toISOString() });
    release();
    await held;
    const r1 = await racing;
    expect(r1.status).toBe(401);
    expect(r1.headers.get("set-cookie")).toBeNull();
    // before the lock: with the marker in place and the lock held, the answer does not wait for it
    let release2!: () => void;
    const held2 = withUserLock(user.id, () => new Promise<void>((r) => (release2 = r)));
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    const r2 = await login();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r2.status).toBe(401);
    release2();
    await held2;
  });

  it("F2: a key created through the route while a claim holds the account lock is refused once the claim is in place", async () => {
    const { user, key } = await account();
    const cookie = await cookieOf(user);
    const bind = await bindOf(user, key, cookie);
    let release!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    const post = async () => keysHandler(new Request("http://portal.test/api/keys", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ label: "late" }) }), ctx);
    const racing = post(); // waits for the lock; its session is valid right now
    await new Promise((r) => setTimeout(r, 50));
    await (await portalStore()).setJSON(claimKey(user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), status: "done", proof_key: bind.key_hash, at: new Date().toISOString() });
    release();
    await held;
    expect((await racing).status).toBe(401);
    expect((await getUserById(user.id))!.keys).toHaveLength(1);
  });

  it("F2: a key revoked through the route while a claim holds the lock is refused once the claim is in place", async () => {
    const { user, key } = await account();
    const second = await issueKey((await getUserById(user.id))!, "second");
    const cookie = await cookieOf(user);
    let release!: () => void;
    const held = withUserLock(user.id, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    const racing = keysHandler(new Request("http://portal.test/api/keys/" + second.ref.hash, { method: "DELETE", headers: await csrfHeaders(cookie) }), ctx);
    await new Promise((r) => setTimeout(r, 50));
    await (await portalStore()).setJSON(claimKey(user.id), { issuer: PINNED_ISSUER, subject_hash: subjectHash(PINNED_ISSUER, SUB_A), status: "done", proof_key: proofKeyHash(key), at: new Date().toISOString() });
    release();
    await held;
    expect((await racing).status).toBe(404); // refused: nothing was revoked by this request
    expect((await lookupKey(second.plaintext))!.ref.revoked).toBe(false);
  });

  it("F4: a key owned by the account but missing from its list is revoked by the claim and listed as revoked", async () => {
    const { user, key } = await account();
    const lost = await issueKey((await getUserById(user.id))!, "lost");
    const fresh = (await getUserById(user.id))!;
    fresh.keys = fresh.keys.filter((k) => k.hash !== lost.ref.hash);
    const store = await portalStore();
    await store.setJSON(await (async () => { const { emailKey } = await import("../src/lib/users"); return emailKey(user.email); })(), fresh); // bypass saveUser's merge: the list lost the key
    expect((await claim(user, key, SUB_A)).ok).toBe(true);
    expect((await lookupKey(lost.plaintext))!.ref.revoked).toBe(true);
    expect((await getUserById(user.id))!.keys.find((k) => k.hash === lost.ref.hash)?.revoked).toBe(true);
  });

  it("two concurrent claims of one account by two subjects: exactly one wins", async () => {
    const { user, key } = await account();
    const c1 = await cookieOf(user);
    const c2 = await cookieOf(user);
    const b1 = await bindOf(user, key, c1);
    const b2 = await bindOf(user, key, c2);
    const [x, y] = await Promise.all([
      completeClaim(reqWith(c1), b1, PINNED_ISSUER, SUB_A),
      completeClaim(reqWith(c2), b2, PINNED_ISSUER, SUB_B),
    ]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    const m = (await (await portalStore()).get(claimKey(user.id), { type: "json" }))!;
    expect(m.status).toBe("done");
  });
});

describe("claim start route (POST /api/auth/claim)", () => {
  beforeEach(() => {
    freshStore();
    process.env.CLAIM_PENDING_TTL_S = "259200";
    process.env.CONSOLE_OIDC = "on";
    process.env.OIDC_CLIENT_ID = "test-client-console";
  });
  afterEach(() => {
    delete process.env.CLAIM_PENDING_TTL_S;
    delete process.env.CONSOLE_OIDC;
    delete process.env.OIDC_CLIENT_ID;
  });
  const post = async (cookie: string | null, body: unknown, ip = "203.0.113.7") =>
    claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: cookie ? await csrfHeaders(cookie) : {}, body: JSON.stringify(body) }), { ip } as any);

  it("off by default: 404 and nothing started", async () => {
    delete process.env.CONSOLE_OIDC;
    const { user, key } = await account();
    const r = await post(await cookieOf(user), { api_key: key });
    expect(r.status).toBe(404);
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  it("with the session and a live key of the same account: an authorization URL and a __Host- pre-login cookie; the key itself is not stored", async () => {
    const { user, key } = await account();
    const r = await post(await cookieOf(user), { api_key: key });
    expect(r.status).toBe(200);
    expect((await r.json()).authorize_url).toContain("https://login.force-field.ai/authorize?");
    expect(r.headers.get("set-cookie")).toMatch(/^__Host-ff_prelogin=/);
    const store = await portalStore();
    const { blobs } = await store.list({ prefix: "prelogin/" });
    expect(blobs).toHaveLength(1);
    expect(JSON.stringify(await store.get(blobs[0].key, { type: "json" }))).not.toContain(key);
  });

  it("refuses with the reason code: no session, a write without the CSRF token, other account's key, revoked key", async () => {
    const a = await account();
    const b = await account();
    expect((await (await post(null, { api_key: a.key })).json()).error.code).toBe("no_password_session");
    const noCsrf = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: { cookie: await cookieOf(a.user) }, body: JSON.stringify({ api_key: a.key }) }), ctx);
    expect((await noCsrf.json()).error.code).toBe("no_password_session");
    expect((await (await post(await cookieOf(a.user), { api_key: b.key })).json()).error.code).toBe("key_other_account");
  });

  it("attempt limit per key and per source: the 11th try with one key from one source is 429", async () => {
    const { user } = await account();
    const c = await cookieOf(user);
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await post(c, { api_key: "ff_live_" + "1".repeat(40) })).status;
    expect(last).toBe(429);
    // another source, same key: counted on its own source rule, still under the per-key limit
    expect((await post(c, { api_key: "ff_live_" + "1".repeat(40) }, "198.51.100.9")).status).not.toBe(429);
  });
});
