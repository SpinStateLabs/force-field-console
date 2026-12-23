// The accepted record of an account: what is taken in, what is refused (and changes nothing), and what it says later.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freshStore, type MemStore } from "./helpers";
import { ACTIVE, STANDBY, WINDOW, record, stubFeed, testConfig, testKey } from "./entitlement-helpers";
import { MAX_GRANT_WINDOW_CEILING, SKEW_CEILING, TEST_VECTOR_KEYS, acceptRecord, entitlementConfig, entitlementKey, parseEntitlementConfig, readStanding, recordFeed, refreshRecords, setRecordFeedForTesting } from "../src/lib/entitlement-store";
import { setStoreForTesting } from "../src/lib/store";
import { createUser } from "../src/lib/users";

const cfg = parseEntitlementConfig(testConfig())!;
const ORG = "org-1";
const NOW = new Date("2030-01-01T00:00:00Z");
const AT = NOW.getTime() / 1000;
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const give = (over: Record<string, unknown> = {}, key = ACTIVE, at = NOW) => acceptRecord(cfg, ORG, record(ORG, over, key, at), at);
const standing = (at = NOW, c = cfg) => readStanding(c, ORG, at);

let store: MemStore;
beforeEach(() => {
  store = freshStore();
});
afterEach(() => setRecordFeedForTesting(null));

describe("standing from the accepted record", () => {
  it("no record: no tier, no estate", async () => {
    expect(await standing()).toEqual({ state: "none", tier: null, estate: false, sequence: null });
  });

  it("a current grant gives the tier and the estate its plan maps to", async () => {
    expect(await give({ sequence: 7, plan: "large" })).toEqual({ accepted: true, sequence: 7 });
    expect(await standing()).toEqual({ state: "entitled", tier: "sovereign", estate: true, sequence: 7 });
  });

  it("the standby key signs too", async () => {
    expect((await give({}, STANDBY)).accepted).toBe(true);
  });

  it("a plan without an estate, and a trial, never give an estate", async () => {
    await give({ plan: "no-estate" });
    expect(await standing()).toMatchObject({ state: "entitled", tier: "operator", estate: false });
    await give({ product: "test-addon", plan: "trial", status: "trialing" });
    expect(await standing()).toMatchObject({ state: "entitled", estate: false });
  });

  it("an unmapped plan is refused, not guessed", async () => {
    await give({ plan: "other" });
    expect(await standing()).toMatchObject({ state: "invalid", code: "unmapped_plan", tier: null, estate: false });
  });

  it("a grant past its expiry is stale", async () => {
    await give();
    expect((await standing(later(WINDOW - 1))).state).toBe("entitled");
    expect(await standing(later(WINDOW))).toMatchObject({ state: "stale", tier: null, estate: false, code: "expired" });
  });

  it.each([
    ["past_due", "dormant"], ["unpaid", "dormant"], ["paused", "dormant"], ["incomplete", "dormant"],
    ["canceled", "ended"], ["incomplete_expired", "ended"], ["hold", "hold"],
  ])("a %s record removes access (%s) and never expires", async (status, state) => {
    await give({ status });
    expect(await standing(later(10 * WINDOW))).toMatchObject({ state, tier: null, estate: false });
  });

  it("without a configuration nothing is known", async () => {
    await give();
    expect(await standing(NOW, null as any)).toMatchObject({ state: "unconfigured", tier: null, estate: false });
  });
});

