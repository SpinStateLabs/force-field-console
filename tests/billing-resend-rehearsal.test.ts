// Rehearsal for the alert runbook (local stand-in): what re-sending a Stripe event does to an account's tier.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import billing from "../netlify/functions/billing.mts";
import { freshStore } from "./helpers";
import { createUser, getUserById, type User } from "../src/lib/users";
import { signPayload } from "../src/lib/stripe";

const ENV = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov" };
let user: User;
let saved: string | undefined;

const send = async (id: string, status: string, created: number) => {
  const raw = JSON.stringify({ id, livemode: false, created, type: "customer.subscription.updated", data: { object: { id: "sub_1", status, customer: "cus_1", items: { data: [{ price: { id: "price_op" }, current_period_end: 1_900_000_000 }] }, metadata: { app: "force-field-console", user_id: user.id } } } });
  const header = signPayload(raw, "whsec_test", Math.floor(Date.now() / 1000));
  const res = await billing(new Request("http://portal.test/api/billing/webhook", { method: "POST", headers: { "stripe-signature": header }, body: raw }), {} as any);
  const body = await res.json();
  const tier = (await getUserById(user.id))!.tier;
  console.log(`REHEARSAL ${id} ${status} created=${created} -> HTTP ${res.status} ${JSON.stringify(body)} | tier now ${tier}`);
  return { body, tier };
};

beforeEach(async () => {
  freshStore();
  Object.assign(process.env, ENV);
  saved = process.env.STRIPE_TEST_CHECKOUT;
  process.env.STRIPE_TEST_CHECKOUT = "true";
  user = await createUser("rehearsal@example.com", "sufficiently-long-pass");
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  if (saved === undefined) delete process.env.STRIPE_TEST_CHECKOUT;
  else process.env.STRIPE_TEST_CHECKOUT = saved;
});

describe("re-sending an event", () => {
  it("an event that never arrived changes the tier when it is sent", async () => {
    const first = await send("evt_missed", "active", 1000);
    expect(first.tier).toBe("operator");
  });

  it("an event already handled changes nothing when re-sent; a newer event for the same subscription does", async () => {
    expect((await send("evt_seen", "incomplete", 1000)).tier).toBe("sandbox");
    const again = await send("evt_seen", "active", 1000); // even if it now said active
    expect(again.body.duplicate).toBe(true);
    expect(again.tier).toBe("sandbox");
    expect((await send("evt_newer", "active", 2000)).tier).toBe("operator");
  });

  it("an event older than what is already applied changes nothing", async () => {
    await send("evt_cancel", "canceled", 3000);
    expect((await send("evt_old", "active", 2000)).tier).toBe("sandbox");
  });
});
