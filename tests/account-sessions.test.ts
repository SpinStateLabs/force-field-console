// Server-side sessions: a cookie is good only while its stored record is, and records can be ended.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";
import auth from "../netlify/functions/auth.mts";
import account from "../netlify/functions/account.mts";
import me from "../netlify/functions/me.mts";
import { issueSession, readSession, sessionCookie } from "../src/lib/session";
import { ABSOLUTE_MS, ENDED_KEEP_MS, IDLE_MS, MAX_SESSIONS, TOUCH_MS, endAllSessions, readAuth, verifyLogin } from "../src/lib/account-sessions";
import { setStoreForTesting } from "../src/lib/store";
import { createUser, emailKey } from "../src/lib/users";
import { freshStore, type MemStore } from "./helpers";

const PASS = "sufficiently-long-pass";
const ORIGIN = "http://portal.test";
const T0 = new Date("2026-11-30T12:00:00Z");
const ctx = { ip: "203.0.113.7" } as any;

let store: MemStore;
beforeEach(() => {
  store = freshStore();
  process.env.SIGNUP = "open";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  delete process.env.SIGNUP;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
const pair = (setCookie: string) => setCookie.split(";")[0];
const cookieFor = async (userId: string, credVersion?: number) => pair(sessionCookie(await issueSession(userId, credVersion)));
const read = (cookie: string) => readSession(new Request(ORIGIN + "/api/me", { headers: { cookie } }));
const sessionKeys = async (userId: string) => (await store.list({ prefix: `sessions/${userId}/` })).blobs.map((b) => b.key);
const isEnded = async (key: string) => Boolean((await store.get(key))?.ended_at);
const openKeys = async (userId: string) => {
  const keys = await sessionKeys(userId);
  const ended = await Promise.all(keys.map(isEnded));
  return keys.filter((_, i) => !ended[i]);
};

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const handler = path.startsWith("/api/account/") ? account : auth;
  return handler(new Request(ORIGIN + path, { method: "POST", body: JSON.stringify(body), headers }), ctx);
}
const sameOrigin = (cookie: string) => ({ cookie, origin: ORIGIN, "content-type": "application/json" });

async function signIn(email: string, headers: Record<string, string> = {}): Promise<string> {
  const r = await post("/api/auth/login", { email, password: PASS }, headers);
  expect(r.status).toBe(200);
  return pair(r.headers.get("set-cookie")!);
}

describe("session records", () => {
  it("the cookie is host-bound: __Host- name, Secure, HttpOnly, Path=/, no Domain", async () => {
    await createUser("a@example.com", PASS);
    const r = await post("/api/auth/login", { email: "a@example.com", password: PASS });
    const set = r.headers.get("set-cookie")!;
    expect(set.startsWith("__Host-ff_session=")).toBe(true);
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(set).toContain(part);
    expect(set).not.toMatch(/domain=/i);
  });

  it("a signed token with no stored record is not a session", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    expect(await read(cookie)).toBe(u.id);
    for (const key of await sessionKeys(u.id)) await store.delete(key);
    expect(await read(cookie)).toBeNull();
  });

  it("a token of the old stateless kind (no session id) is refused", async () => {
    const u = await createUser("a@example.com", PASS);
    const old = await new SignJWT({ sub: u.id })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(process.env.SESSION_SECRET!));
    expect(await read("__Host-ff_session=" + old)).toBeNull();
    expect(await read("ff_session=" + old)).toBeNull();
  });

  it("the stored key does not contain the session id carried by the token", async () => {
    const u = await createUser("a@example.com", PASS);
    const token = await issueSession(u.id);
    const sid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sid as string;
    expect(Buffer.from(sid, "base64url").length).toBeGreaterThanOrEqual(32);
    const keys = await sessionKeys(u.id);
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(sid);
  });

  it("a store that cannot be read means signed out", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    setStoreForTesting({
      ...({} as any),
      get: async () => { throw new Error("store down"); },
      getWithEtag: async () => { throw new Error("store down"); },
    });
    expect(await read(cookie)).toBeNull();
  });
});

