// ff-estate-worker store (C-W4-17; ADR-0165 D5a, D5 failure (c)). One SQLite database on the worker's own volume,
// written by one process only. The process takes SQLite's exclusive lock at open and holds it until close, so a second
// process on the same file refuses to start. Holds the meta counters, the hash-chained audit log and the sealed-secret
// table, the job-intake tables (C-W4-51) and the provisioning tables (C-W4-52). Estate records (C-W4-18) and the lease record (D5d) are later items.

import { DatabaseSync } from "./db";

export const SCHEMA_VERSION = 4; // 2: estate_lifetime (C-W4-53 slice 2); 3: job intake (C-W4-51); 4: provisioning (C-W4-52)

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

// Version 2 (C-W4-53): one lifetime record per estate, stored as the JSON of an EstateRecord. Added by migration so a
// version-1 store upgrades in place; the table is created IF NOT EXISTS, so re-running is harmless.
const MIGRATION_2 = `
CREATE TABLE IF NOT EXISTS estate_lifetime (
  estate_id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

// Version 3 (C-W4-51): used job nonces (ADR-0165 D4a) and the newest entitlement record seen per organisation and
// audience (ADR-0161 E11), so neither a job nor an older record can be replayed after a restart.
const MIGRATION_3 = `
CREATE TABLE IF NOT EXISTS intake_nonces (
  nonce TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS intake_records (
  organisation_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  body_sha256 TEXT NOT NULL,
  PRIMARY KEY (organisation_id, audience)
) STRICT;
`;

// Version 4 (C-W4-52): the provisioning machine's state per estate (one per organisation), and each job's trace.
const MIGRATION_4 = `
CREATE TABLE IF NOT EXISTS provision_estates (
  estate_id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL UNIQUE,
  rev INTEGER NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS provision_jobs (
  job_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  organisation_id TEXT NOT NULL,
  estate_id TEXT,
  inputs TEXT NOT NULL,
  cost TEXT NOT NULL,
  outcome TEXT,
  code TEXT,
  received_at TEXT NOT NULL,
  closed_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS provision_calls (
  seq INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  at TEXT NOT NULL,
  call TEXT NOT NULL,
  detail TEXT NOT NULL,
  ok INTEGER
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
    db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('schema_version', '1')").run();
    const have = Number(db.prepare("SELECT v FROM meta WHERE k = 'schema_version'").get()?.v);
    if (!Number.isSafeInteger(have) || have < 1 || have > SCHEMA_VERSION) {
      throw new Error(`store schema version ${String(have)} is not one this worker knows (max ${SCHEMA_VERSION}): refusing`);
    }
    if (have < 2) db.exec(MIGRATION_2);
    if (have < 3) db.exec(MIGRATION_3);
    if (have < 4) db.exec(MIGRATION_4);
    db.prepare("UPDATE meta SET v = ? WHERE k = 'schema_version'").run(String(SCHEMA_VERSION));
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
