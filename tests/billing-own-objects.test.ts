// The Stripe account is shared with other products: this service acts on its own objects only, sells with tax,
// keeps the Stripe mode, and has at most one payable checkout session per account. There is no trial.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import handler from "../netlify/functions/billing.mts";
import { freshStore, type MemStore, csrfHeaders } from "./helpers";
import { createUser, getUserById, saveUser, type User } from "../src/lib/users";
import { issueSession, sessionCookie } from "../src/lib/session";
import { checkoutOpen, createCheckoutSession, createPortalSession, effectiveTier, stripeConfig } from "../src/lib/stripe";
import { FOREIGN_EVENTS_KEY, UNAPPLIED_PURCHASES_PREFIX, handleStripeEvent, isGrantingUser } from "../src/lib/billing";
import { getEstate } from "../src/lib/estates";

const ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov", STRIPE_PORTAL_CONFIGURATION: "bpc_ours" };
const OURS = { app: "force-field-console" };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const sub = (user: User, over: Record<string, unknown> = {}) => ({ id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ price: { id: "price_op" }, current_period_end: 1_800_000_000 }] }, metadata: { ...OURS, user_id: user.id }, ...over });
const event = (object: unknown, type = "customer.subscription.updated", livemode = true) => ({ id: "evt_" + Math.random().toString(36).slice(2), type, created: 100, livemode, data: { object } });

let user: User;
let store: MemStore;
let saved: string | undefined;
const realFetch = globalThis.fetch;
let calls: { method: string; url: string; body: URLSearchParams; key?: string }[] = [];
let sessions: Record<string, { status: string; subscription?: string }> = {};

function stripeStandIn() {
  let n = 0;
  globalThis.fetch = (async (url: string, init?: any) => {
    calls.push({ method: init?.method ?? "GET", url, body: new URLSearchParams(String(init?.body ?? "")), key: init?.headers?.["idempotency-key"] });
    const expire = url.match(/checkout\/sessions\/([^/]+)\/expire$/);
    if (expire) { sessions[expire[1]].status = "expired"; return ok({}); }
    const one = url.match(/checkout\/sessions\/([^/]+)$/);
    if (one) return ok({ id: one[1], ...sessions[one[1]] });
    if (url.endsWith("/v1/checkout/sessions")) { const id = "cs_" + ++n; sessions[id] = { status: "open" }; return ok({ id, url: "https://checkout.stripe.com/c/" + id }); }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

async function buy(): Promise<Response> {
  await store.delete("checkout_claims/" + user.id); // the 60 s claim has passed
  const cookie = sessionCookie(await issueSession(user.id)).split(";")[0];
  return handler(new Request("http://portal.test/api/billing/checkout", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ tier: "operator" }) }), {} as any);
}

beforeEach(async () => {
  store = freshStore();
  Object.assign(process.env, ENV);
  saved = process.env.STRIPE_TEST_CHECKOUT;
  process.env.STRIPE_TEST_CHECKOUT = "true";
  user = await createUser("own@example.com", "sufficiently-long-pass");
  calls = [];
  sessions = {};
  stripeStandIn();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
  if (saved === undefined) delete process.env.STRIPE_TEST_CHECKOUT;
  else process.env.STRIPE_TEST_CHECKOUT = saved;
});

