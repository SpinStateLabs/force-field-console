import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../worker-service/src/store";
import { appendAudit, verifyAudit } from "../../worker-service/src/audit";
import { seal, unseal } from "../../worker-service/src/seal";
import { backup, backupKey, LocalTarget, restore } from "../../worker-service/src/backup";
import { DatabaseSync } from "../../worker-service/src/db";
import { key, tempDir } from "./helpers";

let t: ReturnType<typeof tempDir>;
beforeEach(() => { t = tempDir(); });
afterEach(() => t.cleanup());

function seeded() {
  const db = openStore(join(t.dir, "w.sqlite"));
  const sealing = key();
  appendAudit(db, "start", { previous_seq: 0 });
  seal(db, sealing, "est-a", "perimeter", 1, Buffer.from("perimeter-secret-marker-7c1f")); // writes audit row 2
  return { db, sealing };
}

describe("backup and restore (ADR-0165 D5a, D5c, D5d) - local rehearsal; the live one is the deployer's", () => {
  it("restores onto a fresh path with the audit chain whole, sealed rows still sealed, and the chain continuing", () => {
    const { db, sealing } = seeded();
    const bk = key();
    const target = new LocalTarget(join(t.dir, "store"));
    const objectKey = backup(db, bk, target, 1, t.dir);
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
    const objectKey = backup(db, key(), target, 1, t.dir);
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
    const objectKey = backup(db, bk, target, 1, t.dir);
    db.close();
    expect(() => restore(target, objectKey, key(), join(t.dir, "a.sqlite"))).toThrow();
    const path = join(root, objectKey);
    const blob = readFileSync(path);
    blob[blob.length - 1] ^= 1;
    const other = new LocalTarget(join(t.dir, "other"));
    other.put(objectKey, blob); // the same key: only the authentication tag can refuse it
    expect(() => restore(other, objectKey, bk, join(t.dir, "b.sqlite"))).toThrow(/authenticate/);
    expect(existsSync(join(t.dir, "b.sqlite"))).toBe(false);
    const short = new LocalTarget(join(t.dir, "short"));
    short.put(objectKey, readFileSync(path).subarray(0, 8 + 12 + 8)); // cut inside the tag
    expect(() => restore(short, objectKey, bk, join(t.dir, "s.sqlite"))).toThrow(/not a worker backup/);
    const moved = backupKey(2, 2);
    target.put(moved, readFileSync(path));
    expect(() => restore(target, moved, bk, join(t.dir, "c.sqlite"))).toThrow(); // key is bound into the data
    writeFileSync(join(t.dir, "d.sqlite"), "x");
    expect(() => restore(target, objectKey, bk, join(t.dir, "d.sqlite"))).toThrow(/fresh path/);
  });

  it("an object is written once: a second write to the same key is refused", () => {
    const { db } = seeded();
    const target = new LocalTarget(join(t.dir, "store"));
    backup(db, key(), target, 1, t.dir);
    expect(() => backup(db, key(), target, 1, t.dir)).toThrow();
    db.close();
  });

  it("a restore refused by the chain check leaves nothing behind, and a retry can use the same path", () => {
    const { db } = seeded();
    const bk = key();
    const target = new LocalTarget(join(t.dir, "store"));
    const objectKey = backup(db, bk, target, 1, t.dir);
    db.close();
    const raw = new DatabaseSync(join(t.dir, "w.sqlite"));
    raw.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET body = '{}' WHERE seq = 1");
    raw.close();
    const bad = new LocalTarget(join(t.dir, "bad"));
    const db2 = new DatabaseSync(join(t.dir, "w.sqlite"));
    const badKey = backup(db2, bk, bad, 1, t.dir);
    db2.close();
    const fresh = join(t.dir, "fresh.sqlite");
    expect(() => restore(bad, badKey, bk, fresh)).toThrow(/audit hash wrong/);
    expect(readdirSync(t.dir).filter((n) => n.startsWith("fresh.sqlite"))).toEqual([]);
    expect(restore(target, objectKey, bk, fresh).seq).toBe(2);
  });

  it("the plain snapshot is made in the given folder on the store's volume and removed", () => {
    const { db } = seeded();
    backup(db, key(), new LocalTarget(join(t.dir, "store")), 1, t.dir);
    db.close();
    expect(readdirSync(t.dir).filter((n) => n.startsWith(".ffew-bk-"))).toEqual([]);
  });

  it("a seal alone moves the store sequence, so the next backup gets a new key", () => {
    const { db, sealing } = seeded();
    const target = new LocalTarget(join(t.dir, "store"));
    const first = backup(db, key(), target, 1, t.dir);
    seal(db, sealing, "est-a", "perimeter", 2, Buffer.from("v2"));
    const second = backup(db, key(), target, 1, t.dir);
    expect(second).not.toBe(first);
    db.close();
  });
});

describe("the backup target offers no delete (ADR-0165 D5c, PR 68 review NIT)", () => {
  it("LocalTarget has no method that removes or overwrites an object", () => {
    const methods = Object.getOwnPropertyNames(LocalTarget.prototype).filter((m) => m !== "constructor").sort();
    expect(methods).toEqual(["exists", "get", "list", "put"]);
  });
});
