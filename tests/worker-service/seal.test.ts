import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../worker-service/src/store";
import { parseKey, seal, unseal } from "../../worker-service/src/seal";
import { key, tempDir } from "./helpers";

let t: ReturnType<typeof tempDir>;
beforeEach(() => { t = tempDir(); });
afterEach(() => t.cleanup());

describe("sealed secrets (ADR-0165 D6)", () => {
  it("a sealed row opens with the worker key and cannot be read without it", () => {
    const path = join(t.dir, "w.sqlite");
    const db = openStore(path);
    const k = key();
    const value = Buffer.from("perimeter-secret-marker-7c1f");
    seal(db, k, "est-a", "perimeter", 1, value);
    expect(unseal(db, k, "est-a", "perimeter", 1).equals(value)).toBe(true);
    expect(() => unseal(db, key(), "est-a", "perimeter", 1)).toThrow();
    db.close();
    expect(readFileSync(path).includes(value)).toBe(false); // not in the file
  });

  it("a row moved to another estate or name does not open", () => {
    const db = openStore(join(t.dir, "w.sqlite"));
    const k = key();
    seal(db, k, "est-a", "perimeter", 1, Buffer.from("v"));
    db.exec("INSERT INTO sealed_secrets SELECT 'est-b', name, version, nonce, ciphertext, tag, created_at FROM sealed_secrets");
    expect(() => unseal(db, k, "est-b", "perimeter", 1)).toThrow();
    db.close();
  });

  it("the key must be 32 bytes in canonical base64", () => {
    expect(() => parseKey("K", undefined)).toThrow(/32 bytes/);
    expect(() => parseKey("K", Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    expect(parseKey("K", Buffer.alloc(32, 1).toString("base64")).length).toBe(32);
  });
});
