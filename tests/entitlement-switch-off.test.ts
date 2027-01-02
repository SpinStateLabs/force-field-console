// With the entitlement record switched off (the default) the Console answers exactly as it did before the switch
// existed: the same tier, gateway, API-key, billing and estate answers, including the tiers derived from Stripe.
// The expected values below were taken from the code without the switch. Every spelling of "off", a typo included,
// is run against the same table.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import auth from "../netlify/functions/auth.mts";
import me from "../netlify/functions/me.mts";
import keys from "../netlify/functions/keys.mts";
import gateway from "../netlify/functions/gateway.mts";
import tick from "../netlify/functions/estate-tick.mts";
import health from "../netlify/functions/health.mts";
import { csrfHeaders, freshStore } from "./helpers";
import { createUser, getUserById, saveUser, type Billing, type Tier } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession } from "../src/lib/session";
import { advanceEstate, getEstate, queueEstate, saveEstate, type Estate } from "../src/lib/estates";
import { estateOrigin } from "../src/lib/fly";
import { handleStripeEvent } from "../src/lib/billing";
import { stripeConfig } from "../src/lib/stripe";

const ENV = {
  FLY_API_TOKEN: "fo1_test", FLY_ORG_SLUG: "personal", FLY_ESTATE_IMAGE: "registry.fly.io/x:y", ESTATE_SECRET_MASTER: "master-0123456789",
  STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov",
};
const ctx = {} as any;
const PASSWORD = "sufficiently-long-pass";

type Case = {
  name: string;
  tier: Tier;
  billing?: Partial<Billing>;
  /** The tier the account may use. */
  usable: Tier;
  /** The tick brings a suspended estate of this account back. */
  resumed: boolean;
};

const CASES: Case[] = [
  { name: "free", tier: "sandbox", usable: "sandbox", resumed: false },
  { name: "operator", tier: "operator", billing: { status: "active", tier: "operator", livemode: true }, usable: "operator", resumed: true },
  { name: "testgrant", tier: "sovereign", billing: { status: "active", tier: "sovereign", livemode: true, test_mode: true }, usable: "sandbox", resumed: false },
  { name: "rehearsal", tier: "sovereign", billing: { status: "active", tier: "sovereign", livemode: false }, usable: "sandbox", resumed: false },
  { name: "pastdue", tier: "sovereign", billing: { status: "past_due", tier: "sovereign", livemode: true }, usable: "sovereign", resumed: true },
  { name: "canceled", tier: "sandbox", billing: { status: "canceled", tier: "sandbox", livemode: true }, usable: "sandbox", resumed: false },
];
const LIMITS: Record<Tier, { rpm: number; rpd: number }> = { sandbox: { rpm: 10, rpd: 200 }, operator: { rpm: 60, rpd: 5000 }, sovereign: { rpm: 300, rpd: 50000 } };

async function account(c: Case) {
  const u = await createUser(c.name + "@example.com", PASSWORD);
  u.tier = c.tier;
  if (c.billing) u.billing = { customer_id: "cus_" + c.name, subscription_id: "sub_" + c.name, price_id: "price_x", current_period_end: null, updated_at: new Date().toISOString(), status: "active", tier: c.tier, ...c.billing };
  await saveUser(u);
  return (await getUserById(u.id))!;
}

async function ready(e: Estate) {
  e.status = "ready";
  e.step = "done";
  e.url = estateOrigin(e.app);
  await saveEstate(e);
}

