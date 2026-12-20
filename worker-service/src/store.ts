// ff-estate-worker store (C-W4-17; ADR-0165 D5a, D5 failure (c)). One SQLite database on the worker's own volume,
// written by one process only. The process takes SQLite's exclusive lock at open and holds it until close, so a second
// process on the same file refuses to start. Holds the meta counters, the hash-chained audit log and the sealed-secret
// table. Estate records (C-W4-18), the nonce table (C-W4-51) and the lease record (D5d) are later items.

import { DatabaseSync } from "./db";

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash TEXT NOT NULL UNIQUE CHECK (length(hash) = 64)
) STRICT;
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TABLE IF NOT EXISTS sealed_secrets (
  estate_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL,
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  created_at TEXT NOT NULL,
  PRIMARY KEY (estate_id, name, version)
) STRICT;
`;

export class StoreLocked extends Error {}

/** Open the store and take the exclusive lock; throws StoreLocked when another process holds it. */
export function openStore(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE;");
    db.exec("BEGIN EXCLUSIVE"); // takes the file lock now; EXCLUSIVE mode keeps it after COMMIT until close
    db.exec(SCHEMA);
    db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (err) {
    db.close();
    if (/locked|busy/i.test(String(err))) throw new StoreLocked("another process holds the worker store");
    throw err;
  }
  return db;
}

/** The highest audit sequence written, 0 for an empty log. */
export function storeSeq(db: DatabaseSync): number {
  const row = db.prepare("SELECT coalesce(max(seq), 0) AS s FROM audit_log").get();
  return Number(row?.s ?? 0);
}
