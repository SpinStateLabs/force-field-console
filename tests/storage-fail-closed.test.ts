// A conditional write counts only when storage confirms it. The real @netlify/blobs client runs here against an
// in-memory backend that can answer anything.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import billing from "../netlify/functions/billing.mts";
import auth from "../netlify/functions/auth.mts";
import { StorageWriteError, portalStore, setStoreForTesting } from "../src/lib/store";
import { takeAttempt } from "../src/lib/authlimit";
import { claimCheckout, claimEvent } from "../src/lib/billing";
import { withUserLock } from "../src/lib/locks";
import { queueEstate, saveEstate } from "../src/lib/estates";
import { signPayload } from "../src/lib/stripe";
import { createUser } from "../src/lib/users";
import { FakeBlobs } from "./fake-blobs";

const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov", STRIPE_PORTAL_CONFIGURATION: "bpc_test", STRIPE_TEST_CHECKOUT: "true" };
const edge = { edgeURL: "http://blobs.test", uncachedEdgeURL: "http://blobs-uncached.test", siteID: "site", token: "t", primaryRegion: "us-east-2", deployID: "dep1" };

let blobs: FakeBlobs;
function setContext(context: object) {
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString("base64");
}

beforeEach(() => {
  setStoreForTesting(null);
  blobs = new FakeBlobs();
  vi.stubGlobal("fetch", blobs.fetch);
  setContext(edge);
  process.env.CONTEXT = "production";
  process.env.SESSION_SECRET = "s".repeat(32); // made up, and not shaped like a key
  process.env.SIGNUP = "open";
  Object.assign(process.env, STRIPE_ENV);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.NETLIFY_BLOBS_CONTEXT;
  delete process.env.CONTEXT;
  delete process.env.SIGNUP;
  for (const k of Object.keys(STRIPE_ENV)) delete process.env[k];
});

const FAILURES = [400, 401, 403, 404, 409, 429, 500, 503];

