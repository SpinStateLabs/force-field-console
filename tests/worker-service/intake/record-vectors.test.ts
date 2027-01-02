// Conformance of the worker's record verifier with the C1 vectors (C1 sections 3 and 4; vector_version 5). The vector
// files are not vendored in this repository. They are read from ../../../worker-service/contracts/c1-vectors when that
// directory exists, else from the directory named by FF_C1_VECTORS_DIR; without either this file is skipped. The pin
// below is checked against whatever is read, so a different or edited set fails.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecordError, verifyRecord } from "../../../worker-service/src/intake/record.ts";
import { readVectors, StubFeed } from "./stub-feed.ts";

export const INDEX_SHA256 = "8d35dbe113066a5433fe9eb3237fb76a50f3e660557109e97f73b339d43c2028";
const vendored = join(__dirname, "../../../worker-service/contracts/c1-vectors");
const dir = existsSync(vendored) ? vendored : process.env.FF_C1_VECTORS_DIR;
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe.skipIf(!dir)("C1 vectors through the stub feed", () => {
  const all = dir ? readVectors(dir) : [];

  it("the set matches its pin", () => {
    expect(sha(join(dir!, "index.json"))).toBe(INDEX_SHA256);
    const index = JSON.parse(readFileSync(join(dir!, "index.json"), "utf8")) as { files: Record<string, string> };
    expect(all.map((v) => v.file)).toEqual(Object.keys(index.files).sort());
    for (const { file } of all) expect(sha(join(dir!, file))).toBe(index.files[file]);
    expect(all).toHaveLength(39);
  });

  it.each(all.map((v) => [v.file, v.vector] as const))("%s", async (_file, v) => {
    const feed = new StubFeed();
    feed.set(v.context.organisation_id, v.wire_text);
    const wire = (await feed.pull(v.context.organisation_id, v.context.audience))!;
    const x = v.context;
    let code: string | null = null;
    try {
      verifyRecord(wire, {
        keys: new Map(Object.entries(v.keys).map(([id, hex]) => [id, Buffer.from(hex, "hex")])),
        audiences: new Map(Object.entries(x.audiences).map(([a, p]) => [a, {
          products: new Set(p.products), standalone: p.standalone, trialProducts: new Set(p.trial_products),
        }])),
        audience: x.audience, organisationId: x.organisation_id, mode: x.mode, nowS: x.now,
        maxGrantWindowS: x.max_grant_window, skewS: x.skew, schemaVersion: x.pins_schema_version,
        store: x.store, freshPull: x.fresh_pull,
      });
    } catch (err) {
      if (!(err instanceof RecordError)) throw err;
      code = err.code;
    }
    expect(code).toBe(v.expect.code);
  });
});
