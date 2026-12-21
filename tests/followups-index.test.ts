// C-W2-21a follow-ups H1 and the claims index: per-owner key index and per-subject claim index, with a safe legacy fallback.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshStore } from "./helpers";
import { createUser, getUserById, type User } from "../src/lib/users";
import { issueKey, ownedKeyRecords, keyIndexKey, keyIndexCompleteKey, keyHash } from "../src/lib/keys";
import { issueSession, sessionCookie } from "../src/lib/session";
import { completeClaim, resumeClaim, checkProof, proofKeyHash, getClaim, claimKey, identityKey, type RevocationFeed } from "../src/lib/claim";
import { claimIndexKey, subjectHash } from "../src/lib/claimstate";
import { processLapsedClaim } from "../src/lib/claim";
import { portalStore } from "../src/lib/store";
import { PINNED_ISSUER } from "../src/lib/oidc";

const SUB_A = "auth0|0123456789abcdef01234567";
let n = 0;
const HASH_A = () => subjectHash(PINNED_ISSUER, SUB_A);

async function account(): Promise<{ user: User; key: string }> {
  const user = await createUser(`idx${++n}@example.test`, "correct horse battery");
  const { plaintext } = await issueKey(user, "k");
  return { user, key: plaintext };
}
const reqWith = (cookie: string) => new Request("http://portal.test/auth/callback", { headers: { cookie } });
async function claim(user: User, key: string, feed?: RevocationFeed) {
  const c = sessionCookie(await issueSession(user.id)).split(";")[0];
  const p = await checkProof(reqWith(c), proofKeyHash(key));
  if (!p.ok) throw new Error("setup: " + p.code);
  return completeClaim(reqWith(c), { user_id: p.userId, key_hash: p.keyHash, session_hash: p.sessionHash }, PINNED_ISSUER, SUB_A, feed);
}
/** Record every list prefix asked of the store. */
async function spyLists(): Promise<string[]> {
  const store = (await portalStore()) as any;
  const real = store.list.bind(store);
  const seen: string[] = [];
  store.list = async (o?: { prefix?: string }) => (seen.push(o?.prefix ?? ""), real(o));
  return seen;
}
const down: RevocationFeed = { emit: async () => { throw new Error("down"); } };
const rec = (userId: string, label: string) => ({ user_id: userId, label, prefix: "ff_live_xxxx", created_at: "2026-01-01T00:00:00.000Z", revoked: false });

