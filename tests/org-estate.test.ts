import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { freshStore, type MemStore } from "./helpers";
import { estateKey, listEstates } from "../src/lib/estates";
import {
  createOrgEstate, getOrgEstate, isOrganisationId, orgEstateKey, parseOrgEstate,
} from "../src/lib/org-estate";
import { countEstates, migrateEstates, type EstateMapping } from "../src/lib/estate-migration";
import { runEstateRecords, UsageError } from "../src/lib/estate-records-cli";

const fixture = JSON.parse(readFileSync(new URL("../worker-service/contracts/C4-estate-records.json", import.meta.url), "utf8"));
const fixtureRecord = (id: string) => {
  const r = { ...fixture.records.find((x: { id: string }) => x.id === id) };
  delete r.id; delete r.note;
  return r;
};
const sandbox = () => fixtureRecord("r-sandbox-running");
const individual = () => fixtureRecord("r-individual-running");

let store: MemStore;
beforeEach(() => { store = freshStore(); });

/** Every write call, so a test can show that nothing was written. */
function recording() {
  const writes: string[] = [];
  const kv = {
    get: store.get.bind(store),
    list: store.list.bind(store),
    setJSONIfNew: async (k: string, v: unknown) => { writes.push(k); return store.setJSONIfNew(k, v); },
  };
  return { kv, writes };
}

describe("organisation estate record: schema", () => {
  it("accepts every record of the vendored C4 cases, unchanged", () => {
    for (const r of fixture.records) {
      const { id: _i, note: _n, ...rec } = r;
      expect(parseOrgEstate(rec)).toEqual(rec);
    }
  });

  it.each(["sandbox", "individual", "team", "enterprise"])("accepts profile %s", (profile) => {
    const base = profile === "sandbox" ? sandbox() : individual(); // a ready Sandbox must carry its expiry
    expect(parseOrgEstate({ ...base, profile }).profile).toBe(profile);
  });

  it("drops fields that are not part of the projection", () => {
    expect(parseOrgEstate({ ...individual(), record: { sequence: 1 }, app: "x" })).toEqual(individual());
  });

  const bad: [string, Record<string, unknown>, string][] = [
    ["no profile", { profile: undefined }, "profile"],
    ["empty profile", { profile: "" }, "profile"],
    ["unknown profile", { profile: "defence-shield" }, "profile"],
    ["inherited name as profile", { profile: "constructor" }, "profile"],
    ["user id as organisation id", { organisation_id: "0b8e2f6c-1111-4222-8333-944455556666" }, "organisation_id"],
    ["no estate id", { estate_id: "" }, "estate_id"],
    ["no purchase key", { purchase_key: undefined }, "purchase_key"],
    ["no display name", { display_name: "  " }, "display_name"],
    ["no host", { host: null }, "host"],
    ["unknown state", { state: "ready" }, "state"],
    ["unknown stop reason", { state: "stopped", stop_reason: "cancelled" }, "stop_reason"],
    ["stop reason while running", { stop_reason: "expired" }, "stop_reason"],
    ["milliseconds", { ready_at: 1_800_000_000_000 }, "ready_at"],
    ["text time", { stopped_at: "2026-01-01T00:00:00Z" }, "stopped_at"],
    ["absent time", { destroy_after: undefined }, "destroy_after"],
    ["expiry on a paid profile", { expires_at: 1_801_592_000 }, "expires_at"],
    ["hold without a setter", { destroy_hold: { reason: "r", until: null } }, "destroy_hold"],
    ["hold without a reason", { destroy_hold: { set_by: "s", until: null } }, "destroy_hold"],
    ["hold with a text until", { destroy_hold: { reason: "r", set_by: "s", until: "x" } }, "destroy_hold"],
    ["dispute flag without the reason", { dispute_open: true }, "dispute_open"],
    ["export without state", { export: { built_at: null } }, "export"],
    ["tombstone list", { tombstone: [] }, "tombstone"],
    ["address as a name", { custom_address: "a.example" }, "custom_address"],
  ];
  it.each(bad)("refuses %s", (_n, over, code) => {
    expect(() => parseOrgEstate({ ...individual(), ...over })).toThrow(expect.objectContaining({ code }));
  });

  it("a Sandbox expiry is ready_at plus 30 days, exactly", () => {
    expect(parseOrgEstate(sandbox()).expires_at).toBe(1_802_592_000);
    expect(() => parseOrgEstate({ ...sandbox(), expires_at: 1_802_592_001 })).toThrow(/expires_at/);
    expect(() => parseOrgEstate({ ...sandbox(), ready_at: null })).toThrow(/expires_at/);
  });

  it("checks the organisation id's form", () => {
    for (const ok of ["org-a", "org-test0001", "org-a.b_c-d", `org-${"a".repeat(124)}`]) expect(isOrganisationId(ok)).toBe(true);
    for (const no of ["org-", "org-A", "org-a-", "org-a/b", "org-a\n", " org-a", "acme", `org-${"a".repeat(125)}`, 7, null]) {
      expect(isOrganisationId(no)).toBe(false);
    }
  });
});

