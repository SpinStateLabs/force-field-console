import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "../../../worker-service/src/db.ts";
import { openStore } from "../../../worker-service/src/store.ts";
import { loadEstate, putEstate, writeTransition } from "../../../worker-service/src/lifetime/index.ts";
import { NOW, base } from "./helpers";

// C-W4-18: a record without a profile is refused at every read and write of the worker's lifetime store.
describe("lifetime store: profile required", () => {
  let dir: string; let db: DatabaseSync;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "profile-")); db = openStore(join(dir, "w.db")); });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const without = () => { const e: any = base(); delete e.profile; return e; };
  const at = new Date(NOW * 1000);

  it.each([["missing", without], ["empty", () => base({ profile: "" })]])("put refuses a %s profile and writes nothing", (_n, make) => {
    expect(() => putEstate(db, make(), at)).toThrow(/without a profile/);
    expect(db.prepare("SELECT count(*) AS n FROM estate_lifetime").get()?.n).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM audit_log").get()?.n).toBe(0);
  });

  it("a transition cannot drop the profile", () => {
    putEstate(db, base(), at);
    const prev = loadEstate(db, base().estate_id)!;
    const d = { prev, next: prev, effects: [], alerts: [], row: null };
    expect(() => writeTransition(db, d, { ...prev, profile: "" }, { event: "x" }, at)).toThrow(/without a profile/);
    expect(loadEstate(db, prev.estate_id)).toEqual(prev);
  });

  it.each([["missing", without], ["empty", () => base({ profile: "" })]])("load refuses a stored record with a %s profile", (_n, make) => {
    const e = make();
    db.prepare("INSERT INTO estate_lifetime (estate_id, body, updated_at) VALUES (?, ?, ?)").run(e.estate_id, JSON.stringify(e), at.toISOString());
    expect(() => loadEstate(db, e.estate_id)).toThrow(/not a valid lifetime record/);
  });
});