describe("per-owner key index (H1)", () => {
  beforeEach(() => { freshStore(); process.env.CLAIM_PENDING_TTL_S = "259200"; });
  afterEach(() => { delete process.env.CLAIM_PENDING_TTL_S; });

  it("issueKey writes the index row, and a claim finds the owner's keys through the index with no scan of keys/", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    expect(await store.get(keyIndexKey(user.id, keyHash(key)))).not.toBeNull();
    await ownedKeyRecords(user.id); // first call backfills (marks the index complete)
    const second = await issueKey((await getUserById(user.id))!, "second"); // issued AFTER completeness: only its own row can make it visible
    expect(await store.get(keyIndexKey(user.id, second.ref.hash))).not.toBeNull();
    const lists = await spyLists();
    const r = await claim(user, key);
    expect(r).toMatchObject({ ok: true, revoked_keys: 1 });
    expect(lists).not.toContain("keys/");
    expect(((await store.get("keys/" + second.ref.hash, { type: "json" })) as any).revoked).toBe(true);
  });

  it("legacy data: keys with no index rows and no completeness marker are still all found (scan fallback), then backfilled", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    // two legacy keys written the old way: record only, no row; the user's own account has no marker yet
    await store.setJSON("keys/" + "a".repeat(64), rec(user.id, "legacy1"));
    await store.setJSON("keys/" + "b".repeat(64), rec(user.id, "legacy2"));
    await store.setJSON("keys/" + "c".repeat(64), rec("someone-else", "other"));
    await store.delete(keyIndexKey(user.id, keyHash(key)));
    expect(await store.get(keyIndexCompleteKey(user.id))).toBeNull();
    const lists = await spyLists();
    const r = await claim(user, key);
    expect(r).toMatchObject({ ok: true, revoked_keys: 2 });
    expect(lists).toContain("keys/"); // the fallback scan ran
    for (const h of ["a", "b"]) expect(((await store.get("keys/" + h.repeat(64), { type: "json" })) as any).revoked).toBe(true);
    expect(((await store.get("keys/" + "c".repeat(64), { type: "json" })) as any).revoked).toBe(false); // another account's key untouched
    for (const h of ["a".repeat(64), "b".repeat(64), keyHash(key)]) expect(await store.get(keyIndexKey(user.id, h))).not.toBeNull(); // backfilled
    expect(await store.get(keyIndexKey(user.id, "c".repeat(64)))).toBeNull();
    expect(await store.get(keyIndexCompleteKey(user.id))).not.toBeNull();
  });

  it("consistency: revoking keeps the row; a row whose record is gone, or is another account's, is pruned and never revoked", async () => {
    const { user, key } = await account();
    const store = await portalStore();
    await ownedKeyRecords(user.id);
    const second = await issueKey((await getUserById(user.id))!, "second");
    const { revokeKey } = await import("../src/lib/keys");
    expect(await revokeKey((await getUserById(user.id))!, second.ref.hash)).toBe(true);
    expect(await store.get(keyIndexKey(user.id, second.ref.hash))).not.toBeNull(); // a revoked key keeps its row (the record stays)
    // a record deleted behind the index, and a row pointing at another account's record
    const gone = await issueKey((await getUserById(user.id))!, "gone");
    await store.delete("keys/" + gone.ref.hash);
    await store.setJSON("keys/" + "d".repeat(64), rec("someone-else", "other"));
    await store.setJSON(keyIndexKey(user.id, "d".repeat(64)), { at: "t" });
    const owned = await ownedKeyRecords(user.id);
    expect(owned.map((o) => o.hash).sort()).toEqual([keyHash(key), second.ref.hash].sort());
    expect(await store.get(keyIndexKey(user.id, gone.ref.hash))).toBeNull(); // pruned
    expect(await store.get(keyIndexKey(user.id, "d".repeat(64)))).toBeNull(); // pruned
    expect(((await store.get("keys/" + "d".repeat(64), { type: "json" })) as any).revoked).toBe(false);
  });
});

describe("claim revokes the union of the index and user.keys (RT74-1)", () => {
  beforeEach(() => { freshStore(); process.env.CLAIM_PENDING_TTL_S = "259200"; });
  afterEach(() => { delete process.env.CLAIM_PENDING_TTL_S; });

  /** What the pre-index issueKey did: the record and the user.keys entry, no index row. */
  async function oldIssue(user: User, hash: string, owner: string) {
    const store = await portalStore();
    await store.setJSON("keys/" + hash, rec(owner, "old"));
    if (owner === user.id) {
      const fresh = (await getUserById(user.id))!;
      fresh.keys.push({ hash, label: "old", prefix: "ff_live_xxxx", created_at: "2026-01-01T00:00:00.000Z", revoked: false });
      await (await import("../src/lib/users")).saveUser(fresh);
    }
  }

  it("a key with no index row, written after the completeness marker, is revoked by the claim and its row is repaired", async () => {
    const { user, key } = await account();
    await ownedKeyRecords(user.id); // the marker is now set: the index alone is trusted
    const store = await portalStore();
    expect(await store.get(keyIndexCompleteKey(user.id))).not.toBeNull();
    const h = "d".repeat(64);
    await oldIssue(user, h, user.id);
    expect(await store.get(keyIndexKey(user.id, h))).toBeNull();
    const r = await claim(user, key);
    expect(r).toMatchObject({ ok: true, revoked_keys: 1 });
    expect(((await store.get("keys/" + h, { type: "json" })) as any).revoked).toBe(true);
    expect((await getUserById(user.id))!.keys.find((k) => k.hash === h)!.revoked).toBe(true);
    expect(await store.get(keyIndexKey(user.id, h))).not.toBeNull(); // repaired
  });

  it("a user.keys entry whose record belongs to another account (or is missing) is never revoked", async () => {
    const { user, key } = await account();
    await ownedKeyRecords(user.id);
    const store = await portalStore();
    const other = "e".repeat(64);
    await store.setJSON("keys/" + other, rec("someone-else", "theirs"));
    const fresh = (await getUserById(user.id))!;
    fresh.keys.push({ hash: other, label: "x", prefix: "ff_live_xxxx", created_at: "t", revoked: false });
    fresh.keys.push({ hash: "f".repeat(64), label: "gone", prefix: "ff_live_xxxx", created_at: "t", revoked: false });
    await (await import("../src/lib/users")).saveUser(fresh);
    const r = await claim(user, key);
    expect(r).toMatchObject({ ok: true, revoked_keys: 0 });
    expect(((await store.get("keys/" + other, { type: "json" })) as any).revoked).toBe(false);
    expect(await store.get(keyIndexKey(user.id, other))).toBeNull();
    expect(await store.get("keys/" + "f".repeat(64))).toBeNull();
  });
});