describe("sign-in", () => {
  it("every sign-in makes a new session, and a cookie sent with it is not reused", async () => {
    await createUser("a@example.com", PASS);
    const first = await signIn("a@example.com");
    const second = await signIn("a@example.com", { cookie: first });
    expect(second).not.toBe(first);
    const unknown = "__Host-ff_session=not-issued-here";
    const third = await signIn("a@example.com", { cookie: unknown });
    expect(third).not.toBe(unknown);
    expect(await read(unknown)).toBeNull();
  });

  it("registration signs in with a stored session", async () => {
    const r = await post("/api/auth/register", { email: "n@example.com", password: PASS });
    expect(r.status).toBe(201);
    expect(await read(pair(r.headers.get("set-cookie")!))).not.toBeNull();
  });

  it("a session made from a password check that predates an end-all is dead", async () => {
    const u = await createUser("a@example.com", PASS);
    const checked = await verifyLogin("a@example.com", PASS);
    expect(checked?.user.id).toBe(u.id);
    await endAllSessions(u.id); // lands between the password check and the session being written
    expect(await read(await cookieFor(u.id, checked!.credVersion))).toBeNull();
  });

  it("an unknown address costs one password comparison, like a known one", async () => {
    await createUser("a@example.com", PASS);
    const compare = vi.spyOn(bcrypt, "compareSync");
    expect(await verifyLogin("nobody@example.com", PASS)).toBeNull();
    expect(compare).toHaveBeenCalledTimes(1);
    expect(await verifyLogin("a@example.com", "wrong-password")).toBeNull();
    expect(compare).toHaveBeenCalledTimes(2);
  });
});