describe.each([undefined, "", "off", "enforced", "enforce;", "true", "on", "1"])("entitlement record switched off (ENTITLEMENT_RECORD=%j)", (value) => {
  beforeEach(() => {
    freshStore();
    Object.assign(process.env, ENV);
    if (value === undefined) delete process.env.ENTITLEMENT_RECORD;
    else process.env.ENTITLEMENT_RECORD = value;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:05Z")); // one rate-limit window for the whole case
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, appendable: true, state: "started" }), { status: 200, headers: { "content-type": "application/json" } }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.ENTITLEMENT_RECORD;
    for (const k of Object.keys(ENV)) delete process.env[k];
  });

  it.each(CASES)("$name: tier, keys and gateway answers are unchanged", async (c) => {
    const u = await account(c);

    const login = await auth(new Request("http://portal.test/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: u.email, password: PASSWORD }) }), ctx);
    expect(login.status).toBe(200);
    expect((await login.json()).tier).toBe(c.usable);

    const cookie = "__Host-ff_session=" + (await issueSession(u.id));
    const meRes = await (await me(new Request("http://portal.test/api/me", { headers: { cookie } }), ctx)).json();
    expect(meRes.tier).toBe(c.usable);
    expect(meRes.limits).toEqual(LIMITS[c.usable]);
    expect(meRes.billing?.tier ?? null).toBe(c.billing ? c.usable : null);
    expect(Object.keys(meRes).sort()).toEqual(["billing", "created_at", "csrf_token", "email", "estate", "limits", "tier", "tier_label"]);

    const created = await keys(new Request("http://portal.test/api/keys", { method: "POST", headers: { ...(await csrfHeaders(cookie)), "content-type": "application/json" }, body: JSON.stringify({ label: "k" }) }), ctx);
    expect(created.status).toBe(201);
    const apiKey = (await created.json()).key as string;

    const call = () => gateway(new Request("http://portal.test/api/v1/sentinel/check", { method: "POST", headers: { "x-api-key": apiKey, "content-type": "application/json" }, body: "{}" }), ctx);
    expect((await (await call()).json()).error.code).toBe("no_estate_record");
    await ready(await queueEstate(u));
    // The eleventh request inside one minute is refused for the free limit only.
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await call()).status);
    expect(statuses.slice(0, 9)).toEqual(Array(9).fill(200));
    expect(statuses[9]).toBe(c.usable === "sandbox" ? 429 : 200);
  });

  it("provisioning: a queued estate is driven for every account; the tick resumes only granting ones", async () => {
    const made: string[] = [];
    const fly = { createApp: async (app: string) => void made.push(app) } as any;
    for (const c of CASES) {
      const u = await account(c);
      const e = await queueEstate(u);
      expect(e.status).toBe("provisioning");
      expect((await advanceEstate(e, fly)).outcome).toBe("progressed");
    }
    expect(made).toHaveLength(CASES.length);
    const ids: Record<string, string> = {};
    for (const c of CASES) {
      const { getUserByEmail } = await import("../src/lib/users");
      const u = (await getUserByEmail(c.name + "@example.com"))!;
      ids[c.name] = u.id;
      const e = (await getEstate(u.id))!;
      e.status = "suspended";
      e.suspended_from = "ready";
      e.url = estateOrigin(e.app);
      await saveEstate(e);
      await issueKey(u, "tick");
    }
    expect((await tick(new Request("http://portal.test/tick"))).status).toBe(200);
    for (const c of CASES) expect([c.name, (await getEstate(ids[c.name]))!.status]).toEqual([c.name, c.resumed ? "ready" : "suspended"]);
  });

  it("provisioning: a live Stripe grant still queues an estate from the webhook", async () => {
    const u = await account({ name: "buyer", tier: "sandbox", usable: "sandbox", resumed: false });
    await handleStripeEvent(
      { id: "evt_1", type: "customer.subscription.created", livemode: true, created: 1_900_000_000, data: { object: { id: "sub_b", status: "active", customer: "cus_b", livemode: true, items: { data: [{ price: { id: "price_sov" } }] }, metadata: { app: "force-field-console", user_id: u.id } } } },
      { cfg: stripeConfig()!, fly: null },
    );
    expect((await getUserById(u.id))!.tier).toBe("sovereign");
    expect((await getEstate(u.id))!.status).toBe("provisioning");
  });
});

describe("the entitlement record switch", () => {
  afterEach(() => {
    delete process.env.ENTITLEMENT_RECORD;
  });

  it.each([
    [undefined, false], ["", false], ["off", false], ["enforced", false], ["true", false], ["en force", false],
    ["enforce", true], [" Enforce ", true],
  ])("ENTITLEMENT_RECORD=%j reads as %s on the health endpoint", async (value, on) => {
    freshStore();
    if (value !== undefined) process.env.ENTITLEMENT_RECORD = value;
    const body = await (await health(new Request("http://portal.test/api/health"), ctx)).json();
    expect(body.entitlement_enforced).toBe(on);
  });
});