describe("organisation estate record: fields together", () => {
  const stopped = () => fixtureRecord("r-individual-stopped-failed-renewal"); // stopped 1_801_000_000, destroy after + 90 d
  const lost = () => fixtureRecord("r-dispute-lost"); // destroy_after counts from lost_at, not stopped_at
  const disputed = () => ({ ...stopped(), stop_reason: "dispute", dispute_open: true, destroy_after: null });
  const cleared = { stopped_at: null, destroy_after: null };

  it.each<[string, () => Record<string, unknown>]>([
    ["a stopped estate with its reason and clock", stopped],
    ["an open dispute with no destroy clock", disputed],
    ["a lost dispute, whose clock does not start at the stop", lost],
    ["a resuming estate that still has its reason", () => ({ ...stopped(), state: "resuming", ...cleared })],
    ["a later state that keeps the clock and both notice stamps", () => ({ ...fixtureRecord("r-enterprise-held"), state: "awaiting-protected-act" })],
    ["a Sandbox not yet ready, with no expiry", () => ({ ...sandbox(), state: "provisioning", ready_at: null, expires_at: null })],
    ["a tombstone with the record's purchase key", () => ({ ...stopped(), state: "destroyed", tombstone: { purchase_key: "[fixture] pk-0003" } })],
  ])("accepts %s", (_n, record) => {
    expect(parseOrgEstate(record())).toEqual(record());
  });

  it.each<[string, () => Record<string, unknown>, string]>([
    ["stopped with no reason", () => ({ ...stopped(), stop_reason: null }), "stop_reason"],
    ["a ready Sandbox with no expiry", () => ({ ...sandbox(), expires_at: null }), "expires_at"],
    ["a tombstone with no purchase key", () => ({ ...stopped(), state: "destroyed", tombstone: {} }), "tombstone"],
    ["a tombstone with another purchase key", () => ({ ...stopped(), state: "destroyed", tombstone: { purchase_key: "other" } }), "tombstone"],
    ["running with a stop time", () => ({ ...individual(), stopped_at: 1_801_000_000 }), "stopped_at"],
    ["resuming with a stop time", () => ({ ...stopped(), state: "resuming", destroy_after: null }), "stopped_at"],
    ["running with a destroy time", () => ({ ...individual(), destroy_after: 1_808_776_000 }), "destroy_after"],
    ["resuming with a destroy time", () => ({ ...stopped(), state: "resuming", stopped_at: null }), "destroy_after"],
    ["an open dispute with a destroy clock", () => ({ ...disputed(), destroy_after: 1_808_776_000 }), "destroy_after"],
    ["resuming after a lost dispute with its clock", () => ({ ...lost(), state: "resuming", stopped_at: null }), "destroy_after"],
    ["a destroy time one second early", () => ({ ...stopped(), destroy_after: 1_808_775_999 }), "destroy_after"],
    ["a destroy time one second late", () => ({ ...stopped(), destroy_after: 1_808_776_001 }), "destroy_after"],
    ["a destroy time with no stop time", () => ({ ...stopped(), stopped_at: null }), "destroy_after"],
    ["a 14-day stamp with no destroy time", () => ({ ...disputed(), notice_t14_sent_at: 1_801_000_000 }), "notice_t14_sent_at"],
    ["a 1-day stamp with no destroy time", () => ({ ...disputed(), notice_t1_sent_at: 1_801_000_000 }), "notice_t1_sent_at"],
  ])("refuses %s", (_n, record, code) => {
    expect(() => parseOrgEstate(record())).toThrow(expect.objectContaining({ code }));
  });

  it("read, count and migrate all refuse a stored record whose fields contradict each other", async () => {
    await seed("u1");
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
    const record = await getOrgEstate("org-a");
    await store.setJSON("org_estates/org-a", { ...record, destroy_after: 1_808_776_000 });
    await expect(getOrgEstate("org-a")).rejects.toThrow(/destroy_after/);
    expect(await countEstates(store)).toMatchObject({ migrated: 0, org_records_invalid: 1, gate_met: false });
    const { kv, writes } = recording();
    expect((await migrateEstates(kv, { u1: map("org-a") }, { apply: true })).refused).toEqual({ destroy_after: 1 });
    expect(writes).toEqual([]);
  });
});

