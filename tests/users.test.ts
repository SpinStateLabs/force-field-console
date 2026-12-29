import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { issueKey, revokeKey } from "../src/lib/keys";
import { freshStore, type MemStore } from "./helpers";
import { FakeBlobs } from "./fake-blobs";
import { portalStore, setStoreForTesting } from "../src/lib/store";
import register from "../netlify/functions/auth.mts";
import {
  createUser,
  verifyUser,
  getUserById,
  saveUser,
  getUserByEmail,
  UserRecordMissing,
  BadEmail,
  isAcceptableEmail,
  WeakPassword,
  EmailTaken,
  canonicalEmail,
  emailKey,
} from "../src/lib/users";

const GOOD_PASSWORD = "sufficiently-long-pass";
const NFC = "jos\u00e9@example.fr"; // precomposed e-acute
const NFD = "jose\u0301@example.fr"; // e + combining acute
const oldKey = (typed: string) => "users/" + createHash("sha256").update(typed.trim().toLowerCase()).digest("hex");

describe("users", () => {
  beforeEach(() => {
    freshStore();
  });

  it("registers a user on the sandbox tier with a bcrypt-hashed password", async () => {
    const u = await createUser("alice@example.com", GOOD_PASSWORD);
    expect(u.email).toBe("alice@example.com");
    expect(u.tier).toBe("sandbox");
    expect(u.id).toBeTruthy();
    expect(u.created_at).toBeTruthy();
    expect(Array.isArray(u.keys)).toBe(true);
    expect(u.keys).toHaveLength(0);
    // Password is never stored in the clear.
    expect(u.pw_hash).not.toBe(GOOD_PASSWORD);
    expect(u.pw_hash.startsWith("$2")).toBe(true); // bcrypt marker
  });

  it("rejects a duplicate email with EmailTaken", async () => {
    await createUser("dup@example.com", GOOD_PASSWORD);
    await expect(createUser("dup@example.com", GOOD_PASSWORD)).rejects.toBeInstanceOf(
      EmailTaken
    );
  });

  it("rejects malformed emails with BadEmail", async () => {
    await expect(createUser("plainly-wrong", GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
    await expect(createUser("missing@dot", GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
  });

  it("rejects an email longer than 254 characters, and accepts exactly 254", async () => {
    const local = "a".repeat(64);
    const domainFor = (n: number) => "b".repeat(n - local.length - 1 - ".example".length) + ".example";
    const ok = local + "@" + domainFor(254);
    expect(ok.length).toBe(254);
    expect(isAcceptableEmail(ok)).toBe(true);
    const long = local + "@" + domainFor(255);
    expect(long.length).toBe(255);
    await expect(createUser(long, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
    await expect(createUser("x@" + "y".repeat(5000) + ".example", GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
  });

  it("rejects control and format characters anywhere in the email", async () => {
    for (const bad of [
      "nul\u0000@example.com",
      "bell\u0007@example.com",
      "del\u007f@example.com",
      "c1\u0085@example.com",
      "zw\u200b@example.com",
      "rlo\u202e@example.com",
      "lri\u2066@example.com",
      "bom\ufeff@example.com",
      "soft\u00adhyphen@example.com",
    ]) {
      expect(isAcceptableEmail(bad), JSON.stringify(bad)).toBe(false);
      await expect(createUser(bad, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
    }
  });

  it("rejects lone surrogates, and keeps accepting a valid surrogate pair", async () => {
    for (const bad of ["lone\ud800@example.com", "lone\udfff@example.com", "rev\udc00\ud800@example.com", "x@exam\ud83dple.com"]) {
      expect(isAcceptableEmail(bad), JSON.stringify(bad)).toBe(false);
      await expect(createUser(bad, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
    }
    expect(isAcceptableEmail("pair\ud83d\ude00@example.com")).toBe(true);
  });

  it("applies the 254 bound to the lower-cased form too (lower-casing can lengthen a string)", async () => {
    // U+0130 (capital I with dot above) lower-cases to two code units ("i" + U+0307).
    expect("\u0130".toLowerCase().length).toBe(2);
    const head = "\u0130".repeat(10);
    const tail = "@" + "b".repeat(254 - 10 - 1 - ".example".length) + ".example";
    const asGiven = head + tail;
    expect(asGiven.length).toBe(254);
    expect(asGiven.toLowerCase().length).toBe(264);
    expect(isAcceptableEmail(asGiven)).toBe(false);
    await expect(createUser(asGiven, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
    const fits = "\u0130".repeat(10) + "@" + "b".repeat(254 - 20 - 1 - ".example".length) + ".example";
    expect(fits.toLowerCase().length).toBe(254);
    expect(isAcceptableEmail(fits)).toBe(true);
  });

  it("keeps accepting ordinary and international addresses, and still refuses whitespace and non-strings", async () => {
    expect(isAcceptableEmail("first.last+tag@sub.example.co.uk")).toBe(true);
    expect(isAcceptableEmail("jos\u00e9@exemple.fr")).toBe(true);
    expect(isAcceptableEmail(" lead@example.com")).toBe(false);
    expect(isAcceptableEmail("tab\t@example.com")).toBe(false);
    expect(isAcceptableEmail(42)).toBe(false);
    expect(isAcceptableEmail("")).toBe(false);
    const u = await createUser("bounded@example.com", GOOD_PASSWORD);
    expect(u.email).toBe("bounded@example.com");
  });

  it("rejects passwords shorter than 10 chars with WeakPassword", async () => {
    await expect(createUser("shorty@example.com", "nine-char")).rejects.toBeInstanceOf(
      WeakPassword
    );
  });

  it("verifyUser accepts the right password and rejects the wrong one", async () => {
    const u = await createUser("verify@example.com", GOOD_PASSWORD);
    const ok = await verifyUser("verify@example.com", GOOD_PASSWORD);
    expect(ok).not.toBeNull();
    expect(ok!.id).toBe(u.id);
    const bad = await verifyUser("verify@example.com", "wrong-password-here");
    expect(bad).toBeNull();
    const unknown = await verifyUser("nobody@example.com", GOOD_PASSWORD);
    expect(unknown).toBeNull();
  });

  it("getUserById round-trips through the uid pointer", async () => {
    const u = await createUser("roundtrip@example.com", GOOD_PASSWORD);
    const found = await getUserById(u.id);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(u.id);
    expect(found!.email).toBe("roundtrip@example.com");
    expect(found!.tier).toBe("sandbox");
    const missing = await getUserById("00000000-0000-0000-0000-000000000000");
    expect(missing).toBeNull();
  });

  describe("email normalisation and trailing dot", () => {
    it("stores the NFC form, and the two spellings of one address share one account", async () => {
      expect(NFC).not.toBe(NFD);
      expect(canonicalEmail(NFD)).toBe(NFC);
      expect(emailKey(NFD)).toBe(emailKey(NFC));
      const u = await createUser(NFD, GOOD_PASSWORD);
      expect(u.email).toBe(NFC);
      await expect(createUser(NFC, GOOD_PASSWORD)).rejects.toBeInstanceOf(EmailTaken);
      expect((await verifyUser(NFC, GOOD_PASSWORD))?.id).toBe(u.id);
      expect((await verifyUser(NFD, GOOD_PASSWORD))?.id).toBe(u.id);
    });

    it("keeps every ASCII account on its old key", () => {
      for (const e of ["alice@example.com", "  Mixed.Case+tag@Sub.Example.co.uk "]) {
        expect(emailKey(e)).toBe(oldKey(e));
      }
    });

    it("still finds an account stored under the old (un-normalised NFD) key, for login and for the duplicate check", async () => {
      const store = freshStore();
      const legacy = { id: "11111111-1111-1111-1111-111111111111", email: NFD, pw_hash: "", tier: "sandbox", created_at: "2026-01-01T00:00:00Z", keys: [] };
      const bcrypt = (await import("bcryptjs")).default;
      legacy.pw_hash = bcrypt.hashSync(GOOD_PASSWORD, 4);
      expect(oldKey(NFD)).not.toBe(emailKey(NFD));
      await store.setJSON(oldKey(NFD), legacy);
      await store.setJSON("uid/" + legacy.id, { email_key: oldKey(NFD) });
      expect((await verifyUser(NFD, GOOD_PASSWORD))?.id).toBe(legacy.id);
      expect((await verifyUser(NFC, GOOD_PASSWORD))?.id).toBe(legacy.id);
      expect(await verifyUser(NFC, "wrong-password-here")).toBeNull();
      await expect(createUser(NFC, GOOD_PASSWORD)).rejects.toBeInstanceOf(EmailTaken);
      await expect(createUser(NFD, GOOD_PASSWORD)).rejects.toBeInstanceOf(EmailTaken);
      expect((await getUserById(legacy.id))?.email).toBe(NFD);
    });

    it("saveUser on an older non-NFC account rewrites its own record: no second record, by-id reads see the change", async () => {
      const store = freshStore();
      const bcrypt = (await import("bcryptjs")).default;
      const legacy = { id: "22222222-2222-2222-2222-222222222222", email: NFD, pw_hash: bcrypt.hashSync(GOOD_PASSWORD, 4), tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await store.setJSON(oldKey(NFD), legacy);
      await store.setJSON("uid/" + legacy.id, { email_key: oldKey(NFD) });
      const u = (await getUserById(legacy.id))!;
      u.tier = "operator" as any;
      await saveUser(u);
      expect((await getUserById(legacy.id))!.tier).toBe("operator");
      expect(await store.get(emailKey(NFD), { type: "json" })).toBeNull();
      expect(((await store.get(oldKey(NFD), { type: "json" })) as any).tier).toBe("operator");
      expect((await verifyUser(NFC, GOOD_PASSWORD))!.tier).toBe("operator");
    });

    it("saveUser on a new account still writes its NFC record", async () => {
      const store = freshStore();
      const u = await createUser(NFD, GOOD_PASSWORD);
      u.tier = "operator" as any;
      await saveUser(u);
      expect(((await store.get(emailKey(NFC), { type: "json" })) as any).tier).toBe("operator");
      expect((await getUserById(u.id))!.tier).toBe("operator");
    });

    it("issueKey then revokeKey on an older NFD account: by-id reads see both, and no second record appears", async () => {
      const store = freshStore();
      const bcrypt = (await import("bcryptjs")).default;
      const legacy = { id: "33333333-3333-3333-3333-333333333333", email: NFD, pw_hash: bcrypt.hashSync(GOOD_PASSWORD, 4), tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await store.setJSON(oldKey(NFD), legacy);
      await store.setJSON("uid/" + legacy.id, { email_key: oldKey(NFD) });
      const { ref } = await issueKey((await getUserById(legacy.id))!, "k1");
      expect((await getUserById(legacy.id))!.keys.map((k) => k.hash)).toEqual([ref.hash]);
      expect(await revokeKey((await getUserById(legacy.id))!, ref.hash)).toBe(true);
      expect((await getUserById(legacy.id))!.keys[0].revoked).toBe(true);
      const records = (await store.list({ prefix: "users/" })).blobs.map((b: any) => b.key);
      expect(records).toEqual([oldKey(NFD)]);
    });

    it("a stale save on an older NFD account keeps the key added and the revocation made since it was read", async () => {
      const store = freshStore();
      const legacy = { id: "66666666-6666-6666-6666-666666666666", email: NFD, pw_hash: "x", tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await store.setJSON(oldKey(NFD), legacy);
      await store.setJSON("uid/" + legacy.id, { email_key: oldKey(NFD) });
      const { ref: first } = await issueKey((await getUserById(legacy.id))!, "k1");
      const stale = (await getUserById(legacy.id))!;
      const { ref: second } = await issueKey((await getUserById(legacy.id))!, "k2");
      await revokeKey((await getUserById(legacy.id))!, first.hash);
      await saveUser(stale);
      const keys = (await getUserById(legacy.id))!.keys;
      expect(keys.map((k) => [k.hash, k.revoked])).toEqual([[first.hash, true], [second.hash, false]]);
      expect((await store.list({ prefix: "users/" })).blobs.map((b: any) => b.key)).toEqual([oldKey(NFD)]);
    });

    it("getUserByEmail finds an account stored under an older key, from either spelling", async () => {
      const store = freshStore();
      const legacy = { id: "77777777-7777-7777-7777-777777777777", email: NFD, pw_hash: "x", tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await store.setJSON(oldKey(NFD), legacy);
      expect((await getUserByEmail(NFC))?.id).toBe(legacy.id);
      expect((await getUserByEmail(NFD))?.id).toBe(legacy.id);
    });

    it("saveUser with no uid pointer refuses when the email's key holds no record, and writes nothing", async () => {
      const store = freshStore();
      const ghost = { id: "44444444-4444-4444-4444-444444444444", email: "ghost@example.com", pw_hash: "x", tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await expect(saveUser(ghost as any)).rejects.toBeInstanceOf(UserRecordMissing);
      expect((await store.list({ prefix: "users/" })).blobs).toEqual([]);
    });

    it("saveUser with no uid pointer still rewrites a record that is at the email's key", async () => {
      const store = freshStore();
      const rec = { id: "55555555-5555-5555-5555-555555555555", email: "kept@example.com", pw_hash: "x", tier: "sandbox" as const, created_at: "2026-01-01T00:00:00Z", keys: [] as any[] };
      await store.setJSON(emailKey("kept@example.com"), rec);
      await saveUser({ ...rec, tier: "operator" } as any);
      expect(((await store.get(emailKey("kept@example.com"), { type: "json" })) as any).tier).toBe("operator");
    });

    const legacyAccount = async (store: ReturnType<typeof freshStore>, id: string, typed: string, password: string) => {
      const bcrypt = (await import("bcryptjs")).default;
      const rec = { id, email: typed, pw_hash: bcrypt.hashSync(password, 4), tier: "sandbox", created_at: "2026-01-01T00:00:00Z", keys: [] };
      await store.setJSON(oldKey(typed), rec);
      await store.setJSON("uid/" + id, { email_key: oldKey(typed) });
    };

    it("a legacy account stored under a mixed form keeps its login when the NFC form is registered", async () => {
      const store = freshStore();
      const mixed = "jose\u0301@caf\u00e9.example";
      const nfc = "jos\u00e9@caf\u00e9.example";
      const id = "88888888-8888-8888-8888-888888888888";
      await legacyAccount(store, id, mixed, GOOD_PASSWORD);
      expect((await verifyUser(mixed, GOOD_PASSWORD))?.id).toBe(id);
      const newer = await createUser(nfc, "another-long-password");
      expect((await verifyUser(mixed, GOOD_PASSWORD))?.id).toBe(id);
      expect((await getUserByEmail(mixed))?.id).toBe(id);
      expect((await verifyUser(nfc, "another-long-password"))?.id).toBe(newer.id);
    });

    it("legacy NFC and NFD twin accounts each log in with their own spelling", async () => {
      const store = freshStore();
      const a = "99999999-9999-9999-9999-999999999999";
      const b = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      await legacyAccount(store, a, NFC, GOOD_PASSWORD);
      await legacyAccount(store, b, NFD, "another-long-password");
      expect((await verifyUser(NFC, GOOD_PASSWORD))?.id).toBe(a);
      expect((await verifyUser(NFD, "another-long-password"))?.id).toBe(b);
      await expect(createUser(NFC, GOOD_PASSWORD)).rejects.toBeInstanceOf(EmailTaken);
      await expect(createUser(NFD, GOOD_PASSWORD)).rejects.toBeInstanceOf(EmailTaken);
    });

    it("saveUser never overwrites a record that carries another id, with or without a uid pointer", async () => {
      const store = freshStore();
      const owner = await createUser("owned@example.com", GOOD_PASSWORD);
      const key = emailKey("owned@example.com");
      const before = await store.get(key, { type: "json" });
      const other = { ...owner, id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", tier: "operator" as const };
      await expect(saveUser(other)).rejects.toBeInstanceOf(UserRecordMissing);
      expect(await store.get(key, { type: "json" })).toEqual(before);
      await store.setJSON("uid/" + other.id, { email_key: key });
      await expect(saveUser(other)).rejects.toBeInstanceOf(UserRecordMissing);
      expect(await store.get(key, { type: "json" })).toEqual(before);
      expect((await store.list({ prefix: "users/" })).blobs.map((x) => x.key)).toEqual([key]);
    });

    it("refuses a domain that ends in a character IDNA maps to a dot", async () => {
      for (const dot of ["\u3002", "\uff0e", "\uff61"]) {
        const bad = "trail@example.com" + dot;
        expect(isAcceptableEmail(bad), JSON.stringify(bad)).toBe(false);
        await expect(createUser(bad, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
      }
    });

    it("refuses a domain that ends in a dot, so one address cannot hold two accounts", async () => {
      for (const bad of ["trail@example.com.", "trail@example.com..", "Trail@Example.COM."]) {
        expect(isAcceptableEmail(bad), bad).toBe(false);
        await expect(createUser(bad, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
      }
      expect(isAcceptableEmail("trail@example.com")).toBe(true);
    });

    it("applies the 254 bound to the NFC form too (NFC can lengthen a string)", () => {
      // U+0958 is a composition exclusion: NFC turns it into two code units.
      expect("\u0958".normalize("NFC").length).toBe(2);
      const tail = "@" + "b".repeat(254 - 10 - 1 - ".example".length) + ".example";
      const asGiven = "\u0958".repeat(10) + tail;
      expect(asGiven.length).toBe(254);
      expect(canonicalEmail(asGiven).length).toBe(264);
      expect(isAcceptableEmail(asGiven)).toBe(false);
    });

    it("applies the 254 bound to the address as typed, even when NFC brings it back within 254", async () => {
      // A decomposed "e" + U+0301 is two code units as typed and one in the stored (NFC) form.
      const tail = "@" + "b".repeat(254 - 10 - 1 - ".example".length) + ".example";
      const asGiven = "e\u0301".repeat(10) + tail;
      expect(asGiven.length).toBe(264);
      expect(canonicalEmail(asGiven).length).toBe(254);
      expect(isAcceptableEmail(asGiven)).toBe(false);
      await expect(createUser(asGiven, GOOD_PASSWORD)).rejects.toBeInstanceOf(BadEmail);
      // The same address typed precomposed fits.
      expect(isAcceptableEmail(asGiven.normalize("NFC"))).toBe(true);
    });
  });
});

/** Holds the first two reads of a user record until both have been made: both registrations pass the read. */
function bothPassTheRead(store: MemStore): void {
  const get = store.get.bind(store);
  let reads = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  store.get = async (key, opts) => {
    const value = await get(key, opts);
    if (key.startsWith("users/") && ++reads <= 2) {
      if (reads === 2) release();
      await both;
    }
    return value;
  };
}

const keysUnder = async (store: MemStore, prefix: string) => (await store.list({ prefix })).blobs.map((b) => b.key);

describe("two registrations of one address", () => {
  let store: MemStore;
  beforeEach(() => {
    store = freshStore();
    process.env.SIGNUP = "open";
  });
  afterEach(() => {
    delete process.env.SIGNUP;
  });

  it("only one succeeds, and it owns the one record and the one pointer", async () => {
    bothPassTheRead(store);
    const results = await Promise.allSettled([
      createUser("race@example.com", GOOD_PASSWORD),
      createUser("Race@example.com", GOOD_PASSWORD),
    ]);
    const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const lost = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toBeInstanceOf(EmailTaken);
    const records = await keysUnder(store, "users/");
    expect(records).toHaveLength(1);
    expect(await keysUnder(store, "uid/")).toEqual(["uid/" + won[0].id]);
    expect((await store.get(records[0], { type: "json" })).id).toBe(won[0].id);
  });

  it("through /api/auth/register: one 201, one 409 with no session cookie", async () => {
    bothPassTheRead(store);
    const post = () =>
      register(
        new Request("http://portal.test/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ email: "race@example.com", password: GOOD_PASSWORD }),
        }),
        { ip: "203.0.113.7" } as any
      );
    const responses = await Promise.all([post(), post()]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = responses.find((r) => r.status === 409)!;
    expect((await refused.json()).error.code).toBe("email_taken");
    expect(refused.headers.get("set-cookie")).toBeNull();
  });

  it("a pointer whose record carries another id names no account", async () => {
    const u = await createUser("moved@example.com", GOOD_PASSWORD);
    const { email_key } = await store.get("uid/" + u.id, { type: "json" });
    await store.setJSON("uid/stale-id", { email_key });
    expect(await getUserById("stale-id")).toBeNull();
    expect((await getUserById(u.id))!.id).toBe(u.id);
  });

  it("a create answered false after it stored this call's record still completes", async () => {
    const create = store.setJSONIfNew.bind(store);
    store.setJSONIfNew = async (key, value) => {
      await create(key, value);
      return false;
    };
    const u = await createUser("retried@example.com", GOOD_PASSWORD);
    expect((await getUserById(u.id))!.email).toBe("retried@example.com");
  });
});

describe("registration through the storage library", () => {
  let blobs: FakeBlobs;
  beforeEach(() => {
    setStoreForTesting(null);
    blobs = new FakeBlobs();
    vi.stubGlobal("fetch", blobs.fetch);
    const context = { edgeURL: "http://blobs.test", uncachedEdgeURL: "http://blobs-uncached.test", siteID: "site", token: "t", primaryRegion: "us-east-2", deployID: "dep1" };
    process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString("base64");
    process.env.CONTEXT = "production";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.NETLIFY_BLOBS_CONTEXT;
    delete process.env.CONTEXT;
  });

  it("a write applied, answered 500 and retried into 412 still registers", { timeout: 20_000 }, async () => {
    blobs.loseNextAnswer = true;
    const u = await createUser("lost-answer@example.com", GOOD_PASSWORD);
    expect(blobs.conditionalCalls).toBe(2);
    expect((await getUserById(u.id))!.id).toBe(u.id);
    expect((await (await portalStore()).list({ prefix: "uid/" })).blobs).toHaveLength(1);
  });
});