describe("own objects only", () => {
  it("foreign_event_ignored_every_type: nothing changes, nothing is read, the event is counted", async () => {
    const cfg = stripeConfig()!;
    const foreign = sub(user, { metadata: { app: "other-product", user_id: user.id } });
    for (const type of ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]) {
      expect((await handleStripeEvent(event(foreign, type), { cfg, fly: null })).handled).toBe(false);
    }
    const session = { mode: "subscription", subscription: "sub_1", client_reference_id: user.id, metadata: {} };
    expect((await handleStripeEvent(event(session, "checkout.session.completed"), { cfg, fly: null })).handled).toBe(false);
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
    expect((await getUserById(user.id))!.billing ?? null).toBeNull();
    expect(await getEstate(user.id)).toBeNull();
    expect(calls).toEqual([]);
    expect((await store.get(FOREIGN_EVENTS_KEY)).count).toBe(4);
  });

  it("foreign_never_changes_a_user: another product's cancellation leaves a paying account as it is", async () => {
    const cfg = stripeConfig()!;
    await handleStripeEvent(event(sub(user)), { cfg, fly: null });
    await handleStripeEvent(event(sub(user, { status: "canceled", metadata: { user_id: user.id } }), "customer.subscription.deleted"), { cfg, fly: null });
    expect((await getUserById(user.id))!.tier).toBe("operator");
  });

  it("portal_session_names_our_configuration, and without one nothing is opened or sold", async () => {
    await createPortalSession(stripeConfig()!, "cus_1", "https://p/app.html", (async (_u: string, init?: any) => { expect(new URLSearchParams(String(init.body)).get("configuration")).toBe("bpc_ours"); return ok({ url: "https://billing.stripe.com/p/x" }); }) as any);
    delete process.env.STRIPE_PORTAL_CONFIGURATION;
    await expect(createPortalSession(stripeConfig()!, "cus_1", "https://p/app.html")).rejects.toMatchObject({ code: "billing_not_configured" });
    expect((await buy()).status).toBe(501);
    expect(calls).toEqual([]);
  });
});

describe("the sale", () => {
  it("checkout_sends_tax_and_address and the app tag; no_trial_field_ever", async () => {
    await createCheckoutSession(stripeConfig()!, { user_id: "u1", email: "a@b.co", customer_id: "cus_9", tier: "operator", success_url: "s", cancel_url: "c" });
    const p = calls[0].body;
    expect(p.get("automatic_tax[enabled]")).toBe("true");
    expect(p.get("billing_address_collection")).toBe("required");
    expect(p.get("customer_update[address]")).toBe("auto");
    expect(p.get("metadata[app]")).toBe("force-field-console");
    expect(p.get("subscription_data[metadata][app]")).toBe("force-field-console");
    expect([...p.keys()].filter((k) => k.includes("trial"))).toEqual([]);
  });

  it("trialing_grants_nothing", async () => {
    await handleStripeEvent(event(sub(user, { status: "trialing" })), { cfg: stripeConfig()!, fly: null });
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
    expect(await getEstate(user.id)).toBeNull();
  });

  it("full_key_refused: only a restricted live key opens sales", () => {
    delete process.env.STRIPE_TEST_CHECKOUT;
    expect(checkoutOpen("sk_live_x")).toBe(false);
    expect(checkoutOpen("rk_live_x")).toBe(true);
    expect(checkoutOpen("rk_test_x")).toBe(false);
  });

  it("second_session_one_payable: the open session is closed before another is made, with a new key", async () => {
    expect((await buy()).status).toBe(200);
    expect((await buy()).status).toBe(200);
    expect(sessions).toMatchObject({ cs_1: { status: "expired" }, cs_2: { status: "open" } });
    const made = calls.filter((c) => c.url.endsWith("/v1/checkout/sessions"));
    expect(new Set(made.map((c) => c.key)).size).toBe(2);
  });

  it("a paid session that is not applied yet refuses another sale, and so does an unreadable one", async () => {
    await buy();
    sessions.cs_1 = { status: "complete", subscription: "sub_1" };
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: any) => (url.endsWith("/v1/subscriptions/sub_1") ? ok({ id: "sub_1", status: "active" }) : answer(url, init))) as typeof fetch;
    expect((await buy()).status).toBe(409);
    delete sessions.cs_1;
    globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
    expect((await buy()).status).toBe(502);
  });
});

