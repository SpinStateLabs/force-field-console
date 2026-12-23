// With the record enforced, the gateway, API keys and the account endpoints take the tier from the accepted record
// only. The Stripe settings are all present and the accounts carry paid Stripe tiers: none of it counts.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import auth from "../netlify/functions/auth.mts";
import me from "../netlify/functions/me.mts";
import keys from "../netlify/functions/keys.mts";
import gateway from "../netlify/functions/gateway.mts";
import health from "../netlify/functions/health.mts";
import { csrfHeaders, freshStore, readyEstate } from "./helpers";
import { ACTIVE, WINDOW, record, testConfig, testKey } from "./entitlement-helpers";
import { acceptRecord, entitlementConfig, parseEntitlementConfig } from "../src/lib/entitlement-store";
import { createUser, getUserById, saveUser, type User } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession } from "../src/lib/session";

const ENV = {
  FLY_API_TOKEN: "fo1_test", FLY_ORG_SLUG: "personal", FLY_ESTATE_IMAGE: "registry.fly.io/x:y", ESTATE_SECRET_MASTER: "master-0123456789",
  STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov",
};
const ctx = {} as any;
const PASSWORD = "sufficiently-long-pass";
const NOW = new Date("2030-01-01T00:00:05Z");

let user: User;
let apiKey: string;
let cookie: string;
let upstream: number;

beforeEach(async () => {
  freshStore();
  Object.assign(process.env, ENV, { ENTITLEMENT_RECORD: "enforce", ENTITLEMENT_CONFIG: testConfig() });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  upstream = 0;
  vi.stubGlobal("fetch", async () => {
    upstream++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  user = await createUser("paid@example.com", PASSWORD);
  user.tier = "sovereign";
  user.billing = { customer_id: "cus_1", subscription_id: "sub_1", status: "active", price_id: "price_sov", tier: "sovereign", current_period_end: null, updated_at: NOW.toISOString(), livemode: true };
  await saveUser(user);
  apiKey = (await issueKey(user, "k")).plaintext; // issued before the switch was turned on
  await readyEstate((await getUserById(user.id))!);
  cookie = "__Host-ff_session=" + (await issueSession(user.id));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const k of [...Object.keys(ENV), "ENTITLEMENT_RECORD", "ENTITLEMENT_CONFIG"]) delete process.env[k];
});

const give = (over: Record<string, unknown> = {}, key = ACTIVE) => acceptRecord(entitlementConfig()!, user.id, record(user.id, over, key));
const call = () => gateway(new Request("http://portal.test/api/v1/sentinel/check", { method: "POST", headers: { "x-api-key": apiKey, "content-type": "application/json" }, body: "{}" }), ctx);
const code = async (r: Response) => (await r.json()).error?.code ?? null;
const newKey = async () => keys(new Request("http://portal.test/api/keys", { method: "POST", headers: { ...(await csrfHeaders(cookie)), "content-type": "application/json" }, body: JSON.stringify({ label: "n" }) }), ctx);
const whoami = async () => (await me(new Request("http://portal.test/api/me", { headers: { cookie } }), ctx)).json();

async function refused(state: string) {
  const res = await call();
  expect([res.status, await code(res)]).toEqual([403, "no_entitlement"]);
  expect(upstream).toBe(0);
  const k = await newKey();
  expect([k.status, await code(k)]).toEqual([403, "no_entitlement"]);
  const body = await whoami();
  expect(body.tier).toBe("sandbox");
  expect(body.billing.tier).toBe("sandbox");
  expect(body.entitlement).toEqual({ state, access: false, estate: false });
}

describe("no access without a current record, whatever the billing fields say", () => {
  it("no record", async () => refused("none"));

  it("a record signed with a key that is not pinned", async () => {
    expect((await give({}, testKey())).accepted).toBe(false);
    await refused("none");
  });

  it("a record for another organisation or audience", async () => {
    expect((await give({ organisation_id: "someone-else" })).accepted).toBe(false);
    expect((await give({ audience: "elsewhere" })).accepted).toBe(false);
    await refused("none");
  });

  it("a stale record", async () => {
    await give();
    vi.setSystemTime(new Date(NOW.getTime() + WINDOW * 1000));
    await refused("stale");
  });

  it.each([["past_due", "dormant"], ["hold", "hold"], ["canceled", "ended"]])("a %s record", async (status, state) => {
    await give({ status });
    await refused(state);
  });

  it("an older granting record offered after a hold stays refused", async () => {
    const old = record(user.id);
    await give({ status: "hold" });
    expect((await acceptRecord(entitlementConfig()!, user.id, old)).accepted).toBe(false);
    await refused("hold");
  });

  it("no configuration", async () => {
    await give();
    delete process.env.ENTITLEMENT_CONFIG;
    await refused("unconfigured");
  });

  it("a test-mode configuration on a live deployment", async () => {
    await give();
    process.env.ENTITLEMENT_CONFIG = testConfig({ mode: "test" });
    expect((await acceptRecord(parseEntitlementConfig(process.env.ENTITLEMENT_CONFIG)!, user.id, record(user.id, { mode: "test" }))).accepted).toBe(true);
    await refused("unconfigured");
    const body = await (await health(new Request("http://portal.test/api/health"), ctx)).json();
    expect(body.entitlement_configured).toBe(false);
  });

  it("listing and revoking keys stay open", async () => {
    const list = await (await keys(new Request("http://portal.test/api/keys", { headers: { cookie } }), ctx)).json();
    const del = await keys(new Request("http://portal.test/api/keys/" + list.keys[0].id, { method: "DELETE", headers: await csrfHeaders(cookie) }), ctx);
    expect(del.status).toBe(200);
  });
});

describe("access comes from the record", () => {
  it("the record's plan sets the tier, not the stored Stripe tier", async () => {
    await give({ plan: "small" }); // operator, while the stored tier is sovereign
    expect((await call()).status).toBe(200);
    expect((await newKey()).status).toBe(201);
    const body = await whoami();
    expect([body.tier, body.billing.tier, body.limits.rpm]).toEqual(["operator", "operator", 60]);
    const login = await auth(new Request("http://portal.test/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: user.email, password: PASSWORD }) }), ctx);
    expect((await login.json()).tier).toBe("operator");
  });

  it("a plan without an estate is not routed to one", async () => {
    await give({ plan: "no-estate" });
    const res = await call();
    expect([res.status, await code(res)]).toEqual([403, "no_estate_entitlement"]);
    expect(upstream).toBe(0);
  });

  it("health says the switch is on and configured, and shows no value of the configuration", async () => {
    const text = await (await health(new Request("http://portal.test/api/health"), ctx)).text();
    expect(JSON.parse(text)).toMatchObject({ entitlement_enforced: true, entitlement_configured: true });
    expect(text).not.toContain(ACTIVE.hex);
    expect(text).not.toContain("test-product");
  });
});
