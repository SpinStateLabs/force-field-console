// The record checks of C1 section 3 that the intake tests do not reach, on generated records, so they are tested even
// where the C1 vectors are absent (record-vectors.test.ts).
import { describe, expect, it } from "vitest";
import { RecordError, verifyRecord } from "../../../worker-service/src/intake/record.ts";
import { AUD, NOW, ORG, config, wire } from "./helpers.ts";

const pins = config().pins!;
function code(text: string, over: Record<string, unknown> = {}): string | null {
  try {
    verifyRecord(Buffer.from(text), {
      keys: pins.keys, audience: AUD, organisationId: ORG, mode: "live", nowS: NOW, maxGrantWindowS: 3600, skewS: 60,
      audiences: new Map([[AUD, { products: pins.products, standalone: false, trialProducts: new Set<string>() }]]),
      schemaVersion: 2, store: null, freshPull: true, ...over,
    });
    return null;
  } catch (err) {
    if (err instanceof RecordError) return err.code;
    throw err;
  }
}

describe("record checks", () => {
  it("the fixture record verifies", () => expect(code(wire())).toBeNull());
  it.each([
    ["non_canonical", `${wire()}\n`],
    ["schema", wire().replace('"seats":1', '"seats":1,"seats":1')],
    ["schema", wire().replace('"seats":1', '"seats":1.0')],
    ["schema", wire().replace(/}$/, ',"extra":1}')],
    ["unknown_field", wire({ note: "x" })],
    ["forbidden_field", wire({ feature_flags: { admin: true } })],
    ["unknown_name", wire({ meters: { other: 1 } })],
    ["schema", wire({ source: "dispute", status: "hold", expires_at: null })],
    ["issued_in_future", wire({ issued_at: NOW + 61 })],
    ["grant_window", wire({ expires_at: NOW + 3501 })],
    ["expires_after_term", wire({ term: { start: NOW - 1000, end: NOW + 10 } })],
    ["grant_rule", wire({ status: "canceled" })],
  ])("%s", (expected, text) => expect(code(text)).toBe(expected));
  it("a record above the pinned schema_version", () => {
    expect(code(wire({ schema_version: 2 }), { schemaVersion: 1 })).toBe("schema_version_unpinned");
  });
});