describe("refused records change nothing", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["another organisation", { organisation_id: "org-2" }, "wrong_organisation"],
    ["another audience", { audience: "elsewhere" }, "wrong_audience"],
    ["a test-mode record", { mode: "test" }, "wrong_mode"],
    ["a grant longer than the window", { expires_at: AT + WINDOW + 1 }, "grant_window"],
    ["an expired grant", { issued_at: AT - 2 * WINDOW, expires_at: AT - WINDOW }, "expired"],
  ])("%s", async (_n, over, code) => {
    expect(await give(over)).toEqual({ accepted: false, code });
    expect((await standing()).state).toBe("none");
  });

  it("a key that is not pinned", async () => {
    expect(await give({}, testKey())).toEqual({ accepted: false, code: "unknown_key" });
  });

  it("a lower or equal sequence, and an older issue time, never roll the account back", async () => {
    const hold = record(ORG, { sequence: 10, status: "hold" }, ACTIVE, NOW);
    expect((await acceptRecord(cfg, ORG, hold, NOW)).accepted).toBe(true);
    expect(await give({ sequence: 9 })).toEqual({ accepted: false, code: "lower_sequence" });
    expect(await give({ sequence: 10 })).toEqual({ accepted: false, code: "equal_sequence_different_body" });
    expect(await acceptRecord(cfg, ORG, hold, NOW)).toEqual({ accepted: false, code: "equal_sequence" });
    expect(await give({ sequence: 11, issued_at: AT - 1, expires_at: AT + 100 })).toEqual({ accepted: false, code: "issue_time_older" });
    expect(await standing()).toMatchObject({ state: "hold", sequence: 10 });
  });

  it("a write that loses the compare-and-set is re-checked against what won", async () => {
    await give({ sequence: 1 });
    const newer = record(ORG, { sequence: 5, status: "hold" }, ACTIVE, NOW);
    const real = store.setJSONIfMatch.bind(store);
    let raced = false;
    store.setJSONIfMatch = async (key, value, etag) => {
      if (!raced) {
        raced = true;
        await acceptRecord(cfg, ORG, newer, NOW); // another instance gets in first
      }
      return real(key, value, etag);
    };
    expect(await give({ sequence: 3 })).toEqual({ accepted: false, code: "lower_sequence" });
    expect(await standing()).toMatchObject({ state: "hold", sequence: 5 });
  });

  it("a storage write that is not confirmed throws", async () => {
    setStoreForTesting({ getWithEtag: async () => null, setJSONIfNew: async () => { throw new Error("unconfirmed"); } } as any);
    await expect(give()).rejects.toThrow("unconfirmed");
  });
});

describe("the stored copy is not trusted", () => {
  it("an edited or swapped record grants nothing", async () => {
    await give({ sequence: 3, status: "hold" });
    const key = entitlementKey(cfg, ORG);
    const stored = await store.get(key);
    await store.setJSON(key, { ...stored, wire: stored.wire.replace('"hold"', '"comp"') });
    expect((await standing()).state).toBe("invalid");
    // An older, genuinely signed grant put back under the newer watermark.
    await store.setJSON(key, { ...stored, wire: record(ORG, { sequence: 2 }, ACTIVE, NOW).toString() });
    expect(await standing()).toMatchObject({ state: "invalid", code: "watermark_mismatch" });
  });

  it("a store marked restored (a new epoch) refuses until a pull brings the record back", async () => {
    const wire = record(ORG, { sequence: 4 }, ACTIVE, NOW);
    await acceptRecord(cfg, ORG, wire, NOW);
    const next = parseEntitlementConfig(testConfig({ store_epoch: "2" }))!;
    expect((await standing(NOW, next)).state).toBe("restored");
    expect(await acceptRecord(next, ORG, record(ORG, { sequence: 3 }, ACTIVE, NOW), NOW)).toEqual({ accepted: false, code: "lower_sequence" });
    expect((await standing(NOW, next)).state).toBe("restored");
    expect(await acceptRecord(next, ORG, wire, NOW)).toEqual({ accepted: true, sequence: 4 });
    expect((await standing(NOW, next)).state).toBe("entitled");
  });
});

