// Reconcile without webhooks (spec F3): what Stripe says is applied even when no event arrived; nothing else is.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import scheduled from "../netlify/functions/billing-reconcile.mts";
import { freshStore, type MemStore } from "./helpers";
import { createUser, getUserById, type User } from "../src/lib/users";
import { stripeConfig } from "../src/lib/stripe";
import { RECONCILE_KEY, UNAPPLIED_PURCHASES_PREFIX, handleStripeEvent, reconcileBilling, reconcileUser, rememberCheckout } from "../src/lib/billing";
import { getEstate, saveEstate } from "../src/lib/estates";
import health from "../netlify/functions/health.mts";

const ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov", STRIPE_PORTAL_CONFIGURATION: "bpc_ours" };
const NOW = new Date("2027-01-01T00:00:00Z");
const nowS = NOW.getTime() / 1000;
let store: MemStore;
let user: User;
let subs: Record<string, any> = {};
let sessions: Record<string, any> = {};
let alerts: string[] = [];

const sub = (u: User, over: Record<string, unknown> = {}) => ({ id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ price: { id: "price_op" }, current_period_end: 1_900_000_000 }] }, metadata: { app: "force-field-console", user_id: u.id }, ...over });
const fetchImpl = async (url: string) => {
  const id = url.split("/").pop()!;
  const found = url.includes("/checkout/sessions/") ? sessions[id] : subs[id];
  return new Response(JSON.stringify(found ?? { error: { message: "no" } }), { status: found ? 200 : 500 });
};
const deps = () => ({ cfg: stripeConfig()!, fly: null, fetchImpl, now: () => NOW });
const paidCheckout = async (u: User, session = "cs_1", subscription = "sub_1") => {
  sessions[session] = { id: session, status: "complete", subscription };
  await rememberCheckout(u.id, session, false, null);
};

