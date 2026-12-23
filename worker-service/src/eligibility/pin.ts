// The A8 durable record (ADR-0166 A8; ADR-0182 D2): pinned floor, pinned (key epoch, seq) and payload hash, and the
// withdrawn set. It lives in its own file, apart from the audit log (which is in the worker store), as A8 requires.
// Writes are atomic: a temp file, fsync, rename, fsync of the directory.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { JsonDupKey, isObject, parseStrict } from "./json";
import { DIGEST_RE } from "./verify";
import type { PinRecord, PinStore } from "./types";

export class PinUnreadable extends Error {}

const nn = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);

export function checkPinRecord(v: unknown): PinRecord {
  if (!isObject(v as never)) throw new PinUnreadable("pin record is not an object");
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "epoch,floor,payload_hash,seq,withdrawn") throw new PinUnreadable("pin record has the wrong fields");
  if (!nn(r.floor) || !nn(r.epoch) || !nn(r.seq)) throw new PinUnreadable("pin record numbers are malformed");
  if ((r.epoch === null) !== (r.seq === null) || (r.seq === null) !== (r.payload_hash === null)) {
    throw new PinUnreadable("pin record pair is half set");
  }
  if (!(r.payload_hash === null || (typeof r.payload_hash === "string" && /^[0-9a-f]{64}$/.test(r.payload_hash)))) {
    throw new PinUnreadable("pin record payload_hash is malformed");
  }
  if (!Array.isArray(r.withdrawn) || !r.withdrawn.every((x) => typeof x === "string" && DIGEST_RE.test(x))) {
    throw new PinUnreadable("pin record withdrawn set is malformed");
  }
  return { floor: r.floor, epoch: r.epoch, seq: r.seq, payload_hash: r.payload_hash as string | null, withdrawn: [...r.withdrawn] as string[] };
}

export class FilePinStore implements PinStore {
  constructor(readonly path: string) {}

  read(): PinRecord | null {
    let text: string;
    try { text = readFileSync(this.path, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new PinUnreadable(`pin record cannot be read: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
    }
    try { return checkPinRecord(parseStrict(text)); } catch (e) {
      if (e instanceof PinUnreadable) throw e;
      throw new PinUnreadable(e instanceof JsonDupKey ? "pin record has a duplicate key" : "pin record is not JSON");
    }
  }

  write(rec: PinRecord): void {
    checkPinRecord(rec);
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, JSON.stringify(rec)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.path);
    const dfd = openSync(dirname(this.path), "r");
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  }
}
