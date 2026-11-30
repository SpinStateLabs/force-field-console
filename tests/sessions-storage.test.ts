// Sessions against storage that does not confirm a write: the real @netlify/blobs client, an in-memory backend.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import account from "../netlify/functions/account.mts";
import auth from "../netlify/functions/auth.mts";
import { TOUCH_MS, readAuth } from "../src/lib/account-sessions";
import { issueSession, readSession, sessionCookie } from "../src/lib/session";
import { setStoreForTesting } from "../src/lib/store";
import { createUser } from "../src/lib/users";
import { FakeBlobs } from "./fake-blobs";

const ORIGIN = "http://portal.test";
const PASS = "sufficiently-long-pass";
const ctx = { ip: "203.0.113.7" } as any;

let blobs: FakeBlobs;
beforeEach(() => {
  setStoreForTesting(null);
  blobs = new FakeBlobs();
  vi.stubGlobal("fetch", blobs.fetch);
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: "http://blobs.test", uncachedEdgeURL: "http://blobs-uncached.test", siteID: "site", token: "t" })).toString("base64");
  process.env.CONTEXT = "production";
  process.env.SESSION_SECRET = "s".repeat(32); // made up, and not shaped like a key
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.NETLIFY_BLOBS_CONTEXT;
  delete process.env.CONTEXT;
});

const cookieFor = async (userId: string) => sessionCookie(await issueSession(userId)).split(";")[0];
const read = (cookie: string) => readSession(new Request(ORIGIN + "/api/me", { headers: { cookie } }));
const outcome = (answer: Promise<Response>) =>
  answer.then(
    (r) => ({ status: r.status, cookie: r.headers.get("set-cookie") }),
    () => ({ status: 500, cookie: null }), // an error out of a function is answered 5xx by the platform
  );
const logoutAll = (cookie: string) =>
  account(new Request(ORIGIN + "/api/account/logout-all", { method: "POST", body: "{}", headers: { cookie, origin: ORIGIN, "content-type": "application/json" } }), ctx);

describe("log out everywhere", () => {
  for (const deletes of [null, 500] as const) {
    it(`does not report success when the version write fails${deletes ? " and deletes fail too" : ""}`, async () => {
      const user = await createUser("a@example.com", PASS);
      const cookie = await cookieFor(user.id);
      blobs.failConditional = 500;
      blobs.failDelete = deletes;
      const result = await outcome(logoutAll(cookie));
      expect(result.status).toBeGreaterThanOrEqual(500);
      expect((await readAuth(user.id)).cred_version).toBe(0);
      blobs.failConditional = null;
      expect(await read(cookie)).toBe(user.id); // and the answer was true: the session is still open
    });
  }

  it("succeeds when the version write is confirmed and only the clearing up fails", async () => {
    const user = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(user.id);
    blobs.failDelete = 500;
    expect((await outcome(logoutAll(cookie))).status).toBe(204);
    expect(await read(cookie)).toBeNull();
  });
});

describe("a session record that storage does not confirm", () => {
  it("means no sign-in and no cookie", async () => {
    await createUser("a@example.com", PASS);
    // The attempt counters are written first; only the session record fails.
    const real = blobs.fetch;
    vi.stubGlobal("fetch", async (input: any, init: any) =>
      String(input).includes("/sessions/") && new Headers(init?.headers).has("if-none-match") ? new Response(null, { status: 403 }) : real(input, init),
    );
    const request = new Request(ORIGIN + "/api/auth/login", { method: "POST", body: JSON.stringify({ email: "a@example.com", password: PASS }) });
    const result = await outcome(auth(request, ctx));
    expect(result.status).toBeGreaterThanOrEqual(500);
    expect(result.cookie).toBeNull();
  });

  it("when recording use, the request is signed out and the record is unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = await createUser("a@example.com", PASS);
    const cookie = await cookieFor(user.id);
    vi.setSystemTime(new Date(Date.now() + TOUCH_MS + 1000));
    blobs.failConditional = 403;
    expect(await read(cookie)).toBeNull();
    blobs.failConditional = null;
    expect(await read(cookie)).toBe(user.id);
  });
});