beforeEach(async () => {
  store = freshStore();
  Object.assign(process.env, ENV);
  user = await createUser("rec@example.com", "sufficiently-long-pass");
  subs = {};
  sessions = {};
  alerts = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { alerts.push(a.join(" ")); });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

describe("reconcile", () => {
  it("paid_no_webhook_granted, and it is alerted", async () => {
    await paidCheckout(user);
    subs.sub_1 = sub(user);
    expect(await reconcileUser(user.id, deps())).toBe(1);
    const u = (await getUserById(user.id))!;
    expect(u.tier).toBe("operator");
    expect(u.billing).toMatchObject({ subscription_id: "sub_1", status: "active" });
    expect(alerts.some((l) => l.startsWith("ALERT reconcile_applied"))).toBe(true);
    expect(await reconcileUser(user.id, deps())).toBe(0); // nothing differs the second time
  });

  it("ended_no_webhook_suspended: a missed cancellation takes the plan away", async () => {
    await handleStripeEvent({ id: "e1", livemode: false, type: "customer.subscription.created", created: nowS - 500, data: { object: sub(user) } }, deps());
    subs.sub_1 = sub(user, { status: "canceled" });
    expect(await reconcileUser(user.id, deps())).toBe(1);
    const u = (await getUserById(user.id))!;
    expect(u.tier).toBe("sandbox");
    expect(u.billing!.status).toBe("canceled");
  });

  it("an event from before the read stays stale; one from after it still applies", async () => {
    await paidCheckout(user);
    subs.sub_1 = sub(user);
    await reconcileUser(user.id, deps());
    await handleStripeEvent({ id: "old", livemode: false, type: "customer.subscription.updated", created: nowS - 60, data: { object: sub(user, { status: "canceled" }) } }, deps());
    expect((await getUserById(user.id))!.tier).toBe("operator");
    await handleStripeEvent({ id: "new", livemode: false, type: "customer.subscription.deleted", created: nowS, data: { object: sub(user, { status: "canceled" }) } }, deps());
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
  });

  it("failed_read_changes_nothing, and the round goes on", async () => {
    const other = await createUser("rec2@example.com", "sufficiently-long-pass");
    await paidCheckout(user);
    await paidCheckout(other, "cs_2", "sub_2");
    subs.sub_2 = sub(other, { id: "sub_2", customer: "cus_2" });
    const r = await reconcileBilling(deps()); // sub_1 cannot be read
    expect(r).toMatchObject({ checked: 2, applied: 1, failed: 1 });
    expect((await getUserById(user.id))!.billing ?? null).toBeNull();
    expect(alerts.some((l) => l.startsWith("ALERT reconcile_failed"))).toBe(true);
  });

  it("another product's, another account's and an ended unapplied subscription are not applied", async () => {
    await paidCheckout(user);
    for (const over of [{ metadata: { app: "other" } }, { metadata: { app: "force-field-console", user_id: "someone-else" } }, { status: "canceled" }, { status: "trialing" }]) {
      subs.sub_1 = sub(user, over);
      expect(await reconcileUser(user.id, deps())).toBe(0);
    }
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
  });

  it("a bounded round reaches every account over successive rounds", async () => {
    const other = await createUser("rec3@example.com", "sufficiently-long-pass");
    await paidCheckout(user);
    await paidCheckout(other, "cs_2", "sub_2");
    subs.sub_1 = sub(user);
    subs.sub_2 = sub(other, { id: "sub_2", customer: "cus_2" });
    expect((await reconcileBilling(deps(), { limit: 1 })).applied).toBe(1);
    expect((await reconcileBilling(deps(), { limit: 1 })).applied).toBe(1);
    expect((await getUserById(user.id))!.tier).toBe("operator");
    expect((await getUserById(other.id))!.tier).toBe("operator");
    expect((await store.get(RECONCILE_KEY)).checked).toBe(1);
  });

  const readyEstate = async () => {
    const e = (await getEstate(user.id))!;
    e.status = "ready";
    await saveEstate(e, NOW, { owns: ["status"] as any });
  };
  const applied2 = async (status: string) =>
    handleStripeEvent({ id: "e2_" + status, livemode: false, type: "customer.subscription.updated", created: nowS - 400, data: { object: sub(user, { status }) } }, deps());
  const applied = async (status: string) =>
    handleStripeEvent({ id: "e_" + status, livemode: false, type: "customer.subscription.updated", created: nowS - 500, data: { object: sub(user, { status }) } }, deps());

  it("repairs a cancellation that reached the account but not the estate", async () => {
    await applied("active");
    await applied2("canceled");
    await readyEstate(); // as if the suspension had failed after the account was saved
    subs.sub_1 = sub(user, { status: "canceled" });
    expect(await reconcileUser(user.id, deps())).toBe(1);
    const e = (await getEstate(user.id))!;
    expect(Boolean(e.suspend_pending) || e.status === "suspended").toBe(true);
    expect(alerts.some((l) => l.startsWith("ALERT reconcile_repaired"))).toBe(true);
  });

  it("repairs a payment that reached the account but queued no estate", async () => {
    await applied("active");
    await store.delete("estates/" + user.id);
    expect(await getEstate(user.id)).toBeNull();
    subs.sub_1 = sub(user);
    expect(await reconcileUser(user.id, deps())).toBe(1);
    expect(await getEstate(user.id)).not.toBeNull();
    expect(await reconcileUser(user.id, deps())).toBe(0);
  });

  it("lists a paid purchase that ended without being applied, once", async () => {
    await paidCheckout(user);
    subs.sub_1 = sub(user, { status: "canceled" });
    await reconcileUser(user.id, deps());
    await reconcileUser(user.id, deps());
    expect(await store.get(UNAPPLIED_PURCHASES_PREFIX + "cs_1")).toMatchObject({ subscription_id: "sub_1" });
    expect(alerts.filter((l) => l.startsWith("ALERT purchase_ended_unapplied"))).toHaveLength(1);
  });

  it("an unreadable checkout session does not block the current subscription", async () => {
    await applied("active");
    await rememberCheckout(user.id, "cs_unreadable", false, null);
    subs.sub_1 = sub(user, { status: "canceled" });
    await expect(reconcileUser(user.id, deps())).rejects.toThrow();
    expect((await getUserById(user.id))!.tier).toBe("sandbox");
  });

  it("progress is saved before each account; a silent account is bounded and an unfinished run is alerted", async () => {
    const other = await createUser("rec4@example.com", "sufficiently-long-pass");
    await paidCheckout(user);
    await paidCheckout(other, "cs_2", "sub_2");
    subs.sub_2 = sub(other, { id: "sub_2", customer: "cus_2" });
    const seen: string[] = [];
    const slow = async (url: string) => {
      seen.push((await store.get(RECONCILE_KEY)).cursor);
      if (url.endsWith("/cs_1")) return new Promise<Response>(() => {}); // never answers
      return fetchImpl(url);
    };
    const r = await reconcileBilling({ ...deps(), fetchImpl: slow }, { accountMs: 100 });
    expect(r).toMatchObject({ checked: 2, applied: 1, failed: 1 });
    expect(new Set(seen).size).toBe(2);
    expect((await store.get(RECONCILE_KEY)).running).toBe(false);
    await store.setJSON(RECONCILE_KEY, { cursor: "checkout_sessions/" + user.id, running: true, started_at: NOW.toISOString() });
    await reconcileBilling(deps(), { limit: 0 });
    expect(alerts.some((l) => l.startsWith("ALERT reconcile_unfinished"))).toBe(true);
    const h = await (await health(new Request("http://portal.test/api/health"), {} as any)).json();
    expect(h.reconcile_at).toBe(NOW.toISOString());
  });

  it("the scheduled function does nothing while billing is not open", async () => {
    const saved = process.env.STRIPE_TEST_CHECKOUT;
    delete process.env.STRIPE_TEST_CHECKOUT;
    expect(await (await scheduled(new Request("http://portal.test/x"))).json()).toMatchObject({ skipped: "billing not open" });
    if (saved !== undefined) process.env.STRIPE_TEST_CHECKOUT = saved;
  });
});
