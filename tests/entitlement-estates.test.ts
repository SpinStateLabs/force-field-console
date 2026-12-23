// With the record enforced, only the record queues, provisions, resumes or stops an estate, and each of those
// decisions is traced with the record's sequence. The Fly API is an in-memory double.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import tick from "../netlify/functions/estate-tick.mts";
import { freshStore, readyEstate, type MemStore } from "./helpers";
import { ACTIVE, WINDOW, record, stubFeed, testConfig } from "./entitlement-helpers";
import { acceptRecord, entitlementConfig, setRecordFeedForTesting } from "../src/lib/entitlement-store";
import { TRACE_PREFIX } from "../src/lib/paid";
import { advanceEstate, getEstate, queueEstate, saveEstate, type Estate } from "../src/lib/estates";
import { handleStripeEvent, retryPendingSuspend } from "../src/lib/billing";
import { releaseSuspendedEstate } from "../src/lib/release";
import { stripeConfig } from "../src/lib/stripe";
import { createUser, getUserById, saveUser, type User } from "../src/lib/users";

const ENV = {
  FLY_API_TOKEN: "fo1_test", FLY_ORG_SLUG: "personal", FLY_ESTATE_IMAGE: "registry.fly.io/x:y", ESTATE_SECRET_MASTER: "master-0123456789",
  STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov",
};
const NOW = new Date("2030-01-01T00:00:00Z");

let store: MemStore;
let user: User;
let flyCalls: string[];

beforeEach(async () => {
  store = freshStore();
  Object.assign(process.env, ENV, { ENTITLEMENT_RECORD: "enforce", ENTITLEMENT_CONFIG: testConfig() });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  flyCalls = [];
  // A machine that is running until it is asked to stop.
  let state = "started";
  let config = { image: "registry.fly.io/x:y", services: [{ autostart: true }] };
  vi.stubGlobal("fetch", async (input: any, init: any = {}) => {
    const url = String(input);
    const method = String(init.method ?? "GET");
    flyCalls.push(method + " " + url);
    if (method === "POST" && url.endsWith("/stop")) state = "stopped";
    if (method === "POST" && url.endsWith("/start")) state = "started";
    if (method === "POST" && /\/machines\/m_1$/.test(url)) config = JSON.parse(init.body).config;
    return new Response(JSON.stringify({ id: "m_1", state, config, ok: true, appendable: true }), { status: 200, headers: { "content-type": "application/json" } });
  });
  // The account says it pays through Stripe: it must count for nothing.
  user = await createUser("est@example.com", "sufficiently-long-pass");
  user.tier = "sovereign";
  user.billing = { customer_id: "cus_1", subscription_id: "sub_1", status: "active", price_id: "price_sov", tier: "sovereign", current_period_end: null, updated_at: NOW.toISOString(), livemode: true };
  await saveUser(user);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRecordFeedForTesting(null);
  for (const k of [...Object.keys(ENV), "ENTITLEMENT_RECORD", "ENTITLEMENT_CONFIG", "STRIPE_TEST_MODE_PROVISIONING"]) delete process.env[k];
});

const give = (over: Record<string, unknown> = {}) => acceptRecord(entitlementConfig()!, user.id, record(user.id, over));
const runTick = () => tick(new Request("http://portal.test/tick"));
const trace = async () => ((await store.get(TRACE_PREFIX + user.id))?.decisions ?? []) as { action: string; allowed: boolean; state: string; sequence: number | null }[];
const estate = async () => (await getEstate(user.id))!;
const flyMock = () => {
  const made: string[] = [];
  return { made, fly: { createApp: async (a: string) => void made.push(a) } as any };
};
async function running(): Promise<Estate> {
  const e = await readyEstate((await getUserById(user.id))!);
  e.machine_id = "m_1";
  await saveEstate(e);
  return e;
}
const stripeEvent = () =>
  handleStripeEvent(
    { id: "evt_1", type: "customer.subscription.created", livemode: true, created: 1_900_000_000, data: { object: { id: "sub_1", status: "active", customer: "cus_1", livemode: true, items: { data: [{ price: { id: "price_sov" } }] }, metadata: { app: "force-field-console", user_id: user.id } } } },
    { cfg: stripeConfig()!, fly: null },
  );

