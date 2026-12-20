// Sealed-secret table (ADR-0165 D6). A value is stored only sealed with AES-256-GCM under the worker-only sealing key,
// a Fly secret of the worker that is never in the store or a backup. The additional data binds the ciphertext to its
// (estate, name, version), so a row copied under another estate or name does not open.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DatabaseSync } from "./db";
import { appendAudit } from "./audit";

export function parseKey(name: string, value: string | undefined): Buffer {
  const key = value ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (key.length !== 32 || key.toString("base64") !== value) throw new Error(`${name} must be 32 bytes, base64`);
  return key;
}

function aad(estateId: string, name: string, version: number): Buffer {
  return Buffer.from(JSON.stringify(["ff-estate-worker/sealed/v1", estateId, name, version]));
}

export function seal(db: DatabaseSync, key: Buffer, estateId: string, name: string, version: number, value: Buffer,
                     now: Date = new Date()): void {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(estateId, name, version));
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  // Every write appends an audit row in the same transaction, so the store sequence (the audit head) counts it.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO sealed_secrets (estate_id, name, version, nonce, ciphertext, tag, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(estateId, name, version, nonce, ciphertext, cipher.getAuthTag(), now.toISOString());
    appendAudit(db, "sealed", { estate_id: estateId, name, version }, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** The plain value, or an error when the key is wrong or the row was altered or moved. */
export function unseal(db: DatabaseSync, key: Buffer, estateId: string, name: string, version: number): Buffer {
  const r = db.prepare("SELECT nonce, ciphertext, tag FROM sealed_secrets WHERE estate_id = ? AND name = ? AND version = ?")
    .get(estateId, name, version);
  if (!r) throw new Error("no such sealed secret");
  const decipher = createDecipheriv("aes-256-gcm", key, r.nonce as Uint8Array, { authTagLength: 16 });
  decipher.setAAD(aad(estateId, name, version));
  decipher.setAuthTag(r.tag as Uint8Array);
  return Buffer.concat([decipher.update(r.ciphertext as Uint8Array), decipher.final()]);
}