describe("organisation estate record: store", () => {
  it("writes under the organisation id and reads it back", async () => {
    expect(await createOrgEstate(individual())).toBe(true);
    expect((await store.list({ prefix: "" })).blobs.map((b) => b.key)).toEqual(["org_estates/org-test0003"]);
    expect(await getOrgEstate("org-test0003")).toEqual(individual());
    expect(await getOrgEstate("org-none")).toBeNull();
  });

  it("never overwrites", async () => {
    await createOrgEstate(individual());
    expect(await createOrgEstate({ ...individual(), display_name: "Other" })).toBe(false);
    expect((await getOrgEstate("org-test0003"))!.display_name).toBe("Test Individual");
  });

  it("refuses a record without a profile on write and on read", async () => {
    const { profile: _p, ...without } = individual();
    await expect(createOrgEstate(without)).rejects.toThrow(/profile/);
    expect((await store.list({ prefix: "" })).blobs).toEqual([]);
    await store.setJSON("org_estates/org-test0003", without);
    await expect(getOrgEstate("org-test0003")).rejects.toThrow(/profile/);
  });

  it("refuses a record filed under another organisation, and a bad id", async () => {
    await store.setJSON("org_estates/org-other", individual());
    await expect(getOrgEstate("org-other")).rejects.toThrow(/organisation_id_mismatch/);
    await expect(getOrgEstate("../users/x")).rejects.toThrow(/organisation_id/);
  });

  it("an organisation key can never be a legacy user key, even for the same text", async () => {
    await store.setJSON(estateKey("org-test0003"), { user_id: "org-test0003" });
    expect(orgEstateKey("org-test0003")).not.toBe(estateKey("org-test0003"));
    expect(await getOrgEstate("org-test0003")).toBeNull();
    expect(await createOrgEstate(individual())).toBe(true);
    expect(await listEstates()).toEqual([{ user_id: "org-test0003" }]); // the legacy lister does not see the new record
  });
});

const legacy = (userId: string, over: Record<string, unknown> = {}) => ({
  user_id: userId, app: "ff-est-0000000" + userId.slice(-1), status: "ready", ready_at: "2027-01-15T08:00:00.000Z", ...over,
});
const map = (org: string, over: Record<string, unknown> = {}): EstateMapping[string] => ({
  organisation_id: org, estate_id: "est-" + org, profile: "individual", display_name: "Name", ...over,
});
async function seed(userId = "u1", over: Record<string, unknown> = {}) {
  await store.setJSON("users/" + userId, { id: userId });
  await store.setJSON("estates/" + userId, legacy(userId, over));
}
const NOW = new Date("2027-02-01T00:00:00.000Z");
/** An organisation record that matches the seeded legacy estate u1. */
const matching = () => ({ ...individual(), host: "ff-est-00000001.fly.dev", ready_at: 1_800_000_000 });

describe("count", () => {
  it("is all zeros with the gate met on an empty store", async () => {
    expect(await countEstates(store)).toEqual({
      accounts: 0, legacy_records: 0, legacy_by_status: {}, released_copies: 0, org_records: 0, org_records_invalid: 0,
      unreadable_audit_rows: 0, migrated: 0, not_migrated: 0, drift: {}, duplicate_estate_ids: 0, duplicate_hosts: 0,
      legacy_keys_audited_twice: 0, unaudited_org_records: 0, orphan_audit_rows: 0, gate_met: true,
    });
  });

  it("counts by status, released copies and unreadable records, with no identifiers in the output", async () => {
    await seed("u1");
    await seed("u2", { status: "suspended" });
    await seed("u3", { status: "somebody@example.test" });
    store.setRaw("estates/u4", "{nope");
    await store.setJSON("released_estates/u5/x", { user_id: "u5" });
    const counts = await countEstates(store);
    expect(counts).toMatchObject({
      accounts: 3, legacy_records: 4, legacy_by_status: { ready: 1, suspended: 1, unreadable: 2 }, released_copies: 1,
      not_migrated: 4, gate_met: false,
    });
    expect(JSON.stringify(counts)).not.toMatch(/u[1-5]|example|ff-est/);
  });

  it("does not count a record as migrated without both a valid record and its audit row", async () => {
    await seed("u1");
    await createOrgEstate(matching());
    expect(await countEstates(store)).toMatchObject({ migrated: 0, gate_met: false });
    await store.setJSON("org_estate_audit/org-test0003", { from_key: "estates/u1", organisation_id: "org-test0003" });
    expect(await countEstates(store)).toMatchObject({ migrated: 1, gate_met: true });
    await store.setJSON("org_estates/org-test0003", { ...matching(), profile: undefined });
    expect(await countEstates(store)).toMatchObject({ migrated: 0, org_records_invalid: 1, gate_met: false });
  });
});

