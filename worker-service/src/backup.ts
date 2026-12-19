// Encrypted off-machine backup and restore of the worker store (ADR-0165 D5a, D5c, D5d "Backup-store fence").
// A snapshot is taken with VACUUM INTO, encrypted with AES-256-GCM under the worker's backup key (a Fly secret, not
// the sealing key: sealed rows stay sealed inside the backup), and written create-only under a key that carries
// (epoch, sequence), so no write overwrites another. The target offers no delete. The storage product, its credential
// (D5c, class G, not minted) and the schedule are [placeholder]: this file ships the format and a local target for the
// rehearsal test; the live restore rehearsal is owed to the deployer.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { DatabaseSync } from "./db";
import { verifyAudit } from "./audit";
import { storeSeq } from "./store";
import { DatabaseSync as Db } from "./db";

const MAGIC = Buffer.from("FFEWBK1\n");

/** Write, read and list; no delete (D5c). `put` fails when the key exists. */
export interface BackupTarget {
  put(key: string, bytes: Buffer): void;
  get(key: string): Buffer;
}

export class LocalTarget implements BackupTarget {
  constructor(private readonly root: string) {}
  put(key: string, bytes: Buffer): void {
    const path = join(this.root, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx" }); // create-only
  }
  get(key: string): Buffer {
    return readFileSync(join(this.root, key));
  }
}

export function backupKey(epoch: number, seq: number): string {
  return `backups/${String(epoch).padStart(12, "0")}/${String(seq).padStart(16, "0")}.sqlite.enc`;
}

function aad(objectKey: string): Buffer {
  return Buffer.from(JSON.stringify(["ff-estate-worker/backup/v1", objectKey]));
}

export function sameKey(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.equals(b);
}

/** Snapshot, encrypt and write the store; returns the object key. */
export function backup(db: DatabaseSync, key: Buffer, target: BackupTarget, epoch: number): string {
  const dir = mkdtempSync(join(tmpdir(), "ffew-bk-"));
  try {
    const snap = join(dir, "snap.sqlite");
    db.prepare("VACUUM INTO ?").run(snap);
    const objectKey = backupKey(epoch, storeSeq(db));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad(objectKey));
    const body = Buffer.concat([cipher.update(readFileSync(snap)), cipher.final()]);
    target.put(objectKey, Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), body]));
    return objectKey;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Restore one backup onto a fresh path (it must not exist) and check the audit chain is whole and ends at the
 *  object's sequence. Returns the chain head. */
export function restore(target: BackupTarget, objectKey: string, key: Buffer, freshPath: string): { seq: number; hash: string } {
  if (existsSync(freshPath)) throw new Error("restore needs a fresh path");
  const blob = target.get(objectKey);
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a worker backup");
  const nonce = blob.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = blob.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad(objectKey));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(blob.subarray(MAGIC.length + 28)), decipher.final()]);
  writeFileSync(freshPath, plain, { flag: "wx" });
  const db = new Db(freshPath);
  try {
    const head = verifyAudit(db);
    const want = Number(objectKey.split("/")[2].split(".")[0]);
    if (head.seq !== want) throw new Error(`restored head ${head.seq} is not the backup's sequence ${want}`);
    return head;
  } finally {
    db.close();
  }
}
