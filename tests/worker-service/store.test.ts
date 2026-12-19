import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "../../worker-service/src/db";
import { openStore, StoreLocked, storeSeq } from "../../worker-service/src/store";
import { appendAudit, verifyAudit, GENESIS } from "../../worker-service/src/audit";
import { tempDir } from "./helpers";

let t: ReturnType<typeof tempDir>;
beforeEach(() => { t = tempDir(); });
afterEach(() => t.cleanup());

describe("worker store (ADR-0165 D5a, D5 (c))", () => {
  it("a second writer on the same file refuses to start", () => {
    const path = join(t.dir, "w.sqlite");
    const first = openStore(path);
    expect(() => openStore(path)).toThrow(StoreLocked);
    first.close();
    openStore(path).close(); // the lock goes with the first process
  });

  it("a second OS process is refused while the first holds the store, and opens once it is closed", () => {
    const path = join(t.dir, "w.sqlite");
    const child = () => execFileSync(fileURLToPath(new URL("../../node_modules/.bin/vite-node", import.meta.url)),
      [fileURLToPath(new URL("./lock-child.ts", import.meta.url)), path], { encoding: "utf8" });
    const first = openStore(path);
    expect(child()).toMatch(/^LOCKED$/m);
    first.close();
    expect(child()).toMatch(/^OPENED$/m);
  }, 60_000);

  it("the lock holds on an existing store too, where opening writes nothing new", () => {
    const path = join(t.dir, "w.sqlite");
    openStore(path).close();
    const first = openStore(path);
    expect(() => openStore(path)).toThrow(StoreLocked);
    first.close();
  });

  it("the audit log chains from genesis and verifies", () => {
    const db = openStore(join(t.dir, "w.sqlite"));
    const a = appendAudit(db, "start", { previous_seq: 0 });
    const b = appendAudit(db, "noop", { n: 1 });
    expect(a.prev_hash).toBe(GENESIS);
    expect(b.prev_hash).toBe(a.hash);
    expect(verifyAudit(db)).toEqual({ seq: 2, hash: b.hash });
    expect(storeSeq(db)).toBe(2);
    db.close();
  });

  it("the audit log refuses UPDATE and DELETE", () => {
    const db = openStore(join(t.dir, "w.sqlite"));
    appendAudit(db, "start", {});
    expect(() => db.exec("UPDATE audit_log SET kind = 'x'")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM audit_log")).toThrow(/append-only/);
    db.close();
  });

  it("an altered row breaks verification", () => {
    const path = join(t.dir, "w.sqlite");
    const db = openStore(path);
    appendAudit(db, "start", {});
    appendAudit(db, "noop", { n: 1 });
    db.close();
    const raw = new DatabaseSync(path); // a hostile writer drops the trigger and edits a row
    raw.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET body = '{\"n\":2}' WHERE seq = 2");
    raw.close();
    const again = openStore(path);
    expect(() => verifyAudit(again)).toThrow(/hash wrong at 2/);
    again.close();
  });
});