describe("count: audit rows", () => {
  it("an audit row filed under another organisation's key does not count", async () => {
    await seed("u1");
    await createOrgEstate(matching());
    await store.setJSON("org_estate_audit/org-other", { from_key: "estates/u1", organisation_id: "org-test0003" });
    expect(await countEstates(store)).toMatchObject({ migrated: 0, not_migrated: 1, gate_met: false });
  });
});

describe("count: drift since migration", () => {
  const migrate = async () => {
    await seed("u1");
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
  };

  it("a health tick rewrite is not drift", async () => {
    await migrate();
    await store.setJSON("estates/u1", legacy("u1", { health: { ok: true, checked_at: "x", note: "n" }, updated_at: "y" }));
    expect(await countEstates(store)).toMatchObject({ migrated: 1, drift: {}, gate_met: true });
  });

  it.each<[string, Record<string, unknown>]>([
    ["not_ready", { status: "suspended" }],
    ["suspend_pending", { suspend_pending: { reason: "r" } }],
    ["resume_pending", { resume_pending: { since: "x" } }],
    ["test_hold", { test_hold: true }],
    ["app_changed", { app: "ff-est-ffffffff" }],
    ["ready_at_changed", { ready_at: "2027-01-15T08:00:01.000Z" }],
    ["ready_at_changed", { ready_at: null }],
    ["user_mismatch", { user_id: "u9" }],
  ])("reports %s and does not count the record", async (reason, over) => {
    await migrate();
    await store.setJSON("estates/u1", legacy("u1", over));
    expect(await countEstates(store)).toMatchObject({ migrated: 0, not_migrated: 1, drift: { [reason]: 1 }, gate_met: false });
  });

  it("reports a legacy record that is gone, though none is left to migrate", async () => {
    await migrate();
    await store.delete("estates/u1");
    expect(await countEstates(store)).toMatchObject({ legacy_records: 0, drift: { legacy_missing: 1 }, gate_met: false });
  });

  it.each(["{nope", "7"])("reports a legacy record that reads as %s", async (raw) => {
    await migrate();
    store.setRaw("estates/u1", raw);
    expect(await countEstates(store)).toMatchObject({ migrated: 0, drift: { unreadable: 1 }, gate_met: false });
  });
});

/** A second complete migration (legacy u2, its organisation record and audit row), then changed by `over`. */
async function secondAudited(over: Record<string, unknown>, app = "ff-est-00000002") {
  await seed("u2", { app });
  await store.setJSON("org_estates/org-test0003", { ...matching(), estate_id: "est-second", host: app + ".fly.dev", ...over });
  await store.setJSON("org_estate_audit/org-test0003", { from_key: "estates/u2", organisation_id: "org-test0003" });
}
async function firstMigrated() {
  await seed("u1");
  await migrateEstates(store, { u1: map("org-a", { estate_id: "est-first" }) }, { apply: true });
}

