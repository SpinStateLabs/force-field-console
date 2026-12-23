import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { freshStore, type MemStore } from "./helpers";
import { FakeBlobs } from "./fake-blobs";
import { portalStore, setStoreForTesting } from "../src/lib/store";
import register from "../netlify/functions/auth.mts";
import {
  createUser,
  verifyUser,
  getUserById,
  BadEmail,
  isAcceptableEmail,
  WeakPassword,
  EmailTaken,
} from "../src/lib/users";

const GOOD_PASSWORD = "sufficiently-long-pass";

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