describe("ending sessions", () => {
  it("logout ends that session on the server and leaves the others", async () => {
    await createUser("a@example.com", PASS);
    const here = await signIn("a@example.com");
    const there = await signIn("a@example.com");
    const r = await post("/api/auth/logout", {}, { cookie: here });
    expect(r.status).toBe(204);
    expect(r.headers.get("set-cookie")).toMatch(/^__Host-ff_session=;.*Max-Age=0/);
    expect(await read(here)).toBeNull();
    expect(await read(there)).not.toBeNull();
  });

  it("a logout the store could not record says so and still clears the cookie", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    vi.spyOn(store, "setJSON").mockRejectedValue(new Error("store down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await post("/api/auth/logout", {}, { cookie });
    expect(r.status).toBe(503);
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("log out everywhere ends every session of this account only", async () => {
    const a = await createUser("a@example.com", PASS);
    await createUser("b@example.com", PASS);
    const one = await signIn("a@example.com");
    const two = await signIn("a@example.com");
    const other = await signIn("b@example.com");
    const r = await post("/api/account/logout-all", {}, sameOrigin(one));
    expect(r.status).toBe(204);
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await read(one)).toBeNull();
    expect(await read(two)).toBeNull();
    expect(await read(other)).not.toBeNull();
    expect(await sessionKeys(a.id)).toHaveLength(0);
    expect(await read(await signIn("a@example.com"))).toBe(a.id);
  });

  it("a record that survives an end-all is refused by its version", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    vi.spyOn(store, "delete").mockResolvedValue(undefined); // the deletes are lost
    await endAllSessions(u.id);
    expect(await sessionKeys(u.id)).toHaveLength(1);
    expect(await read(cookie)).toBeNull();
  });

  it("parallel end-alls each move the version on", async () => {
    const u = await createUser("a@example.com", PASS);
    await Promise.all([endAllSessions(u.id), endAllSessions(u.id), endAllSessions(u.id)]);
    expect((await readAuth(u.id)).cred_version).toBe(3);
  });

  it("log out everywhere refuses another origin, no origin, a form post and no session", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const cases: [Record<string, string>, number][] = [
      [{ cookie, origin: "https://evil.example", "content-type": "application/json" }, 403],
      [{ cookie, "content-type": "application/json" }, 403],
      [{ cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, 415],
      [{ origin: ORIGIN, "content-type": "application/json" }, 401],
    ];
    for (const [headers, status] of cases) {
      expect((await post("/api/account/logout-all", {}, headers)).status).toBe(status);
    }
    expect(await read(cookie)).toBe(u.id);
    const get = await account(new Request(ORIGIN + "/api/account/logout-all", { headers: { cookie } }), ctx);
    expect(get.status).toBe(405);
  });
});

describe("expiry", () => {
  it("ends after a day without use", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    later(IDLE_MS + 1000);
    expect(await read(cookie)).toBeNull();
  });

  it("use keeps it alive, but not past seven days", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const step = IDLE_MS - 60_000;
    for (let used = step; used < ABSOLUTE_MS; used += step) {
      later(step);
      expect(await read(cookie)).toBe(u.id);
    }
    later(step);
    expect(await read(cookie)).toBeNull();
  });

  it("use is written down at most every ten minutes", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const write = vi.spyOn(store, "setJSONIfMatch");
    later(TOUCH_MS - 1000);
    await read(cookie);
    expect(write).not.toHaveBeenCalled();
    later(2000);
    await read(cookie);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("writing down use never brings back a session logged out between its read and its write", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const real = store.setJSONIfMatch.bind(store);
    vi.spyOn(store, "setJSONIfMatch").mockImplementation(async (key, value, etag) => {
      await post("/api/auth/logout", {}, { cookie }); // logout lands between the read and the write
      return real(key, value, etag);
    });
    later(TOUCH_MS + 1000);
    expect(await read(cookie)).toBeNull();
    expect(await openKeys(u.id)).toHaveLength(0);
  });

  it("logout leaves an ended record in place of the session", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const [key] = await sessionKeys(u.id);
    const remove = vi.spyOn(store, "delete");
    expect((await post("/api/auth/logout", {}, { cookie })).status).toBe(204);
    expect(remove).not.toHaveBeenCalled();
    expect(await sessionKeys(u.id)).toEqual([key]);
    expect(await isEnded(key)).toBe(true);
    expect(await read(cookie)).toBeNull();
    expect(await isEnded(key)).toBe(true); // reading it removes nothing
  });

  it("an ended record is swept at a later sign-in, and not before it has aged", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const [key] = await sessionKeys(u.id);
    await post("/api/auth/logout", {}, { cookie });
    later(ENDED_KEEP_MS - 1000);
    await cookieFor(u.id);
    expect(await sessionKeys(u.id)).toContain(key);
    later(2000);
    await cookieFor(u.id);
    expect(await sessionKeys(u.id)).not.toContain(key);
  });

  it("checking a session never removes a record", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(u.id);
    const remove = vi.spyOn(store, "delete");
    later(IDLE_MS + 1000);
    expect(await read(cookie)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a new sign-in sweeps the account's dead records", async () => {
    const u = await createUser("a@example.com", PASS);
    await cookieFor(u.id);
    later(IDLE_MS + 1000);
    await cookieFor(u.id);
    expect(await sessionKeys(u.id)).toHaveLength(1);
  });

  it("the account page's own data call is signed out after log out everywhere", async () => {
    await createUser("a@example.com", PASS);
    const cookie = await signIn("a@example.com");
    const call = () => me(new Request(ORIGIN + "/api/me", { headers: { cookie } }), ctx);
    expect((await call()).status).toBe(200);
    await post("/api/account/logout-all", {}, sameOrigin(cookie));
    expect((await call()).status).toBe(401);
  });
});

