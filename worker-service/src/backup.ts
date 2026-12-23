// Encrypted off-machine backup and restore of the worker store (ADR-0165 D5a, D5c, D5d "Backup-store fence").
// A snapshot is taken with VACUUM INTO, encrypted with AES-256-GCM under the worker's backup key (a Fly secret, not
// the sealing key: sealed rows stay sealed inside the backup), and written create-only under a key that carries
// (epoch, sequence), so no write overwrites another. The target offers no delete. The storage product, its credential
// (D5c, class G, not minted) and the schedule are [placeholder]: this file ships the format and a local target for the
// rehearsal test; the live restore rehearsal is owed to the deployer.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, renameSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "./db";
import { verifyAudit } from "./audit";
import { storeSeq } from "./store";
import { DatabaseSync as Db } from "./db";

const MAGIC = Buffer.from("FFEWBK1\n");

/** Write, read and list; no delete (D5c). `put` fails when the key exists. `exists` and `list` serve the D5d epoch
 *  fence and receiver re-seed. */
export interface BackupTarget {
  put(key: string, bytes: Buffer): void;
  get(key: string): Buffer;
  exists(key: string): boolean;
  /** Every key that starts with `prefix`, in no promised order. */
  list(prefix: string): string[];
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
  exists(key: string): boolean {
    return existsSync(join(this.root, key));
  }
  list(prefix: string): string[] {
    const out: string[] = [];
    const walk = (rel: string): void => {
      const abs = join(this.root, rel);
      if (!existsSync(abs)) return;
      for (const e of readdirSync(abs, { withFileTypes: true })) {
        const k = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(k); else if (k.startsWith(prefix)) out.push(k);
      }
    };
    walk("");
    return out;
  }
}

export function backupPrefix(epoch: number): string {
  return `backups/${String(epoch).padStart(12, "0")}/`;
}

export function backupKey(epoch: number, seq: number): string {
  return `${backupPrefix(epoch)}${String(seq).padStart(16, "0")}.sqlite.enc`;
}

function aad(objectKey: string): Buffer {
  return Buffer.from(JSON.stringify(["ff-estate-worker/backup/v1", objectKey]));
}

export function sameKey(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.equals(b);
}

const TAG = 16;
const HEADER = MAGIC.length + 12 + TAG;

/** Snapshot, encrypt and write the store; returns the object key. `scratchDir` must be on the store's own encrypted
 *  volume (the store's folder): the plain snapshot exists there only until it is encrypted. */
export function backup(db: DatabaseSync, key: Buffer, target: BackupTarget, epoch: number, scratchDir: string): string {
  const dir = mkdtempSync(join(scratchDir, ".ffew-bk-"));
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
  if (blob.length <= HEADER || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a worker backup");
  const nonce = blob.subarray(MAGIC.length, MAGIC.length + 12);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
  decipher.setAAD(aad(objectKey));
  decipher.setAuthTag(blob.subarray(MAGIC.length + 12, HEADER));
  const plain = Buffer.concat([decipher.update(blob.subarray(HEADER)), decipher.final()]);
  // Checked under a temporary name and renamed only when whole, so a refused restore leaves nothing at freshPath.
  const staging = `${freshPath}.restoring-${randomUUID()}`;
  writeFileSync(staging, plain, { flag: "wx" });
  try {
    const db = new Db(staging);
    let head: { seq: number; hash: string };
    try {
      head = verifyAudit(db);
    } finally {
      db.close();
    }
    const want = Number(objectKey.split("/")[2].split(".")[0]);
    if (head.seq !== want) throw new Error(`restored head ${head.seq} is not the backup's sequence ${want}`);
    if (existsSync(freshPath)) throw new Error("restore needs a fresh path");
    renameSync(staging, freshPath);
    return head;
  } finally {
    rmSync(staging, { force: true });
  }
}
