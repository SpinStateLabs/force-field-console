// The live check's proof of receipt: only an event with a valid signature, accepted here, shows on health.
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import billing from "../netlify/functions/billing.mts";
import health from "../netlify/functions/health.mts";
import { freshStore } from "./helpers";
import { signPayload } from "../src/lib/stripe";

const ENV = { STRIPE_SECRET_KEY: "rk_live_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_OPERATOR: "price_op", STRIPE_PRICE_SOVEREIGN: "price_sov" };
const hash = (id: string) => createHash("sha256").update(id).digest("hex");

const send = async (id: string, secret: string, livemode = true) => {
  const raw = JSON.stringify({ id, livemode, type: "checkout.session.expired", data: { object: { id: "cs_1" } } });
  const header = signPayload(raw, secret, Math.floor(Date.now() / 1000));
  return billing(new Request("http://portal.test/api/billing/webhook", { method: "POST", headers: { "stripe-signature": header }, body: raw }), {} as any);
};
const seen = async () => (await (await health(new Request("http://portal.test/api/health"), {} as any)).json()).webhook_check_seen;

let saved: string | undefined;
beforeEach(() => {
  freshStore();
  Object.assign(process.env, ENV);
  saved = process.env.STRIPE_TEST_CHECKOUT;
  delete process.env.STRIPE_TEST_CHECKOUT;
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  if (saved !== undefined) process.env.STRIPE_TEST_CHECKOUT = saved;
});

describe("webhook check record", () => {
  it("shows a verified live check event, once, and nothing else", async () => {
    expect(await seen()).toEqual([]);
    expect((await send("evt_bad", "whsec_other")).status).toBe(400);
    expect((await send("evt_test", "whsec_test", false)).status).toBe(200);
    expect(await seen()).toEqual([]);
    expect((await send("evt_ok", "whsec_test")).status).toBe(200);
    expect((await send("evt_ok", "whsec_test")).status).toBe(200);
    expect(await seen()).toEqual([hash("evt_ok")]);
  });
});