describe("configuration", () => {
  it.each<[string, string | undefined]>([
    ["unset", undefined], ["not JSON", "{"], ["a placeholder", testConfig({ max_grant_window: "[placeholder]" })],
    ["one key", testConfig({ public_keys: [ACTIVE.hex] })], ["the same key twice", testConfig({ public_keys: [ACTIVE.hex, ACTIVE.hex] })],
    ["an unknown field", testConfig({ standalone: true })], ["a window above the ceiling", testConfig({ max_grant_window: 7201 })], ["a skew above the ceiling", testConfig({ skew: 601 })],
    ["a ceiling of its own", testConfig({ ceiling: 100000 })], ["a skew ceiling of its own", testConfig({ skew_ceiling: 100000 })],
    ["a bad plan rule", testConfig({ plans: { "p/q": { tier: "gold", estate: true } } })], ["no epoch", testConfig({ store_epoch: "" })],
  ])("%s gives no configuration", (_n, raw) => {
    expect(parseEntitlementConfig(raw)).toBeNull();
  });

  it("accepts the time limits at their ceilings", () => {
    expect(parseEntitlementConfig(testConfig({ max_grant_window: MAX_GRANT_WINDOW_CEILING, skew: SKEW_CEILING }))).not.toBeNull();
  });

  it("refuses the test vectors' public keys, and lists every one of them", () => {
    const dir = fileURLToPath(new URL("./vectors/entitlement/", import.meta.url));
    const published = new Set<string>();
    for (const f of readdirSync(dir).filter((f) => /^\d/.test(f))) {
      for (const k of Object.values<string>(JSON.parse(readFileSync(join(dir, f), "utf8")).keys)) published.add(k);
    }
    expect([...published].sort()).toEqual([...TEST_VECTOR_KEYS].sort());
    for (const k of published) {
      expect(parseEntitlementConfig(testConfig({ public_keys: [ACTIVE.hex, k] }))).toBeNull();
      expect(parseEntitlementConfig(testConfig({ public_keys: [k, STANDBY.hex] }))).toBeNull();
    }
  });

  it.each<[string, string, string | undefined, string | undefined, boolean]>([
    ["test mode with a live key", "test", "sk_live_x", undefined, false],
    ["test mode with a restricted live key", "test", "rk_live_x", undefined, false],
    ["test mode in production", "test", "sk_test_x", "production", false],
    ["test mode in production without a key", "test", undefined, "production", false],
    ["test mode with a test key on a preview", "test", "sk_test_x", "deploy-preview", true],
    ["live mode with a live key in production", "live", "sk_live_x", "production", true],
  ])("%s", (_n, mode, key, context, usable) => {
    const before = { key: process.env.STRIPE_SECRET_KEY, context: process.env.CONTEXT, cfg: process.env.ENTITLEMENT_CONFIG };
    const set = (name: string, v: string | undefined) => (v === undefined ? delete process.env[name] : (process.env[name] = v));
    try {
      set("STRIPE_SECRET_KEY", key);
      set("CONTEXT", context);
      set("ENTITLEMENT_CONFIG", testConfig({ mode }));
      expect(entitlementConfig() !== null).toBe(usable);
    } finally {
      set("STRIPE_SECRET_KEY", before.key);
      set("CONTEXT", before.context);
      set("ENTITLEMENT_CONFIG", before.cfg);
    }
  });

  it("there is no feed unless a test installs one", () => {
    expect(recordFeed()).toBeNull();
  });
});

describe("refresh from the feed", () => {
  it("accepts records for accounts here and counts the rest", async () => {
    const u = await createUser("feed@example.com", "sufficiently-long-pass");
    const feed = stubFeed();
    feed.push(record(u.id, {}, ACTIVE, NOW), record("nobody", {}, ACTIVE, NOW), Buffer.from("junk"), record(u.id, { sequence: 1 }, ACTIVE, NOW));
    expect(await refreshRecords(cfg, recordFeed()!, NOW)).toEqual({ accepted: 1, refused: { unknown_organisation: 1, schema: 1, lower_sequence: 1 } });
    expect((await readStanding(cfg, u.id, NOW)).state).toBe("entitled");
  });
});
