// Force-Field Console — API keys.
//
// Only the sha256 hash of a key is stored; the plaintext is shown once at
// creation and never again. Key records live at "keys/<hash>" and a KeyRef
// copy lives on the owning user record.

import { createHash, randomBytes } from "node:crypto";
import { portalStore } from "./store";
import { getUserById, saveUser } from "./users";
import { withUserLock } from "./locks";
import type { KeyRef, User } from "./users";

type KeyRecord = {
  user_id: string;
  label: string;
  prefix: string;
  created_at: string;
  revoked: boolean;
};

/**
 * Per-owner key index (C-W2-21a follow-up H1): `keys-by-user/<user_id>/<hash>` -> { at }, one row per key record the
 * account owns, so the claim finds the owner's keys by a direct list of ONE account's rows, not a scan of every key.
 * The row is written BEFORE the key record (a cut leaves a row without a record, which is skipped and pruned; the
 * reverse would leave a key the index does not know). Revoking a key keeps its row (the record stays, flagged). No code
 * path deletes a key record; if one is ever added it must delete the row (`ownedKeyRecords` also prunes a row whose
 * record is gone or owned by another account).
 * Keys issued before this index exist have no row. `keys-by-user-complete/<user_id>` says "every key of this account
 * has a row"; until it exists the account's keys are found by the full `keys/` scan and the rows and the marker are
 * written then (LAZY BACKFILL, under the account lock, the same lock `issueKey` takes). A missing marker therefore
 * costs one scan and does not hide a key.
 * What is guaranteed: once the marker exists, `ownedKeyRecords` lists the index rows only, so a key written with NO row
 * is not in its answer. The claim (`finalize`) therefore revokes the UNION of this list and the hashes in the account's
 * `user.keys`, each checked against `keys/<hash>` (`user_id` must match), and writes the missing row back. That covers the
 * pre-index `issueKey`, a rollback and an old-deploy call mid-rollout (all push to `user.keys`).
 * RESIDUAL: a writer that updates NEITHER the index nor `user.keys` (a key record written directly) after the marker is
 * set is not found by the claim.
 */
export const keyIndexKey = (userId: string, hash: string) => "keys-by-user/" + userId + "/" + hash;
export const keyIndexPrefix = (userId: string) => "keys-by-user/" + userId + "/";
export const keyIndexCompleteKey = (userId: string) => "keys-by-user-complete/" + userId;

/** sha256 hex of the plaintext key. */
export function keyHash(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

/**
 * Issue a new API key for a user. Returns the plaintext (caller shows it
 * exactly once) and the stored KeyRef.
 * Runs under the account's lock on a FRESH read of the user (a claim revokes under the same lock, so a key can no
 * longer slip in behind it: C-W2-21a fix round F2). `guard` is re-checked inside the lock; false refuses with null.
 */
export async function issueKey(user: User, label: string, opts: { guard?: () => Promise<boolean> } = {}): Promise<{ plaintext: string; ref: KeyRef }> {
  const r = await withUserLock(user.id, async () => {
    if (opts.guard && !(await opts.guard())) return null;
    const plaintext = "ff_live_" + randomBytes(20).toString("hex"); // 40 lowercase hex chars
    const prefix = plaintext.slice(0, 12);
    const hash = keyHash(plaintext);
    const created_at = new Date().toISOString();
    const store = await portalStore();
    await store.setJSON(keyIndexKey(user.id, hash), { at: created_at });
    await store.setJSON("keys/" + hash, { user_id: user.id, label, prefix, created_at, revoked: false } satisfies KeyRecord);
    const ref: KeyRef = { hash, label, prefix, created_at, revoked: false };
    const fresh = (await getUserById(user.id)) ?? user;
    fresh.keys.push(ref);
    await saveUser(fresh);
    user.keys = fresh.keys;
    return { plaintext, ref };
  });
  if (!r) throw new KeyGuardRefused();
  return r;
}

export class KeyGuardRefused extends Error {}

/**
 * Resolve a plaintext key to its owner and KeyRef.
 * Returns null when the key is unknown or the owning user is missing.
 * DOES return revoked keys — the caller decides how to treat revocation
 * (the gateway answers 403 revoked_key rather than 401 unknown_key).
 */
export async function lookupKey(plaintext: string): Promise<{ user: User; ref: KeyRef } | null> {
  return lookupKeyByHash(keyHash(plaintext));
}

/** As lookupKey, by the stored hash (the claim flow keeps only the hash of the proving key between requests). */
export async function lookupKeyByHash(hash: string): Promise<{ user: User; ref: KeyRef } | null> {
  const store = await portalStore();
  const record = (await store.get("keys/" + hash, { type: "json" })) as KeyRecord | null;
  if (!record) return null;
  const user = await getUserById(record.user_id);
  if (!user) return null;
  const ref: KeyRef = {
    hash,
    label: record.label,
    prefix: record.prefix,
    created_at: record.created_at,
    revoked: record.revoked,
  };
  return { user, ref };
}

/**
 * Revoke a key by hash. Flips revoked in BOTH the "keys/<hash>" blob and the
 * matching user.keys entry, then saves the user. Returns false if the key is
 * absent from either place. Under the account's lock, on a fresh read.
 */
export async function revokeKey(user: User, hash: string, opts: { guard?: () => Promise<boolean> } = {}): Promise<boolean> {
  return withUserLock(user.id, async () => {
    if (opts.guard && !(await opts.guard())) return false;
    const fresh = (await getUserById(user.id)) ?? user;
    const entry = fresh.keys.find((k) => k.hash === hash);
    if (!entry) return false;
    const store = await portalStore();
    const record = (await store.get("keys/" + hash, { type: "json" })) as KeyRecord | null;
    if (!record || record.user_id !== user.id) return false;
    record.revoked = true;
    await store.setJSON("keys/" + hash, record);
    entry.revoked = true;
    await saveUser(fresh);
    user.keys = fresh.keys;
    return true;
  });
}

/**
 * Every key record the account owns (revoked or not), as { hash, record }. Call under the account's lock. Direct
 * lookup through the per-owner index once the account's index is complete; otherwise the full scan, writing the
 * index (lazy backfill) and then the completion marker. A store error throws: the caller fails closed.
 */
export async function ownedKeyRecords(userId: string): Promise<{ hash: string; record: KeyRecord & Record<string, unknown> }[]> {
  const store = await portalStore();
  const out: { hash: string; record: KeyRecord & Record<string, unknown> }[] = [];
  if (!(await store.get(keyIndexCompleteKey(userId), { type: "json" }))) {
    const { blobs } = await store.list({ prefix: "keys/" });
    for (const b of blobs) {
      const record = (await store.get(b.key, { type: "json" })) as (KeyRecord & Record<string, unknown>) | null;
      if (!record || record.user_id !== userId) continue;
      const hash = b.key.slice("keys/".length);
      await store.setJSON(keyIndexKey(userId, hash), { at: record.created_at });
      out.push({ hash, record });
    }
    await store.setJSON(keyIndexCompleteKey(userId), { at: new Date().toISOString() });
    return out;
  }
  const { blobs } = await store.list({ prefix: keyIndexPrefix(userId) });
  for (const b of blobs) {
    const hash = b.key.slice(b.key.lastIndexOf("/") + 1);
    const record = (await store.get("keys/" + hash, { type: "json" })) as (KeyRecord & Record<string, unknown>) | null;
    if (!record || record.user_id !== userId) {
      await store.delete(b.key); // the record is gone (or is another account's): the row goes with it
      continue;
    }
    out.push({ hash, record });
  }
  return out;
}
