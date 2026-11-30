// Force-Field Console — server-side session records.
//
// "auth/<user id>" holds the account's credential version; "sessions/<user id>/<sha256(session id)>" holds one
// record per signed-in browser. A session is good only while its record is a live one, is within both time limits and
// carries the current version. These records are separate from the user record, so a billing or key write of that
// record can never bring an ended session back.
//
// Ending one session OVERWRITES its record with an ended one; it does not remove it. A write made from an earlier
// read (recording use) then fails because the record changed, without relying on how the store treats a conditional
// write to a missing key. Ended and expired records are removed later, at a sign-in.

import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { portalStore } from "./store";
import { emailKey, type User } from "./users";

export const ABSOLUTE_MS = 7 * 24 * 60 * 60_000;
export const IDLE_MS = 24 * 60 * 60_000;
/** Last use is written down at most this often (each write is a store round trip). */
export const TOUCH_MS = 10 * 60_000;
/** Live sessions kept per account; a further sign-in ends the one unused longest. */
export const MAX_SESSIONS = 20;
/** An ended record is kept at least this long, far longer than any request that may have read it can run. */
export const ENDED_KEEP_MS = 60 * 60_000;
const WRITE_TRIES = 8;

export type AuthRecord = { cred_version: number };
type SessionRecord = { created_at: string; expires_at: string; last_seen: string; cred_version: number };
type EndedRecord = { ended_at: string };
type StoredSession = SessionRecord | EndedRecord;

const authKey = (userId: string) => "auth/" + userId;
const sessionPrefix = (userId: string) => "sessions/" + userId + "/";
const sessionKey = (userId: string, sid: string) => sessionPrefix(userId) + createHash("sha256").update(sid).digest("hex");

export async function readAuth(userId: string): Promise<AuthRecord> {
  const store = await portalStore();
  const rec = (await store.get(authKey(userId), { type: "json" })) as AuthRecord | null;
  return rec ?? { cred_version: 0 };
}

const ended = (): EndedRecord => ({ ended_at: new Date().toISOString() });

function alive(rec: StoredSession, version: number, now: number): rec is SessionRecord {
  // Written so that an unreadable time counts as expired.
  return (
    !("ended_at" in rec) &&
    rec.cred_version === version &&
    now < Date.parse(rec.expires_at) &&
    now - Date.parse(rec.last_seen) < IDLE_MS
  );
}

/**
 * Check an e-mail and password for sign-in. The credential version returned is read BEFORE the password hash that is
 * checked (the record is read once to learn the account, then again for the hash): a session written with it is dead
 * if the credentials changed in between. An unknown address makes the same reads and one comparison too.
 */
export async function verifyLogin(email: string, password: string): Promise<{ user: User; credVersion: number } | null> {
  const store = await portalStore();
  const key = emailKey(email);
  const found = (await store.get(key, { type: "json" })) as User | null;
  const version = (await readAuth(found?.id ?? NO_ACCOUNT_ID)).cred_version;
  const user = (await store.get(key, { type: "json" })) as User | null;
  if (!found || !user || user.id !== found.id) {
    bcrypt.compareSync(password, NO_ACCOUNT_HASH);
    return null;
  }
  return bcrypt.compareSync(password, user.pw_hash) ? { user, credVersion: version } : null;
}

// No account has this id (createUser draws random ones).
const NO_ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";
// A hash of random bytes at the cost createUser uses; nothing matches it.
const NO_ACCOUNT_HASH = bcrypt.hashSync(randomBytes(32).toString("base64url"), 10);

/** Store a new session and return its id. Also sweeps this account's old records and holds it to MAX_SESSIONS. */
export async function createSession(userId: string, credVersion?: number): Promise<string> {
  const store = await portalStore();
  const current = (await readAuth(userId)).cred_version;
  const now = Date.now();

  const { blobs } = await store.list({ prefix: sessionPrefix(userId) });
  const live: { key: string; lastSeen: number }[] = [];
  for (const { key } of blobs) {
    const rec = (await store.get(key, { type: "json" })) as StoredSession | null;
    if (!rec) continue;
    if (alive(rec, current, now)) live.push({ key, lastSeen: Date.parse(rec.last_seen) });
    else if (!("ended_at" in rec) || !(now - Date.parse(rec.ended_at) < ENDED_KEEP_MS)) await store.delete(key);
  }
  live.sort((a, b) => a.lastSeen - b.lastSeen);
  for (const { key } of live.slice(0, Math.max(0, live.length - MAX_SESSIONS + 1))) await store.setJSON(key, ended());

  const sid = randomBytes(32).toString("base64url");
  const at = new Date(now).toISOString();
  const rec: SessionRecord = {
    created_at: at,
    expires_at: new Date(now + ABSOLUTE_MS).toISOString(),
    last_seen: at,
    cred_version: credVersion ?? current,
  };
  if (!(await store.setJSONIfNew(sessionKey(userId, sid), rec))) throw new Error("session id collision");
  return sid;
}

/** True while the session is good. Records use; never creates or removes a record. Store errors are thrown. */
export async function checkSession(userId: string, sid: string): Promise<boolean> {
  const store = await portalStore();
  const key = sessionKey(userId, sid);
  for (let i = 0; i < WRITE_TRIES; i++) {
    const read = await store.getWithEtag(key);
    if (!read) return false;
    const rec = read.data as StoredSession;
    const now = Date.now();
    if (!alive(rec, (await readAuth(userId)).cred_version, now)) return false;
    if (now - Date.parse(rec.last_seen) < TOUCH_MS) return true;
    // Conditional on the record still being the one read: another request may have written it, or ended it.
    if (await store.setJSONIfMatch(key, { ...rec, last_seen: new Date(now).toISOString() }, read.etag)) return true;
  }
  return false;
}

/** End one session: its record is overwritten, never removed here. */
export async function endSessionRecord(userId: string, sid: string): Promise<void> {
  const store = await portalStore();
  await store.setJSON(sessionKey(userId, sid), ended());
}

/**
 * End every session of an account. The version moves first, so each existing record is refused from that write on;
 * removing the records afterwards is clearing up, and its failure is logged, not reported as a failure to end them.
 * Throws only when the version did not move.
 */
export async function endAllSessions(userId: string): Promise<void> {
  const store = await portalStore();
  const key = authKey(userId);
  let moved = false;
  for (let i = 0; i < WRITE_TRIES && !moved; i++) {
    const read = await store.getWithEtag(key);
    if (!read) {
      moved = await store.setJSONIfNew(key, { cred_version: 1 } satisfies AuthRecord);
    } else {
      const rec = read.data as AuthRecord;
      moved = await store.setJSONIfMatch(key, { ...rec, cred_version: rec.cred_version + 1 }, read.etag);
    }
  }
  if (!moved) throw new Error("the account's credential record kept changing; sessions were not ended");
  try {
    const { blobs } = await store.list({ prefix: sessionPrefix(userId) });
    for (const b of blobs) await store.delete(b.key);
  } catch (e: any) {
    console.error("session_cleanup_failed", userId, String(e?.message ?? e).slice(0, 200));
  }
}
