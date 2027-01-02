// The shared entitlement-record test vectors, run through the Console's verifier. The files are copies of the
// published set (version 5), unchanged; index.json lists their hashes. Their keys are test keys and sign nothing real.
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { RecordError, canonicalJson, stillValid, verifyRecord, type VerifyArgs } from "../src/lib/entitlement";

const DIR = fileURLToPath(new URL("./vectors/entitlement/", import.meta.url));
const raw = (f: string) => readFileSync(join(DIR, f));
const json = (f: string) => JSON.parse(raw(f).toString("utf8"));
const sha = (f: string) => createHash("sha256").update(raw(f)).digest("hex");
const INDEX_SHA256 = "8d35dbe113066a5433fe9eb3237fb76a50f3e660557109e97f73b339d43c2028";
const index = json("index.json");
const files = Object.keys(index.files).sort();

describe("vendored vectors are the published files", () => {
  it("index.json is the pinned one and lists every vector with its hash", () => {
    expect(sha("index.json")).toBe(INDEX_SHA256);
    expect(index.vector_version).toBe(5);
    expect(files).toHaveLength(39);
    expect(readdirSync(DIR).sort()).toEqual([...files, "index.json", "policy.json"].sort());
    for (const f of files) expect([f, sha(f)]).toEqual([f, index.files[f]]);
    expect(sha("policy.json")).toBe(index.policy_sha256);
  });
});

describe("entitlement vectors", () => {
  it.each(files)("%s", (file) => {
    const v = json(file);
    const c = v.context;
    const args: VerifyArgs = {
      keys: v.keys,
      pins: { schema_version: c.pins_schema_version, max_grant_window: c.max_grant_window, skew: c.skew, audiences: c.audiences },
      audience: c.audience,
      organisation_id: c.organisation_id,
      mode: c.mode,
      now: c.now,
      store: c.store,
      fresh_pull: c.fresh_pull,
    };
    let code: string | null = null;
    let accepted: ReturnType<typeof verifyRecord> | null = null;
    try {
      accepted = verifyRecord(Buffer.from(v.wire_text, "utf8"), args);
    } catch (e) {
      if (!(e instanceof RecordError)) throw e;
      code = e.code;
    }
    expect({ accept: accepted !== null, code }).toEqual({ accept: v.expect.accept, code: v.expect.code });
    if (accepted) expect(canonicalJson(accepted.body)).toBe(v.canonical_record);
    if (v.keep_stored) expect(stillValid(v.keep_stored.body, v.keep_stored.now)).toBe(v.keep_stored.still_valid);
  });
});

describe("wire parsing refuses what a lenient parser would let through", () => {
  const v = json("01-valid.json");
  const code = (wire: string | Buffer) => {
    try {
      verifyRecord(Buffer.from(wire), { keys: v.keys, pins: { schema_version: 2, max_grant_window: 3600, skew: 60, audiences: v.context.audiences }, audience: "console", organisation_id: "org-0001", mode: "live", now: v.context.now, store: null, fresh_pull: true });
      return null;
    } catch (e) {
      return (e as RecordError).code;
    }
  };
  it.each<[string, string | Buffer]>([
    ["a byte-order mark", "\ufeff" + v.wire_text],
    ["bytes that are not UTF-8", Buffer.from([0xff, 0xfe])],
    ["a fraction", v.wire_text.replace('"seats":5', '"seats":5.0')],
    ["an exponent", v.wire_text.replace('"seats":5', '"seats":5e0')],
    ["a leading zero", v.wire_text.replace('"seats":5', '"seats":05')],
    ["NaN", v.wire_text.replace('"seats":5', '"seats":NaN')],
    ["an unsafe integer", v.wire_text.replace('"seats":5', '"seats":9007199254740993')],
    ["a duplicate key in the record", v.wire_text.replace('"seats":5', '"seats":5,"seats":5')],
    ["deep nesting", "[".repeat(10000)],
    ["trailing data", v.wire_text + "{}"],
  ])("%s", (_name, wire) => {
    expect(code(wire)).toBe("schema");
  });
  it("a trailing newline is not canonical", () => {
    expect(code(v.wire_text + "\n")).toBe("non_canonical");
  });
  it("a __proto__ key is an unknown field, not a prototype change", () => {
    expect(code(v.wire_text.replace('{"audience"', '{"__proto__":{},"audience"'))).toBe("unknown_field");
  });
});
