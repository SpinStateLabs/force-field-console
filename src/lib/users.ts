// Force-Field Console — user records.
//
// Users are stored in the portal blob store at "users/<sha256(email)>" with a
// pointer blob "uid/<id>" -> { email_key } for id-based lookup.

import { createHash } from "node:crypto";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { portalStore } from "./store";

export type Tier = "sandbox" | "operator" | "sovereign";

export type KeyRef = {
  hash: string;
  label: string;
  prefix: string;
  created_at: string;
  revoked: boolean;
};

/** Stripe subscription state mirrored from webhooks (never card data). */
export type Billing = {
  customer_id: string;
  subscription_id: string | null;
  status: string;
  price_id: string | null;
  tier: Tier;
  current_period_end: string | null;
  updated_at: string;
  /** Other granting subscriptions of this customer seen while another one was current (adopted when the current one ends). */
  other_subs?: Record<string, { status: string; price_id: string | null }>;
  /** Audit H1: the subscription is in a granting status on a price id that maps to no configured tier. */
  price_unmatched?: true;
  /** The Stripe mode of the subscription this record mirrors; absent on records written before it was kept. */
  livemode?: boolean;
  /**
   * The event applied last was not a live-mode Stripe event (livemode false, missing or not a boolean) and the
   * test-mode opt-in was not set: the tier is granted, but nothing starts, resumes or provisions on Fly for it.
   */
  test_mode?: true;
};

export type User = {
  id: string;
  email: string;
  pw_hash: string;
  tier: Tier;
  created_at: string;
  keys: KeyRef[];
  billing?: Billing | null;
};

export class BadEmail extends Error {}
export class WeakPassword extends Error {}
export class EmailTaken extends Error {}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** RFC 5321 path limit. The email becomes the estate grantor, the owner-roster row and the attestation signer statement. */
export const MAX_EMAIL_LENGTH = 254;
/** Control (Cc: C0, DEL, C1) and format (Cf: zero-width, bidi overrides, BOM, ...) characters: never in an email we record. */
const UNSAFE_EMAIL_CHARS = /[\p{Cc}\p{Cf}]/u;
/**
 * A lone (unpaired) surrogate. With the u flag, \p{Cs} matches only unpaired halves, never a valid pair such as an
 * emoji. A lone surrogate is not valid Unicode: it hashes (via UTF-8) to the same replacement character as any other
 * lone surrogate, so distinct strings would share one user key, and it cannot be written to the estate's roster files.
 */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * True when `email`, exactly as given, is acceptable for a new account (whitespace anywhere is refused, as before).
 * The length bound applies to the value as given AND to the stored form (trimmed, lower-cased: see createUser), because
 * lower-casing can lengthen a string (for example U+0130 becomes two code units).
 */
export function isAcceptableEmail(email: unknown): email is string {
  if (typeof email !== "string") return false;
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return false;
  if (LONE_SURROGATE.test(email)) return false;
  if (UNSAFE_EMAIL_CHARS.test(email)) return false;
  if (email.trim().toLowerCase().length > MAX_EMAIL_LENGTH) return false;
  return EMAIL_RE.test(email);
}
const MIN_PASSWORD_LENGTH = 10;

/** Blob key for a user record: "users/" + sha256hex(normalized email). */
export function emailKey(email: string): string {
  const normalized = email.trim().toLowerCase();
  return "users/" + createHash("sha256").update(normalized).digest("hex");
}

export async function createUser(email: string, password: string): Promise<User> {
  if (!isAcceptableEmail(email)) throw new BadEmail("Invalid email address.");
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new WeakPassword(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  const store = await portalStore();
  const key = emailKey(email);
  const existing = await store.get(key, { type: "json" });
  if (existing) throw new EmailTaken("An account with this email already exists.");

  const user: User = {
    id: crypto.randomUUID(),
    email: email.trim().toLowerCase(),
    pw_hash: bcrypt.hashSync(password, 10),
    tier: "sandbox",
    created_at: new Date().toISOString(),
    keys: [],
  };

  // The control against two registrations of one address: create-only (the read above is only the fast path).
  if (!(await store.setJSONIfNew(key, user))) {
    // false can also follow a retried write whose first try stored this very record: ours only if the id is ours.
    const stored = (await store.get(key, { type: "json" })) as User | null;
    if (stored?.id !== user.id) throw new EmailTaken("An account with this email already exists.");
  }
  await store.setJSON("uid/" + user.id, { email_key: key });
  return user;
}

export async function verifyUser(email: string, password: string): Promise<User | null> {
  const store = await portalStore();
  const user = (await store.get(emailKey(email), { type: "json" })) as User | null;
  if (!user) return null;
  return bcrypt.compareSync(password, user.pw_hash) ? user : null;
}

export async function getUserById(id: string): Promise<User | null> {
  const store = await portalStore();
  const pointer = (await store.get("uid/" + id, { type: "json" })) as { email_key: string } | null;
  if (!pointer?.email_key) return null;
  const user = (await store.get(pointer.email_key, { type: "json" })) as User | null;
  // A pointer whose record carries another id (an overwrite by an earlier race) names no account.
  return user?.id === id ? user : null;
}

/** Rewrite the user's blob record (keyed by email hash). */
export async function saveUser(u: User): Promise<void> {
  const store = await portalStore();
  const key = emailKey(u.email);
  // A key's revoked flag only ever goes from false to true, and a key never leaves the list: a save made from a copy
  // read earlier (a stale one) must not roll a revocation back or drop a key (C-W2-21a fix round F2, F4).
  const cur = (await store.get(key, { type: "json" })) as User | null;
  if (cur?.keys?.length) {
    const have = new Map(u.keys.map((k) => [k.hash, k]));
    for (const k of cur.keys) {
      const mine = have.get(k.hash);
      if (!mine) u.keys.push({ ...k });
      else if (k.revoked) mine.revoked = true;
    }
  }
  await store.setJSON(key, u);
}

/** The stored record for an address, without any password check (the login checks the claim marker first). */
export async function getUserByEmail(email: string): Promise<User | null> {
  const store = await portalStore();
  return ((await store.get(emailKey(email), { type: "json" })) as User | null) ?? null;
}
