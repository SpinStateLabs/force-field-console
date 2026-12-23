import { describe, it, expect, beforeEach, afterEach } from "vitest";
import handler from "../netlify/functions/auth.mts";
import { setStoreForTesting } from "../src/lib/store";
import { checkSession } from "../src/lib/session";
import { freshStore, MemStore } from "./helpers";
import {
  createUser,
  verifyUser,
  getUserById,
  BadEmail,
  WeakPassword,
  EmailTaken,
  emailKey,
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

/** Holds the first two reads of a user record until both have been answered, so both callers see "no account". */
class BothReadFirst extends MemStore {
  private reads = 0;
  private open!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.open = resolve));

  override async get(key: string, opts?: Parameters<MemStore["get"]>[1]): Promise<any> {
    const value = await super.get(key, opts);
    if (key.startsWith("users/") && this.reads < 2) {
      if (++this.reads === 2) this.open();
      await this.gate;
    }
    return value;
  }
}

const keysUnder = async (store: MemStore, prefix: string) => (await store.list({ prefix })).blobs.map((b) => b.key);

describe("two registrations of one address", () => {
  let store: MemStore;
  beforeEach(() => {
    freshStore();
    store = new BothReadFirst();
    setStoreForTesting(store);
    process.env.SIGNUP = "open";
  });
  afterEach(() => {
    delete process.env.SIGNUP;
  });

  it("only one createUser succeeds, and one record and one pointer exist, both the winner's", async () => {
    const results = await Promise.allSettled([
      createUser("race@example.com", GOOD_PASSWORD),
      createUser("race@example.com", GOOD_PASSWORD),
    ]);
    const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const lost = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toBeInstanceOf(EmailTaken);
    expect(await keysUnder(store, "users/")).toEqual([emailKey("race@example.com")]);
    expect(await keysUnder(store, "uid/")).toEqual(["uid/" + won[0].id]);
    expect((await store.get(emailKey("race@example.com"), { type: "json" })).id).toBe(won[0].id);
  });

  it("/api/auth/register answers one 201 and one 409 that carries no session", async () => {
    const register = (password: string) =>
      handler(
        new Request("http://portal.test/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ email: "race@example.com", password }),
        }),
        { ip: "203.0.113.7" } as any,
      );
    const answers = await Promise.all([register(GOOD_PASSWORD + "-one"), register(GOOD_PASSWORD + "-two")]);
    expect(answers.map((r) => r.status).sort()).toEqual([201, 409]);
    const created = answers.find((r) => r.status === 201)!;
    const refused = answers.find((r) => r.status === 409)!;
    expect((await refused.json()).error.code).toBe("email_taken");
    expect(refused.headers.get("set-cookie")).toBeNull();

    const record = await store.get(emailKey("race@example.com"), { type: "json" });
    expect(await keysUnder(store, "users/")).toHaveLength(1);
    expect(await keysUnder(store, "uid/")).toEqual(["uid/" + record.id]);
    const cookie = created.headers.get("set-cookie")!.split(";")[0];
    const session = await checkSession(new Request("http://portal.test/api/me", { headers: { cookie } }));
    expect(session).toMatchObject({ ok: true, userId: record.id });
  });
});

describe("user record and pointer", () => {
  it("getUserById returns null when the pointer reaches a record with another id", async () => {
    const store = freshStore();
    const u = await createUser("other@example.com", GOOD_PASSWORD);
    const stale = "00000000-0000-0000-0000-000000000001";
    await store.setJSON("uid/" + stale, { email_key: emailKey(u.email) });
    expect(await getUserById(stale)).toBeNull();
    expect((await getUserById(u.id))?.id).toBe(u.id);
  });

  it("a create that answers false after writing this call's own record completes with its pointer", async () => {
    freshStore();
    class WroteButRefused extends MemStore {
      override async setJSONIfNew(key: string, value: any): Promise<boolean> {
        await super.setJSONIfNew(key, value);
        return false;
      }
    }
    const store = new WroteButRefused();
    setStoreForTesting(store);
    const u = await createUser("retried@example.com", GOOD_PASSWORD);
    expect(await keysUnder(store, "uid/")).toEqual(["uid/" + u.id]);
    expect((await getUserById(u.id))?.email).toBe("retried@example.com");
  });
});
