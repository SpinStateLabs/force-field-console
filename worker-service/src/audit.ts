// Append-only, hash-chained audit log (ADR-0165 D5a). Each row's hash is SHA-256 over the previous hash and the
// row's own fields; the database refuses UPDATE and DELETE (triggers in store.ts). A body is written by reference:
// ids and digests, never a secret (ADR-0165 D3 failure (b)).

import { createHash } from "node:crypto";
import type { DatabaseSync } from "./db";

export const GENESIS = "0".repeat(64);

export interface AuditRow { seq: number; at: string; kind: string; body: string; prev_hash: string; hash: string }

export function rowHash(prev: string, seq: number, at: string, kind: string, body: string): string {
  return createHash("sha256").update(JSON.stringify([prev, seq, at, kind, body])).digest("hex");
}

export function appendAudit(db: DatabaseSync, kind: string, body: Record<string, unknown>, now: Date = new Date()): AuditRow {
  const last = db.prepare("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1").get();
  const seq = Number(last?.seq ?? 0) + 1;
  const prev = String(last?.hash ?? GENESIS);
  const at = now.toISOString();
  const text = JSON.stringify(body);
  const hash = rowHash(prev, seq, at, kind, text);
  db.prepare("INSERT INTO audit_log (seq, at, kind, body, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)")
    .run(seq, at, kind, text, prev, hash);
  return { seq, at, kind, body: text, prev_hash: prev, hash };
}

/** Check every row links to the one before and hashes to its stored hash; returns the head, or throws. */
export function verifyAudit(db: DatabaseSync): { seq: number; hash: string } {
  let prev = GENESIS;
  let expected = 1;
  for (const r of db.prepare("SELECT seq, at, kind, body, prev_hash, hash FROM audit_log ORDER BY seq").all()) {
    const seq = Number(r.seq);
    if (seq !== expected) throw new Error(`audit gap at ${expected}`);
    if (r.prev_hash !== prev) throw new Error(`audit link broken at ${seq}`);
    if (rowHash(prev, seq, String(r.at), String(r.kind), String(r.body)) !== r.hash) throw new Error(`audit hash wrong at ${seq}`);
    prev = String(r.hash);
    expected = seq + 1;
  }
  return { seq: expected - 1, hash: prev };
}
