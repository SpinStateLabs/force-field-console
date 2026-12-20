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
