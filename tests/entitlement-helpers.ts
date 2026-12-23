// Test records: keys made inside the test run, a signer, the configuration that pins them, and an in-memory feed.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { DOMAIN_PREFIX, canonicalJson } from "../src/lib/entitlement";
import { keyId, setRecordFeedForTesting } from "../src/lib/entitlement-store";

export type TestKey = { hex: string; id: string; private: KeyObject };

export function testKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const hex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { hex, id: keyId(hex), private: privateKey };
}

export const ACTIVE = testKey();
export const STANDBY = testKey();
export const WINDOW = 3600;

export function testConfig(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pins_version: 1, schema_version: 2, audience: "console", mode: "live",
    max_grant_window: WINDOW, ceiling: 7200, skew: 60, skew_ceiling: 600,
    products: ["test-product", "test-addon"], trial_products: ["test-addon"],
    public_keys: [ACTIVE.hex, STANDBY.hex],
    plans: {
      "test-product/small": { tier: "operator", estate: true },
      "test-product/large": { tier: "sovereign", estate: true },
      "test-product/no-estate": { tier: "operator", estate: false },
      "test-addon/trial": { tier: "operator", estate: true },
    },
    store_epoch: "1",
    ...over,
  });
}

let sequence = 0;
const GRANTING = new Set(["active", "comp", "trialing"]);

/** A signed wire record for `org`. By default a current grant of the small plan, with the next sequence number. */
export function record(org: string, over: Record<string, unknown> = {}, key: TestKey = ACTIVE, now: Date = new Date()): Buffer {
  const at = Math.floor(now.getTime() / 1000);
  const status = (over.status as string) ?? "active";
  const body = {
    schema_version: 2, organisation_id: org, audience: "console", product: "test-product", plan: "small", seats: 1,
    meters: {}, feature_flags: {}, status, term: { start: at - 100, end: null }, mode: "live",
    sequence: ++sequence, issued_at: at, expires_at: GRANTING.has(status) ? at + WINDOW : null, key_id: key.id,
    source: status === "hold" || status === "comp" ? "operator" : "stripe",
    ...over,
  };
  const signature = sign(null, Buffer.from(DOMAIN_PREFIX + canonicalJson(body)), key.private).toString("base64url");
  return Buffer.from(canonicalJson({ record: body, signature }));
}

/** An in-memory feed: what is pushed is delivered by the next pull. */
export function stubFeed() {
  let queue: Buffer[] = [];
  setRecordFeedForTesting({
    pull: async () => {
      const out = queue;
      queue = [];
      return out;
    },
  });
  return { push: (...wires: Buffer[]) => void queue.push(...wires) };
}