describe("provisioning needs a record", () => {
  it("a live Stripe grant queues nothing", async () => {
    await stripeEvent();
    expect(await getEstate(user.id)).toBeNull();
  });

  it.each([["none", null], ["dormant", "past_due"], ["hold", "hold"], ["ended", "canceled"]] as const)("no provisioning with a %s record", async (state, status) => {
    if (status) await give({ status, sequence: 40 });
    const e = await queueEstate(user);
    const { fly, made } = flyMock();
    expect((await advanceEstate(e, fly)).outcome).toBe("idle");
    expect(made).toEqual([]);
    expect(await trace()).toMatchObject([{ action: "advance:create_app", allowed: false, state, sequence: status ? 40 : null }]);
  });

  it("no provisioning with a stale record, and a current one drives the step, both traced with the sequence", async () => {
    await give({ sequence: 41 });
    const e = await queueEstate(user);
    const { fly, made } = flyMock();
    vi.setSystemTime(new Date(NOW.getTime() + WINDOW * 1000));
    expect((await advanceEstate(e, fly)).outcome).toBe("idle");
    await give({ sequence: 42 });
    expect((await advanceEstate(e, fly)).outcome).toBe("progressed");
    expect(made).toHaveLength(1);
    expect((await trace()).map((d) => [d.allowed, d.state, d.sequence])).toEqual([[false, "stale", 41], [true, "entitled", 42]]);
  });

  it("a test-mode configuration spends nothing without the opt-in", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x"; // a test-mode configuration counts only beside a test key
    process.env.ENTITLEMENT_CONFIG = testConfig({ mode: "test" });
    await give({ mode: "test" });
    const e = await queueEstate(user);
    const { fly, made } = flyMock();
    expect((await advanceEstate(e, fly)).outcome).toBe("idle");
    process.env.STRIPE_TEST_MODE_PROVISIONING = "true";
    expect((await advanceEstate(e, fly)).outcome).toBe("progressed");
    expect(made).toHaveLength(1);
  });
});

describe("the tick", () => {
  it("takes a record from the feed and queues the estate", async () => {
    stubFeed().push(record(user.id, { sequence: 50 }, ACTIVE));
    expect((await runTick()).status).toBe(200);
    expect((await estate()).status).toBe("provisioning");
    expect((await trace()).find((d) => d.action === "queue")).toMatchObject({ allowed: true, sequence: 50 });
  });

  it("queues nothing from the Stripe fields alone", async () => {
    stubFeed();
    await runTick();
    expect(await getEstate(user.id)).toBeNull();
  });

  it.each([["dormant", "past_due"], ["hold", "hold"], ["ended", "canceled"]] as const)("a %s record stops the running estate and keeps its data", async (state, status) => {
    await give({ sequence: 60 });
    await running();
    await give({ status, sequence: 61 });
    await runTick();
    const e = await estate();
    expect([e.status, e.suspended_at, e.machine_id]).toEqual(["suspended", NOW.toISOString(), "m_1"]);
    expect(flyCalls.some((c) => c.endsWith("/machines/m_1/stop"))).toBe(true);
    expect(flyCalls.some((c) => c.startsWith("DELETE"))).toBe(false);
    expect((await trace()).find((d) => d.action === "stop")).toMatchObject({ allowed: false, state, sequence: 61 });
  });

  it("an ended record after a dormant one does not restart the hold", async () => {
    await give({ sequence: 70 });
    await running();
    await give({ status: "past_due", sequence: 71 });
    await runTick();
    vi.setSystemTime(new Date(NOW.getTime() + 86_400_000));
    await give({ status: "canceled", sequence: 72 });
    await runTick();
    expect((await estate()).suspended_at).toBe(NOW.toISOString());
  });

  it("a new current record brings a suspended estate back", async () => {
    await give({ sequence: 80 });
    await running();
    await give({ status: "hold", sequence: 81 });
    await runTick();
    await give({ sequence: 82 });
    await runTick();
    expect((await estate()).status).toBe("ready");
    expect((await trace()).filter((d) => d.action === "resume").at(-1)).toMatchObject({ allowed: true, sequence: 82 });
  });

  it.each([["no record", false], ["a stale record", true]])("%s neither stops nor starts an estate", async (_n, stale) => {
    if (stale) await give();
    await running();
    vi.setSystemTime(new Date(NOW.getTime() + WINDOW * 1000));
    await runTick();
    expect((await estate()).status).toBe("ready");
    const e = await estate();
    e.status = "suspended";
    e.suspended_from = "ready";
    await saveEstate(e);
    await runTick();
    await retryPendingSuspend(user.id, {} as any);
    expect((await estate()).status).toBe("suspended");
    expect(flyCalls.some((c) => c.endsWith("/start") || c.endsWith("/stop"))).toBe(false);
  });

  it("with the switch off the tick reads no record and pulls nothing", async () => {
    await running();
    await give({ status: "hold" });
    const pull = vi.fn(async () => []);
    setRecordFeedForTesting({ pull });
    delete process.env.ENTITLEMENT_RECORD;
    await runTick();
    expect((await estate()).status).toBe("ready");
    expect(pull).not.toHaveBeenCalled();
    expect(await trace()).toEqual([]);
  });
});

