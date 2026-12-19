import { describe, expect, it, afterEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../worker-service/src/store";
import { appendAudit, verifyAudit } from "../../worker-service/src/audit";
import { seal, unseal } from "../../worker-service/src/seal";
import { backup, backupKey, LocalTarget, restore } from "../../worker-service/src/backup";
import { key, tempDir } from "./helpers";

let t = tempDir();
afterEach(() => { t.cleanup(); t = tempDir(); });

function seeded() {
  const db = openStore(join(t.dir, "w.sqlite"));
  const sealing = key();
  appendAudit(db, "start", { previous_seq: 0 });
  seal(db, sealing, "est-a", "perimeter", 1, Buffer.from("perimeter-secret-marker-7c1f"));
  appendAudit(db, "sealed", { estate_id: "est-a", name: "perimeter", version: 1 });
  return { db, sealing };
}

describe("backup and restore (ADR-0165 D5a, D5c, D5d) - local rehearsal; the live one is the deployer's", () => {
  it("restores onto a fresh path with the audit chain whole, sealed rows still sealed, and the chain continuing", () => {
    const { db, sealing } = seeded();
    const bk = key();
    const target = new LocalTarget(join(t.dir, "store"));
    const objectKey = backup(db, bk, target, 1);
    const head = verifyAudit(db);
    db.close();
    expect(objectKey).toBe(backupKey(1, 2));
    const fresh = join(t.dir, "fresh.sqlite");
    expect(restore(target, objectKey, bk, fresh)).toEqual(head);
    const restored = openStore(fresh);
    expect(unseal(restored, sealing, "est-a", "perimeter", 1).toString()).toBe("perimeter-secret-marker-7c1f");
    const next = appendAudit(restored, "restore", { from: objectKey });
    expect(next.prev_hash).toBe(head.hash);
    expect(verifyAudit(restored).seq).toBe(3);
    restored.close();
  });

  it("the backup holds no plain value and not the sealing key", () => {
    const { db, sealing } = seeded();
    const target = new LocalTarget(join(t.dir, "store"));
    const objectKey = backup(db, key(), target, 1);
    db.close();
    const blob = target.get(objectKey);
    expect(blob.includes(Buffer.from("perimeter-secret-marker-7c1f"))).toBe(false);
    expect(blob.includes(sealing)).toBe(false);
    expect(blob.includes(Buffer.from("audit_log"))).toBe(false); // encrypted, not a readable database
  });

  it("refuses a wrong key, an altered blob, a moved object and an occupied path", () => {
    const { db } = seeded();
    const bk = key();
    const root = join(t.dir, "store");
    const target = new LocalTarget(root);
    const objectKey = backup(db, bk, target, 1);
    db.close();
    expect(() => restore(target, objectKey, key(), join(t.dir, "a.sqlite"))).toThrow();
    const path = join(root, objectKey);
    const blob = readFileSync(path);
    blob[blob.length - 1] ^= 1;
    const altered = backupKey(1, 3);
    target.put(altered, blob);
    expect(() => restore(target, altered, bk, join(t.dir, "b.sqlite"))).toThrow();
    const moved = backupKey(2, 2);
    target.put(moved, readFileSync(path));
    expect(() => restore(target, moved, bk, join(t.dir, "c.sqlite"))).toThrow(); // key is bound into the data
    writeFileSync(join(t.dir, "d.sqlite"), "x");
    expect(() => restore(target, objectKey, bk, join(t.dir, "d.sqlite"))).toThrow(/fresh path/);
  });

  it("an object is written once: a second write to the same key is refused", () => {
    const { db } = seeded();
    const target = new LocalTarget(join(t.dir, "store"));
    backup(db, key(), target, 1);
    expect(() => backup(db, key(), target, 1)).toThrow();
    db.close();
  });
});
