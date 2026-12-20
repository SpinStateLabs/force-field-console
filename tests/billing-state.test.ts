import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import billing from "../netlify/functions/billing.mts";
import health from "../netlify/functions/health.mts";
import me from "../netlify/functions/me.mts";
import gateway from "../netlify/functions/gateway.mts";
import { checkoutOpen, effectiveTier, signPayload } from "../src/lib/stripe";
import { createUser, getUserById, saveUser } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession, sessionCookie } from "../src/lib/session";
import { freshStore, csrfHeaders } from "./helpers";

const ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov", STRIPE_PORTAL_CONFIGURATION: "bpc_test" };
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.STRIPE_TEST_CHECKOUT;
  delete process.env.STRIPE_TEST_CHECKOUT;
  freshStore();
  Object.assign(process.env, ENV);
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  if (saved === undefined) delete process.env.STRIPE_TEST_CHECKOUT;
  else process.env.STRIPE_TEST_CHECKOUT = saved;
  vi.unstubAllGlobals();
});

async function checkout() {
  const user = await createUser("pay@example.com", "sufficiently-long-pass");
  const cookie = sessionCookie(await issueSession(user.id)).split(";")[0];
  return billing(new Request("http://portal.test/api/billing/checkout", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ tier: "operator" }) }), {} as any);
}
const flags = async () => (await health(new Request("http://portal.test/api/health"), {} as any)).json();

describe("billing availability", () => {
  it("checkout answers billing_not_open and calls nothing", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", async (...a: unknown[]) => (calls.push(a), new Response("{}")));
    const r = await checkout();
    expect(r.status).toBe(501);
    expect((await r.json()).error.code).toBe("billing_not_open");
    expect(calls.length).toBe(0);
    expect((await flags()).checkout_open).toBe(false);
  });

  it("the billing portal follows the same rule", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", async (...a: unknown[]) => (calls.push(a), new Response("{}")));
    const user = await createUser("held@example.com", "sufficiently-long-pass");
    user.billing = { customer_id: "cus_1", subscription_id: "sub_1", status: "active", price_id: "price_op", tier: "operator", current_period_end: null, updated_at: "x", test_mode: true };
    await saveUser(user);
    const cookie = sessionCookie(await issueSession(user.id)).split(";")[0];
    const r = await billing(new Request("http://portal.test/api/billing/portal", { method: "POST", headers: await csrfHeaders(cookie) }), {} as any);
    expect(r.status).toBe(501);
    expect((await r.json()).error.code).toBe("billing_not_open");
    expect(calls.length).toBe(0);
  });

  it("the usable tier follows the billing mode; the record is unchanged", async () => {
    const user = await createUser("held@example.com", "sufficiently-long-pass");
    user.tier = "sovereign";
    user.billing = { customer_id: "cus_1", subscription_id: "sub_1", status: "active", price_id: "price_sov", tier: "sovereign", current_period_end: null, updated_at: "x", test_mode: true };
    await saveUser(user);
    const cookie = sessionCookie(await issueSession(user.id)).split(";")[0];
    const profile = async () => (await me(new Request("http://portal.test/api/me", { headers: { cookie } }), {} as any)).json();
    expect(await profile()).toMatchObject({ tier: "sandbox", limits: { rpm: 10, rpd: 200 }, billing: { tier: "sandbox" } });
    const { plaintext } = await issueKey((await getUserById(user.id))!, "k");
    const call = () => gateway(new Request("http://portal.test/api/v1/ledger/health", { headers: { "x-api-key": plaintext } }), {} as any);
    for (let i = 0; i < 10; i++) expect((await call()).status).not.toBe(429);
    expect((await call()).status).toBe(429);
    expect((await getUserById(user.id))!.tier).toBe("sovereign");
    process.env.STRIPE_TEST_CHECKOUT = "true";
    expect(await profile()).toMatchObject({ tier: "sovereign", billing: { tier: "sovereign" } });
  });

  it("other records keep their tier", () => {
    expect(effectiveTier({ tier: "operator", billing: {} })).toBe("operator");
    expect(effectiveTier({ tier: "operator", billing: null })).toBe("operator");
  });

  it("availability by key and setting", async () => {
    expect(checkoutOpen("sk_live_x")).toBe(false); // a full key never opens sales
    expect(checkoutOpen("rk_live_x")).toBe(true);
    for (const k of ["sk_test_x", "rk_test_x", "", undefined, "whatever"]) expect(checkoutOpen(k)).toBe(false);
    process.env.STRIPE_TEST_CHECKOUT = "1";
    expect(checkoutOpen("sk_test_x")).toBe(false);
    process.env.STRIPE_TEST_CHECKOUT = "true";
    expect(checkoutOpen("sk_test_x")).toBe(true);
    expect((await flags()).checkout_open).toBe(true);
  });

  it("an event is applied only in the deployment's mode; another one is acknowledged and changes nothing", async () => {
    const user = await createUser("evt@example.com", "sufficiently-long-pass");
    const send = async (id: string, livemode: unknown) => {
      const raw = JSON.stringify({ id, livemode, type: "customer.subscription.updated", data: { object: { id: "sub_9", status: "active", customer: "cus_9", metadata: { app: "force-field-console", user_id: user.id }, items: { data: [{ price: { id: "price_op" } }] } } } });
      return billing(new Request("http://portal.test/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signPayload(raw, ENV.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000)) }, body: raw }), {} as any);
    };
    for (const [i, mode] of [false, undefined, "true", 1].entries()) {
      const r = await send(`evt_${i}`, mode);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ignored: true });
    }
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
    expect((await getUserById(user.id))!.billing ?? null).toBeNull();
    expect((await send("evt_live", true)).status).toBe(200);
    expect((await getUserById(user.id))!.tier).toBe("operator");
  });
});