describe("claims index (pendingClaimOf)", () => {
  beforeEach(() => { freshStore(); process.env.CLAIM_PENDING_TTL_S = "259200"; });
  afterEach(() => { delete process.env.CLAIM_PENDING_TTL_S; });

  async function cutClaim() {
    const { user, key } = await account();
    expect(await claim(user, key, down)).toEqual({ ok: false, code: "revocation_feed_failed" });
    await (await portalStore()).delete(identityKey(PINNED_ISSUER, SUB_A)); // the cut: marker, no seat row
    return user;
  }

  it("the marker's create writes the subject row, and resume finds the pending claim through it with no scan of claims/", async () => {
    const user = await cutClaim();
    const store = await portalStore();
    expect(await store.get(claimIndexKey(HASH_A()), { type: "json" })).toEqual({ user_id: user.id });
    const lists = await spyLists();
    const r = await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} });
    expect(r).toMatchObject({ ok: true, userId: user.id });
    expect(lists).not.toContain("claims/");
  });

  it("legacy data: a pending marker with no row is found by the scan, and the row is written back", async () => {
    const user = await cutClaim();
    const store = await portalStore();
    await store.delete(claimIndexKey(HASH_A()));
    const lists = await spyLists();
    const r = await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} });
    expect(r).toMatchObject({ ok: true, userId: user.id });
    expect(lists).toContain("claims/");
  });

  it("a stale row (names an account whose marker is another subject's, or is gone) falls back to the scan and never hides the claim", async () => {
    const user = await cutClaim();
    const store = await portalStore();
    await store.setJSON(claimIndexKey(HASH_A()), { user_id: "nobody" });
    const r = await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} });
    expect(r).toMatchObject({ ok: true, userId: user.id });
  });

  it("deleting the marker (a lapse) deletes the row; no pending claim is then found", async () => {
    const user = await cutClaim();
    const store = await portalStore();
    const m = (await getClaim(user.id))!;
    await store.setJSON(claimKey(user.id), { ...m, expires_at: new Date(Date.now() - 1000).toISOString() });
    expect(await processLapsedClaim(user.id, { emit: async () => {} })).toBe(true);
    expect(await getClaim(user.id)).toBeNull();
    expect(await store.get(claimIndexKey(HASH_A()))).toBeNull();
    expect(await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} })).toBeNull();
  });
  it("RT74-3: the row names a DONE marker of the subject; a pending claim of the same subject on another account is still found", async () => {
    freshStore(); process.env.CLAIM_PENDING_TTL_S = "259200";
    const x = await account();
    expect(await claim(x.user, x.key, { emit: async () => {} })).toMatchObject({ ok: true }); // claims/X done for S
    const store = await portalStore();
    await store.delete(identityKey(PINNED_ISSUER, SUB_A)); // S has no seat
    expect(await store.get(claimIndexKey(HASH_A()), { type: "json" })).toEqual({ user_id: x.user.id });
    expect((await getClaim(x.user.id))!.status).toBe("done");
    const y = await account();
    await store.setJSON(claimKey(y.user.id), { issuer: PINNED_ISSUER, subject_hash: HASH_A(), status: "pending", proof_key: keyHash(y.key), at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const r = await resumeClaim(PINNED_ISSUER, SUB_A, { emit: async () => {} });
    expect(r).not.toBeNull();
    expect(r).toMatchObject({ userId: y.user.id });
  });
});