describe("count: shared estate id and host", () => {
  it("two complete migrations with nothing shared meet the gate", async () => {
    await firstMigrated();
    await secondAudited({});
    expect(await countEstates(store)).toMatchObject({ migrated: 2, duplicate_estate_ids: 0, duplicate_hosts: 0, gate_met: true });
  });

  it("an estate id shared by two otherwise complete records fails the gate", async () => {
    await firstMigrated();
    await secondAudited({ estate_id: "est-first" });
    expect(await countEstates(store)).toMatchObject({ migrated: 2, duplicate_estate_ids: 1, duplicate_hosts: 0, gate_met: false });
  });

  it("a host shared by two otherwise complete records fails the gate", async () => {
    await firstMigrated();
    await secondAudited({}, "ff-est-00000001");
    expect(await countEstates(store)).toMatchObject({ migrated: 2, duplicate_estate_ids: 0, duplicate_hosts: 1, gate_met: false });
  });

  it("counts the estate id and host of a record that does not validate", async () => {
    await firstMigrated();
    await store.setJSON("org_estates/org-z", { estate_id: "est-first", host: "ff-est-00000001.fly.dev" });
    expect(await countEstates(store)).toMatchObject({ org_records_invalid: 1, duplicate_estate_ids: 1, duplicate_hosts: 1, gate_met: false });
  });
});

describe("count: records and audit rows must pair", () => {
  it("fails the gate when the audit write failed and the legacy record is then gone", async () => {
    await seed("u1");
    const failing = {
      get: store.get.bind(store), list: store.list.bind(store),
      setJSONIfNew: async (k: string, v: unknown) => {
        if (k.startsWith("org_estate_audit/")) throw new Error("write failed");
        return store.setJSONIfNew(k, v);
      },
    };
    await expect(migrateEstates(failing, { u1: map("org-a") }, { apply: true })).rejects.toThrow("write failed");
    await store.delete("estates/u1");
    expect(await countEstates(store)).toMatchObject({
      legacy_records: 0, org_records: 1, migrated: 0, drift: {}, unaudited_org_records: 1, gate_met: false,
    });
  });

  it("fails the gate on an audit row whose record and legacy record are both gone", async () => {
    await store.setJSON("org_estate_audit/org-a", { from_key: "estates/u1", organisation_id: "org-a" });
    expect(await countEstates(store)).toMatchObject({ legacy_records: 0, orphan_audit_rows: 1, gate_met: false });
  });

  it("fails the gate when more records are audited than legacy records are migrated", async () => {
    await firstMigrated();
    const hidden = { get: store.get.bind(store), list: async (o?: { prefix?: string }) => (o?.prefix === "estates/" ? { blobs: [] } : store.list(o)) };
    expect(await countEstates(hidden)).toMatchObject({
      legacy_records: 0, migrated: 0, drift: {}, unaudited_org_records: 0, orphan_audit_rows: 0, gate_met: false,
    });
  });
});

describe("count: legacy record audited twice", () => {
  it("is reported and fails the gate, though both records still match", async () => {
    await seed("u1");
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
    await createOrgEstate({ ...matching(), organisation_id: "org-b", estate_id: "est-other" });
    await store.setJSON("org_estate_audit/org-b", { from_key: "estates/u1", organisation_id: "org-b" });
    expect(await countEstates(store)).toMatchObject({
      migrated: 1, drift: {}, duplicate_estate_ids: 0, legacy_keys_audited_twice: 1, gate_met: false,
    });
  });
});

const MALFORMED_ROWS = [
  "{nope", "null", "7", "{}", '{"from_key":"estates/u1"}', '{"organisation_id":"org-a"}',
  '{"from_key":"elsewhere/u1","organisation_id":"org-a"}',
];

describe("count: what cannot be read", () => {
  const complete = async () => {
    await seed("u1");
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
    expect(await countEstates(store)).toMatchObject({ migrated: 1, org_records_invalid: 0, unreadable_audit_rows: 0, gate_met: true });
  };

  it.each(MALFORMED_ROWS)(
    "an audit row reading %s is reported and fails the gate", async (raw) => {
      await complete();
      store.setRaw("org_estate_audit/org-z", raw);
      expect(await countEstates(store)).toMatchObject({ migrated: 1, unreadable_audit_rows: 1, gate_met: false });
    });

  it.each(["{nope", "{}"])("an organisation record reading %s is reported and fails the gate", async (raw) => {
    await complete();
    store.setRaw("org_estates/org-z", raw);
    expect(await countEstates(store)).toMatchObject({ migrated: 1, org_records_invalid: 1, gate_met: false });
  });
});

