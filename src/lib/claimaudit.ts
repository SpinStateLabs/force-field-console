// Force-Field Console - claim audit leaf: the revocation feed and its outbox, the capped event writer, and the ONE definition
// of an unreadable claim blob (C-W2-40, C-W2-42). A LEAF: it imports only the store and the attempt limiter, so
// claimstate.ts and session.ts can use it without a cycle with claim.ts.
//
// UNREADABLE: not valid JSON, a JSON value that is not an object (a stored `null` included), or a `subject_hash` that is not
// 64 lowercase hex. A reader returns it as a result: it does not throw on a damaged blob and does not emit. Each caller
// reports it through `noteUnreadable`.

import { createHash, randomUUID } from "node:crypto";
import { portalStore, type KV } from "./store";
import { takeAttempt } from "./authlimit";

/** The revocation feed (ADR-0159 I10) is the account plane's; the Console writes through this interface. */
export type RevocationEvent =
  | { type: "claim"; account: string; issuer: string; subject_hash: string; revoked_keys: string[]; at: string }
  | { type: "claim_ended"; account: string; issuer: string; subject_hash: string; reason: "estate_secrets"; started_at: string; at: string }
  | { type: "claim_subject_recorded"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_released"; account: string; issuer: string; subject_hash: string; reason: "subject_done_elsewhere"; at: string }
  | { type: "claim_subject_release_failed"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_not_recorded"; account: string; issuer: string; subject_hash: string; reason: "subject_done_elsewhere" | "released" | "record_exists"; at: string }
  | { type: "claim_refused"; account: string; issuer: string; subject_hash: string; reason: "subject_has_seat"; at: string }
  | { type: "claim_subject_record_lost"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_subject_locked"; account: string; issuer: string; subject_hash: string; at: string }
  | { type: "claim_expired"; account: string; issuer: string; subject_hash: string; started_at: string; expired_at: string; at: string }
  // C-W2-42: a claim blob that could not be read. `subject_hash` is the literal "unreadable" (as C-W2-40 records it).
  | { type: "claim_state_unreadable"; account: string; key: UnreadableKey; subject_hash: "unreadable"; raw_sha256: string; at: string }
  // C-W2-40 (operator reset, src/lib/claim-reset.ts). Free text (operator, reason) is the operator's; everything else is hashed.
  | {
      type: "claim_priority_reset";
      account: string;
      issuer: string | null;
      subject_hash: string;
      operator: string;
      reason: string;
      before: { record_hash: string | null; marker: { status: string; subject_hash: string | null } | null };
      /** Only for an "unreadable" reset: sha256 of the raw stored bytes of each unreadable blob (null for a readable or absent one). */
      unreadable_sha256?: { record: string | null; marker: string | null };
      commit: string;
      at: string;
    };
export interface RevocationFeed {
  emit(event: RevocationEvent): Promise<void>;
}

/**
 * STUB (owed: the account plane's signed, sequenced feed and its transport, C-W2-16). Appends the event to a local
 * outbox the producer will drain; it is NOT signed and NOT sequenced, so no other app can act on it yet.
 */
export class OutboxRevocationFeed implements RevocationFeed {
  async emit(event: RevocationEvent): Promise<void> {
    // A random suffix makes every key unique, and the write is create-only: two events of one type for one account in one
    // millisecond leave two records, and a record is never overwritten.
    const key = "revocation_outbox/" + event.at.replace(/[^0-9A-Za-z]/g, "") + "-" + event.type + "-" + createHash("sha256").update(event.account).digest("hex").slice(0, 12) + "-" + randomUUID();
    if (!(await (await portalStore()).setJSONIfNew(key, event))) throw new Error("outbox record exists");
  }
}

/**
 * RT6-7, F7-4, F7-5: at most N audit events per counter key per window (the login per-account numbers,
 * src/lib/authlimit.ts, reused: the `locked_event` rule). Over the cap the refusal and the log line (written by the caller)
 * stand and no event is written. A counter that cannot be read or written writes no event.
 */
export async function cappedEmit(feed: RevocationFeed, evt: RevocationEvent, now: Date, counterKey: string): Promise<void> {
  try {
    const t = await takeAttempt("locked_event", "", counterKey, now);
    if (!t.allowed) return;
    await feed.emit(evt);
  } catch {
    // the refusal stands; the log line is the audit of last resort
  }
}

export type UnreadableKey = "claims" | "claim_subject";
/**
 * A claim blob that could not be read: which key, and the sha256 of the raw stored bytes. The `never` fields let a caller
 * compare `status` or `subject_hash` on the union (an unreadable blob matches nothing) while anything that needs a real
 * value has to narrow with `isUnreadable` first.
 */
export type UnreadableBlob = { unreadable: true; key: UnreadableKey; rawSha: string; status?: never; issuer?: never; subject_hash?: never; proof_key?: never; at?: never; expires_at?: never };
export const isUnreadable = (x: unknown): x is UnreadableBlob => typeof x === "object" && x !== null && (x as { unreadable?: unknown }).unreadable === true;

const HEX64 = /^[0-9a-f]{64}$/;

export type Blob = { exists: boolean; obj: Record<string, unknown> | null; hash: string | null; unreadable: boolean; rawSha: string | null };

/** Read one blob as raw bytes (never as json or text: a non-JSON blob must read as unreadable, not throw, and the hash is of the stored bytes). */
export async function readBlob(key: string, kv?: Pick<KV, "get">): Promise<Blob> {
  const store = kv ?? (await portalStore());
  const raw = (await store.get(key, { type: "arrayBuffer" })) as ArrayBuffer | null;
  if (raw === null || raw === undefined) return { exists: false, obj: null, hash: null, unreadable: false, rawSha: null };
  const bytes = new Uint8Array(raw);
  // A decoded copy, for parsing only; the hash below is of `bytes`.
  const text = new TextDecoder("utf-8").decode(bytes);
  let obj: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) obj = v as Record<string, unknown>;
  } catch {
    obj = null;
  }
  const h = obj?.subject_hash;
  const hash = typeof h === "string" && HEX64.test(h) ? h : null;
  return { exists: true, obj, hash, unreadable: hash === null, rawSha: hash === null ? createHash("sha256").update(bytes).digest("hex") : null };
}

/**
 * A caller that got an unreadable result reports it: the alert line is ALWAYS written; the outbox event is best-effort under
 * the cap, keyed on the key, the raw-bytes hash and the account that owns the blob.
 */
export async function noteUnreadable(u: UnreadableBlob, account: string, feed: RevocationFeed = new OutboxRevocationFeed(), now: Date = new Date()): Promise<void> {
  const at = now.toISOString();
  console.error("ALERT claim_state_unreadable", JSON.stringify({ account, key: u.key, raw_sha256: u.rawSha, at }));
  const evt: RevocationEvent = { type: "claim_state_unreadable", account, key: u.key, subject_hash: "unreadable", raw_sha256: u.rawSha, at };
  await cappedEmit(feed, evt, now, "unreadable\n" + u.key + "\n" + u.rawSha + "\n" + account);
}