describe("portalStore conditional writes", () => {
  it("a confirmed write is true and a refused precondition is false", async () => {
    const store = await portalStore();
    expect(await store.setJSONIfNew("k", { n: 1 })).toBe(true);
    expect(await store.setJSONIfNew("k", { n: 2 })).toBe(false);
    const read = (await store.getWithEtag("k"))!;
    expect(await store.setJSONIfMatch("k", { n: 3 }, read.etag)).toBe(true);
    expect(await store.setJSONIfMatch("k", { n: 4 }, read.etag)).toBe(false);
    expect(await store.get("k", { type: "json" })).toEqual({ n: 3 });
  });

  for (const status of FAILURES) {
    it(`status ${status} throws, for both kinds of condition, and writes nothing`, async () => {
      const store = await portalStore();
      await store.setJSON("k", { n: 1 });
      const { etag } = (await store.getWithEtag("k"))!;
      blobs.failConditional = status;
      await expect(store.setJSONIfNew("new", { n: 1 })).rejects.toBeInstanceOf(StorageWriteError);
      await expect(store.setJSONIfMatch("k", { n: 2 }, etag)).rejects.toBeInstanceOf(StorageWriteError);
      expect(await store.get("k", { type: "json" })).toEqual({ n: 1 });
      expect(await store.get("new", { type: "json" })).toBeNull();
    });
  }

  it("a status the library does not retry is asked once", async () => {
    const store = await portalStore();
    blobs.failConditional = 403;
    await expect(store.setJSONIfNew("k", {})).rejects.toBeInstanceOf(StorageWriteError);
    expect(blobs.conditionalCalls).toBe(1);
  });

  it("a request that never gets an answer throws", async () => {
    const store = await portalStore();
    blobs.failConditional = "network";
    await expect(store.setJSONIfNew("k", {})).rejects.toThrow();
  });

  it("an unconditional write without an etag is never attempted as conditional", async () => {
    const store = await portalStore();
    await store.setJSON("k", { n: 1 });
    await expect(store.setJSONIfMatch("k", { n: 2 }, "")).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("the deploy-scoped store fails the same way", async () => {
    process.env.CONTEXT = "deploy-preview";
    const store = await portalStore();
    expect(await store.setJSONIfNew("k", {})).toBe(true);
    blobs.failConditional = 500;
    await expect(store.setJSONIfNew("other", {})).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("the API and signed-address route fails the same way", async () => {
    setContext({ apiURL: "http://api.test", siteID: "site", token: "t" });
    const store = await portalStore();
    blobs.failConditional = 404;
    await expect(store.setJSONIfNew("k", {})).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("a write whose answer was lost counts for a record carrying its own token", async () => {
    const store = await portalStore();
    blobs.loseNextAnswer = true;
    expect(await store.setJSONIfNew("lock", { token: "mine" })).toBe(true);
    expect(await store.get("lock", { type: "json" })).toEqual({ token: "mine" });
  });

  it("a lost answer without a token, or over someone else's record, stays false", async () => {
    const store = await portalStore();
    blobs.loseNextAnswer = true;
    expect(await store.setJSONIfNew("counter", { count: 1 })).toBe(false);
    await store.setJSON("lock", { token: "theirs" });
    blobs.failNextConditional = 500;
    expect(await store.setJSONIfNew("lock", { token: "mine" })).toBe(false);
  });
});

describe("callers refuse when storage does not confirm", () => {
  it("attempt limits", async () => {
    blobs.failConditional = 500;
    await expect(takeAttempt("login", "203.0.113.7", "a@example.com")).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("registration writes no record and no pointer", async () => {
    blobs.failConditional = 500;
    await expect(createUser("a@example.com", "sufficiently-long-pass")).rejects.toBeInstanceOf(StorageWriteError);
    const store = await portalStore();
    expect((await store.list({ prefix: "users/" })).blobs).toEqual([]);
    expect((await store.list({ prefix: "uid/" })).blobs).toEqual([]);
  });

  it("sign-in does not proceed", async () => {
    await createUser("a@example.com", "sufficiently-long-pass");
    blobs.failConditional = 403;
    const request = new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: "a@example.com", password: "sufficiently-long-pass" }) });
    await expect(auth(request, { ip: "203.0.113.7" } as any)).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("a user lock is not held", async () => {
    blobs.failConditional = 500;
    const work = vi.fn(async () => "done");
    await expect(withUserLock("u1", work)).rejects.toBeInstanceOf(StorageWriteError);
    expect(work).not.toHaveBeenCalled();
  });

  it("billing claims", async () => {
    blobs.failConditional = 500;
    await expect(claimEvent("evt_1", "x")).rejects.toBeInstanceOf(StorageWriteError);
    await expect(claimCheckout("u1")).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("estate records", async () => {
    const user = await createUser("a@example.com", "sufficiently-long-pass");
    const estate = await queueEstate(user);
    // Made before the failure is switched on: registration itself is a conditional write.
    const other = await createUser("b@example.com", "sufficiently-long-pass");
    blobs.failConditional = 500;
    await expect(saveEstate(estate)).rejects.toBeInstanceOf(StorageWriteError);
    await expect(queueEstate(other)).rejects.toBeInstanceOf(StorageWriteError);
  });

  it("the Stripe webhook never answers 2xx, so Stripe retries", async () => {
    const raw = JSON.stringify({ id: "evt_2", type: "customer.subscription.updated", livemode: false, data: { object: { id: "sub_1", metadata: { app: "force-field-console" } } } });
    const request = new Request("http://portal.test/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signPayload(raw, "whsec_test", Math.floor(Date.now() / 1000)) }, body: raw });
    blobs.failConditional = 500;
    const outcome = await billing(request, {} as any).then(
      (r) => r.status,
      () => 500, // an error out of the function is answered 5xx by the platform
    );
    expect(outcome).toBeGreaterThanOrEqual(500);
    expect(blobs.conditionalCalls).toBeGreaterThan(0);
  });
});

describe("the library this relies on", () => {
  it("is the version whose behaviour was read; read it again before moving it", () => {
    const lock = JSON.parse(readFileSync(join(__dirname, "..", "package-lock.json"), "utf-8"));
    expect(lock.packages["node_modules/@netlify/blobs"].version).toBe("11.1.0");
  });
});