describe("migration", () => {
  it("is a dry run by default", async () => {
    await seed();
    const { kv, writes } = recording();
    expect(await migrateEstates(kv, { u1: map("org-a") })).toEqual({
      applied: false, legacy_records: 1, migrated: 1, already_migrated: 0, refused: {},
    });
    expect(writes).toEqual([]);
  });

  it("writes the record and one audit row, leaves the legacy record, and is safe to run again", async () => {
    await seed();
    const before = await store.get("estates/u1", { type: "json" });
    const first = await migrateEstates(store, { u1: map("org-a") }, { apply: true, now: NOW });
    expect(first).toMatchObject({ applied: true, migrated: 1, refused: {} });
    expect(await getOrgEstate("org-a")).toMatchObject({
      organisation_id: "org-a", purchase_key: "org:org-a", profile: "individual", state: "running", stop_reason: null,
      host: "ff-est-00000001.fly.dev", ready_at: 1_800_000_000, expires_at: null, export: { state: "none", built_at: null },
    });
    expect(await store.get("org_estate_audit/org-a", { type: "json" })).toEqual({
      at: NOW.toISOString(), from_key: "estates/u1", organisation_id: "org-a", profile: "individual",
      legacy_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(await store.get("estates/u1", { type: "json" })).toEqual(before);
    const again = recording();
    expect(await migrateEstates(again.kv, { u1: map("org-a") }, { apply: true })).toMatchObject({ migrated: 0, already_migrated: 1 });
    expect(again.writes).toEqual([]);
    expect(await countEstates(store)).toMatchObject({ migrated: 1, not_migrated: 0, gate_met: true });
  });

  it("finishes a run that stopped between the record and its audit row", async () => {
    await seed();
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
    await store.delete("org_estate_audit/org-a");
    const r = recording();
    expect(await migrateEstates(r.kv, { u1: map("org-a") }, { apply: true })).toMatchObject({ migrated: 1 });
    expect(r.writes).toEqual(["org_estate_audit/org-a"]);
  });

  const refusals: [string, Record<string, unknown>, EstateMapping, string][] = [
    ["no mapping", {}, {}, "unmapped"],
    ["no profile", {}, { u1: map("org-a", { profile: undefined }) }, "profile"],
    ["an unknown profile", {}, { u1: map("org-a", { profile: "gold" }) }, "profile"],
    ["a sandbox profile", {}, { u1: map("org-a", { profile: "sandbox" }) }, "sandbox_profile"],
    ["no organisation id", {}, { u1: map(undefined as unknown as string) }, "organisation_id"],
    ["a user id as organisation id", {}, { u1: map("u1") }, "organisation_id"],
    ["no display name", {}, { u1: map("org-a", { display_name: "" }) }, "display_name"],
    ["no estate id", {}, { u1: map("org-a", { estate_id: undefined }) }, "estate_id"],
    ["a suspended estate", { status: "suspended" }, { u1: map("org-a") }, "unsupported_state"],
    ["an unfinished estate", { status: "provisioning" }, { u1: map("org-a") }, "unsupported_state"],
    ["a pending suspension", { suspend_pending: { reason: "r" } }, { u1: map("org-a") }, "unsupported_state"],
    ["a pending resume", { resume_pending: { since: "x" } }, { u1: map("org-a") }, "unsupported_state"],
    ["a test hold", { test_hold: true }, { u1: map("org-a") }, "unsupported_state"],
    ["no ready time", { ready_at: null }, { u1: map("org-a") }, "ready_at"],
    ["a record naming another user", { user_id: "u9" }, { u1: map("org-a") }, "unreadable_legacy_record"],
    ["no app", { app: undefined }, { u1: map("org-a") }, "unreadable_legacy_record"],
  ];
  it.each(refusals)("refuses %s and writes nothing", async (_n, over, mapping, code) => {
    await seed("u1", over);
    const { kv, writes } = recording();
    expect(await migrateEstates(kv, mapping, { apply: true })).toMatchObject({ migrated: 0, refused: { [code]: 1 } });
    expect(writes).toEqual([]);
  });

  it("refuses both records mapped to one organisation", async () => {
    await seed("u1");
    await seed("u2");
    const { kv, writes } = recording();
    const r = await migrateEstates(kv, { u1: map("org-a"), u2: map("org-a") }, { apply: true });
    expect(r).toMatchObject({ migrated: 0, refused: { duplicate_organisation: 2 } });
    expect(writes).toEqual([]);
  });

  it("refuses both records mapped to one estate id", async () => {
    await seed("u1");
    await seed("u2");
    const { kv, writes } = recording();
    const r = await migrateEstates(kv, { u1: map("org-a", { estate_id: "est-1" }), u2: map("org-b", { estate_id: "est-1" }) }, { apply: true });
    expect(r).toMatchObject({ migrated: 0, refused: { duplicate_estate: 2 } });
    expect(writes).toEqual([]);
    expect(await countEstates(store)).toMatchObject({ migrated: 0, gate_met: false });
  });

  it.each([["a valid", {}], ["an invalid", { profile: undefined }]])("refuses an estate id that %s record of another organisation holds", async (_n, over) => {
    await seed("u1");
    await store.setJSON("org_estates/org-test0003", { ...individual(), ...over });
    const { kv, writes } = recording();
    const r = await migrateEstates(kv, { u1: map("org-a", { estate_id: "est-test0003" }) }, { apply: true });
    expect(r).toMatchObject({ migrated: 0, refused: { duplicate_estate: 1 } });
    expect(writes).toEqual([]);
  });

  it("migrates nothing while a stored organisation record cannot be read", async () => {
    await seed("u1");
    store.setRaw("org_estates/org-z", "{nope");
    const { kv, writes } = recording();
    expect(await migrateEstates(kv, { u1: map("org-a") }, { apply: true })).toMatchObject({ migrated: 0, refused: { unreadable_org_record: 1 } });
    expect(writes).toEqual([]);
  });

  it("refuses both records that would take one host", async () => {
    await seed("u1");
    await seed("u2", { app: "ff-est-00000001" });
    const { kv, writes } = recording();
    const r = await migrateEstates(kv, { u1: map("org-a"), u2: map("org-b") }, { apply: true });
    expect(r).toMatchObject({ migrated: 0, refused: { duplicate_host: 2 } });
    expect(writes).toEqual([]);
  });

  it.each([["a valid", {}], ["an invalid", { profile: undefined }]])("refuses a host that %s record of another organisation holds", async (_n, over) => {
    await seed("u1");
    await store.setJSON("org_estates/org-test0003", { ...matching(), ...over });
    const { kv, writes } = recording();
    const r = await migrateEstates(kv, { u1: map("org-a") }, { apply: true });
    expect(r).toMatchObject({ migrated: 0, refused: { duplicate_host: 1 } });
    expect(writes).toEqual([]);
  });

  it("running the same two records again changes nothing", async () => {
    await seed("u1");
    await seed("u2");
    const mapping = { u1: map("org-a"), u2: map("org-b") };
    expect(await migrateEstates(store, mapping, { apply: true })).toMatchObject({ migrated: 2, refused: {} });
    const again = recording();
    expect(await migrateEstates(again.kv, mapping, { apply: true })).toMatchObject({ migrated: 0, already_migrated: 2, refused: {} });
    expect(again.writes).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a new estate id", {}, {}],
    ["the same estate id", { estate_id: "est-org-a" }, {}],
    ["a new app, so a new host", {}, { app: "ff-est-ffffffff" }],
  ])("refuses to move a migrated legacy record to another organisation, with %s", async (_n, over, changed) => {
      await seed("u1");
      await migrateEstates(store, { u1: map("org-a") }, { apply: true });
      await store.setJSON("estates/u1", legacy("u1", changed));
      const { kv, writes } = recording();
      const r = await migrateEstates(kv, { u1: map("org-b", over) }, { apply: true });
      expect(r).toMatchObject({ migrated: 0, refused: { legacy_already_migrated: 1 } });
      expect(writes).toEqual([]);
    });

  it("refuses to give a migrated legacy record another estate id in the same organisation", async () => {
    await seed("u1");
    await migrateEstates(store, { u1: map("org-a") }, { apply: true });
    const { kv, writes } = recording();
    expect((await migrateEstates(kv, { u1: map("org-a", { estate_id: "est-new" }) }, { apply: true })).refused).toEqual({ record_conflict: 1 });
    expect(writes).toEqual([]);
  });

  it.each(MALFORMED_ROWS)("migrates nothing while an audit row reads %s", async (raw) => {
    await seed("u1");
    store.setRaw("org_estate_audit/org-z", raw);
    const { kv, writes } = recording();
    expect(await migrateEstates(kv, { u1: map("org-a") }, { apply: true })).toMatchObject({ migrated: 0, refused: { unreadable_audit_row: 1 } });
    expect(writes).toEqual([]);
  });

  it("refuses an audit row whose organisation record is missing", async () => {
    await seed("u1");
    await store.setJSON("org_estate_audit/org-a", { from_key: "estates/u1", organisation_id: "org-a" });
    const { kv, writes } = recording();
    expect((await migrateEstates(kv, { u1: map("org-a") }, { apply: true })).refused).toEqual({ audit_conflict: 1 });
    expect(writes).toEqual([]);
  });

  it("refuses an organisation that already has a different record, or an audit row from another record", async () => {
    await seed();
    await createOrgEstate({ ...individual(), organisation_id: "org-a" });
    expect((await migrateEstates(store, { u1: map("org-a") }, { apply: true })).refused).toEqual({ record_conflict: 1 });
    await store.setJSON("org_estate_audit/org-b", { from_key: "estates/u9", organisation_id: "org-b" });
    const { kv, writes } = recording();
    expect((await migrateEstates(kv, { u1: map("org-b") }, { apply: true })).refused).toEqual({ audit_conflict: 1 });
    expect(writes).toEqual([]);
  });
});

describe("estate-records command line", () => {
  const io = (scope: "site" | "deploy" = "site", text = "{}") => ({ scope, open: async () => store, readText: () => text });

  it("counts, and migrates as a dry run unless --apply", async () => {
    await seed();
    expect(await runEstateRecords(["count"], io())).toMatchObject({ legacy_records: 1 });
    const mapping = JSON.stringify({ u1: map("org-a") });
    expect(await runEstateRecords(["migrate", "--mapping", "m.json"], io("site", mapping))).toMatchObject({ applied: false, migrated: 1 });
    expect(await getOrgEstate("org-a")).toBeNull();
    expect(await runEstateRecords(["migrate", "--mapping", "m.json", "--apply"], io("site", mapping))).toMatchObject({ applied: true });
    expect(await getOrgEstate("org-a")).not.toBeNull();
  });

  it.each([
    [[]], [["destroy"]], [["count", "--apply"]], [["count", "extra"]], [["migrate"]], [["migrate", "--mapping", "m", "--force"]],
  ])("refuses %j", async (argv) => {
    await expect(runEstateRecords(argv, io())).rejects.toBeInstanceOf(UsageError);
  });

  const entry = '{"organisation_id":"org-a","estate_id":"est-1","profile":"individual","display_name":"Secret Name"}';
  it.each([
    ["a repeated user id", `{"u1":${entry},"u1":${entry}}`],
    ["a repeated user id spelled with an escape", `{"u1":${entry},"\\u00751":${entry}}`],
    ["a repeated field", `{"u1":{"profile":"team","profile":"individual"}}`],
  ])("refuses a mapping with %s, writing nothing and echoing nothing", async (_n, text) => {
    await seed();
    const err = await runEstateRecords(["migrate", "--mapping", "m", "--apply"], io("site", text)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toBe("the mapping file repeats a key");
    expect((await store.list({ prefix: "org_estate" })).blobs).toEqual([]);
  });

  it("accepts the same field name in different entries, and punctuation inside names", async () => {
    await seed("u1");
    await seed("u2");
    const text = JSON.stringify({ u1: map("org-a", { display_name: 'a "u2": {,' }), u2: map("org-b") });
    expect(await runEstateRecords(["migrate", "--mapping", "m"], io("site", text))).toMatchObject({ migrated: 2 });
  });

  it("reads keys correctly after an array value", async () => {
    await seed("u1");
    await seed("u2");
    const text = JSON.stringify({ u1: { tags: ["a"], u2: 1, ...map("org-a") }, u2: map("org-b") });
    expect(await runEstateRecords(["migrate", "--mapping", "m"], io("site", text))).toMatchObject({ migrated: 2 });
  });

  it.each(['{"u1":[1],"u1":2}', '{"u1":{"a":[],"b":1,"b":2}}'])("refuses a key repeated after an array: %s", async (text) => {
    await expect(runEstateRecords(["migrate", "--mapping", "m"], io("site", text))).rejects.toThrow("the mapping file repeats a key");
  });

  it("a mapping that is not JSON gets a fixed message", async () => {
    const err = await runEstateRecords(["migrate", "--mapping", "m"], io("site", '{"Secret Name": nope')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toBe("the mapping file is not valid JSON");
  });

  it("refuses the deploy-scoped store, and a mapping that is not an object", async () => {
    await expect(runEstateRecords(["count"], io("deploy"))).rejects.toThrow(/site store/);
    await expect(runEstateRecords(["migrate", "--mapping", "m"], io("site", "[]"))).rejects.toThrow(/JSON object/);
  });
});