describe("sessions per account", () => {
  it("are capped: the next sign-in ends the one unused longest", async () => {
    const u = await createUser("a@example.com", PASS);
    const cookies: string[] = [];
    for (let i = 0; i < MAX_SESSIONS; i++) {
      cookies.push(await cookieFor(u.id));
      later(1000);
    }
    later(TOUCH_MS);
    expect(await read(cookies[0])).toBe(u.id); // the first one is used again, so the second is now the stalest
    const extra = await cookieFor(u.id);
    expect(await openKeys(u.id)).toHaveLength(MAX_SESSIONS);
    expect(await sessionKeys(u.id)).toHaveLength(MAX_SESSIONS + 1); // the evicted one stays as an ended record
    expect(await read(extra)).toBe(u.id);
    expect(await read(cookies[0])).toBe(u.id);
    expect(await read(cookies[1])).toBeNull();
    expect(await read(cookies[2])).toBe(u.id);
  });

  it("come back under the cap after parallel sign-ins went past it", async () => {
    const u = await createUser("a@example.com", PASS);
    await Promise.all(Array.from({ length: MAX_SESSIONS + 5 }, () => cookieFor(u.id)));
    await cookieFor(u.id);
    expect(await openKeys(u.id)).toHaveLength(MAX_SESSIONS);
  });

  it("do not count against another account", async () => {
    const a = await createUser("a@example.com", PASS);
    const b = await createUser("b@example.com", PASS);
    const other = await cookieFor(b.id);
    for (let i = 0; i <= MAX_SESSIONS; i++) await cookieFor(a.id);
    expect(await read(other)).toBe(b.id);
  });
});

describe("a sign-in racing a password change", () => {
  // The change (new hash, then every session ended) lands after the sign-in's n-th store read.
  for (const n of [1, 2, 3]) {
    it(`leaves no live session for the old password (after read ${n})`, async () => {
      const u = await createUser("a@example.com", PASS);
      const realGet = store.get.bind(store);
      let reads = 0;
      let busy = false;
      vi.spyOn(store, "get").mockImplementation(async (key, opts) => {
        const value = await realGet(key, opts);
        if (!busy && ++reads === n) {
          busy = true;
          const rec = await realGet(emailKey(u.email));
          await store.setJSON(emailKey(u.email), { ...rec, pw_hash: bcrypt.hashSync("the-new-password", 4) });
          await endAllSessions(u.id);
          busy = false;
        }
        return value;
      });
      const checked = await verifyLogin("a@example.com", PASS);
      if (checked) expect(await read(await cookieFor(u.id, checked.credVersion))).toBeNull();
      expect(reads).toBeGreaterThanOrEqual(n === 3 ? 2 : n);
    });
  }
});

describe("ending sessions when clearing up fails", () => {
  for (const op of ["delete", "list"] as const) {
    it(`still reports success once the version has moved (${op} fails)`, async () => {
      const u = await createUser("a@example.com", PASS);
      const cookie = await cookieFor(u.id);
      vi.spyOn(store, op).mockRejectedValue(new Error("store down"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const r = await post("/api/account/logout-all", {}, sameOrigin(cookie));
      expect(r.status).toBe(204);
      expect(await read(cookie)).toBeNull();
      expect(log).toHaveBeenCalled();
    });
  }
});

describe("an unknown address at sign-in", () => {
  it("makes the same store reads as a known one with a wrong password", async () => {
    await createUser("a@example.com", PASS);
    const get = vi.spyOn(store, "get");
    const etag = vi.spyOn(store, "getWithEtag");
    const shape = async (email: string) => {
      get.mockClear();
      etag.mockClear();
      expect(await verifyLogin(email, "wrong-password")).toBeNull();
      return { kinds: get.mock.calls.map(([key]) => String(key).split("/")[0]), etag: etag.mock.calls.length };
    };
    const known = await shape("a@example.com");
    expect(known.kinds).toEqual(["users", "auth", "users"]);
    expect(await shape("nobody@example.com")).toEqual(known);
  });
});

describe("the cookie name", () => {
  it("is the only one read, even when another carries a live session's token", async () => {
    const second = await createUser("second@example.com", PASS);
    const token = await issueSession(second.id);
    expect(await read("ff_session=" + token)).toBeNull();
  });

  it("wins over another name sent before it", async () => {
    const first = await createUser("a@example.com", PASS);
    const second = await createUser("second@example.com", PASS);
    const mine = await cookieFor(first.id);
    const other = "ff_session=" + (await issueSession(second.id));
    expect(await read(other + "; " + mine)).toBe(first.id);
  });
});