describe("a decision trace that cannot be written", () => {
  /** An account with a subscription-less record and an estate in the given state. */
  async function account(email: string, status: "suspended" | "ready", pending = false) {
    const u = await createUser(email, "sufficiently-long-pass");
    await acceptRecord(entitlementConfig()!, u.id, record(u.id));
    const e = await readyEstate(u);
    e.status = status;
    if (status === "suspended") e.suspended_from = "ready";
    if (pending) e.suspend_pending = { reason: "test", since: NOW.toISOString(), attempts: 0, last_error: "", next_retry_at: null, failed: false };
    await saveEstate(e);
    return u;
  }
  function breakTraceOf(userId: string) {
    for (const name of ["setJSONIfNew", "setJSONIfMatch"] as const) {
      const real = (store[name] as any).bind(store);
      (store as any)[name] = async (key: string, ...rest: unknown[]) => {
        if (key === TRACE_PREFIX + userId) throw new Error("trace storage down");
        return real(key, ...rest);
      };
    }
  }

  it("holds that account's estate and leaves the rest of the tick running", async () => {
    const broken = await account("broken@example.com", "suspended");
    const fine = await account("fine@example.com", "suspended");
    const stopping = await account("stopping@example.com", "ready", true);
    await acceptRecord(entitlementConfig()!, stopping.id, record(stopping.id, { status: "hold" }));
    breakTraceOf(broken.id);
    const res = await runTick();
    expect(res.status).toBe(200);
    expect((await getEstate(broken.id))!.status).toBe("suspended");
    expect((await getEstate(fine.id))!.status).toBe("ready");
    expect((await getEstate(stopping.id))!).toMatchObject({ status: "suspended", suspend_pending: null });
    expect(await store.get("ops/suspend_failed")).not.toBeNull(); // the tick reached its counters
  });

  it("does not hold back a stop the record orders", async () => {
    await give();
    await running();
    await give({ status: "hold" });
    breakTraceOf(user.id);
    expect((await runTick()).status).toBe(200);
    expect((await estate()).status).toBe("suspended");
  });

  it("does not provision", async () => {
    await give();
    const e = await queueEstate(user);
    breakTraceOf(user.id);
    const { fly, made } = flyMock();
    expect((await advanceEstate(e, fly)).outcome).toBe("idle");
    expect(made).toEqual([]);
  });
});

describe("releasing a suspended estate", () => {
  const gone = { getApp: async () => null, listAppNames: async () => [] } as any;
  async function suspended() {
    const e = await readyEstate((await getUserById(user.id))!);
    e.status = "suspended";
    await saveEstate(e);
    const u = (await getUserById(user.id))!;
    u.billing!.status = "canceled"; // the stored tier stays sovereign
    await saveUser(u);
    vi.setSystemTime(new Date(NOW.getTime() + 10 * 60_000));
  }

  it("needs a verified record that removes the estate", async () => {
    await suspended();
    await expect(releaseSuspendedEstate(user.id, gone)).rejects.toMatchObject({ code: "billing_active" });
    await give({ status: "canceled" });
    expect((await releaseSuspendedEstate(user.id, gone)).released).toBe(true);
  });
});