describe("a slow checkout", () => {
  it("slow_checkout_loses_claim_returns_no_url: the session is closed and no address is returned", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: any) => {
      const res = await answer(url, init);
      if (url.endsWith("/v1/checkout/sessions")) await store.setJSON("checkout_claims/" + user.id, { token: "someone-else", expires_at: new Date(Date.now() + 60_000).toISOString() });
      return res;
    }) as typeof fetch;
    const res = await buy();
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain("checkout.stripe.com");
    expect(sessions.cs_1.status).toBe("expired");
  });
});

describe("two checkouts overlapping", () => {
  it("both_record_slow_last: the slow request records nothing over the faster one and leaves one payable session", async () => {
    const answer = globalThis.fetch;
    let second: Response | null = null;
    let nested = false;
    globalThis.fetch = (async (url: string, init?: any) => {
      const res = await answer(url, init);
      if (!nested && url.endsWith("/v1/checkout/sessions")) {
        nested = true;
        second = await buy(); // takes the claim over, makes and records its own session
      }
      return res;
    }) as typeof fetch;
    const first = await buy();
    expect(second!.status).toBe(200);
    expect(first.status).toBe(409);
    expect((await store.get("checkout_sessions/" + user.id)).id).toBe("cs_2");
    expect(sessions).toMatchObject({ cs_1: { status: "expired" }, cs_2: { status: "open" } });
  });
});

describe("mode is kept", () => {
  it("rehearsal record, live purchase, live event: the live subscription is applied and replaces the record", async () => {
    await handleStripeEvent(event(sub(user, { id: "sub_test" }), "customer.subscription.updated", false), { cfg: stripeConfig()!, fly: null });
    process.env.STRIPE_SECRET_KEY = "rk_live_x";
    delete process.env.STRIPE_TEST_CHECKOUT;
    expect(isGrantingUser(await getUserById(user.id))).toBe(false);
    await handleStripeEvent(event(sub(user, { id: "sub_live", customer: "cus_live" })), { cfg: stripeConfig()!, fly: null });
    const paid = (await getUserById(user.id))!;
    expect(paid.billing).toMatchObject({ subscription_id: "sub_live", customer_id: "cus_live", livemode: true });
    expect(paid.billing!.other_subs).toBeUndefined();
    expect(effectiveTier(paid)).toBe("operator");
    expect(isGrantingUser(paid)).toBe(true);
    // a late test-mode event changes nothing on the live deployment
    await handleStripeEvent(event(sub(user, { id: "sub_test", status: "canceled" }), "customer.subscription.deleted", false), { cfg: stripeConfig()!, fly: null });
    expect((await getUserById(user.id))!.billing!.subscription_id).toBe("sub_live");
  });

  it("a paid session whose subscription has ended does not block the next purchase", async () => {
    await buy();
    sessions.cs_1 = { status: "complete", subscription: "sub_gone" };
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: any) => (url.endsWith("/v1/subscriptions/sub_gone") ? ok({ id: "sub_gone", status: "canceled" }) : answer(url, init))) as typeof fetch;
    expect((await buy()).status).toBe(200);
    expect(await store.get(UNAPPLIED_PURCHASES_PREFIX + "cs_1")).toMatchObject({ user_id: user.id, subscription_id: "sub_gone" });
  });

  it("test_record_cannot_block_or_grant_live", async () => {
    await handleStripeEvent(event(sub(user), "customer.subscription.updated", false), { cfg: stripeConfig()!, fly: null });
    const rehearsed = (await getUserById(user.id))!;
    expect(rehearsed.billing!.livemode).toBe(false);
    process.env.STRIPE_SECRET_KEY = "rk_live_x";
    delete process.env.STRIPE_TEST_CHECKOUT;
    expect(effectiveTier(rehearsed)).toBe("sandbox");
    delete (rehearsed.billing as any).livemode; // written before the mode was kept
    delete rehearsed.billing!.test_mode;
    await saveUser(rehearsed);
    expect(effectiveTier(rehearsed)).toBe("sandbox");
    expect((await buy()).status).toBe(200);
    expect(calls[0].body.get("customer")).toBeNull();
  });
});
