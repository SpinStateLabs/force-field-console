// Force-Field Console — Stripe billing client.
//
// Plain REST over fetch (form-encoded requests, JSON responses); no SDK, so
// every call is mockable with a stubbed fetch and nothing is bundled that the
// functions do not use. Webhook signatures are verified by hand per Stripe's
// documented scheme (t=<ts>,v1=<hmac-sha256 hex of "<ts>.<raw body>">).
//
// Billing is CONFIGURED only when all four variables are set:
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_OPERATOR,
//   STRIPE_PRICE_SOVEREIGN
// Otherwise stripeConfig() is null and the billing endpoints answer
// 501 billing_not_configured — the honest state, never a half-wired one.

import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./store";
import type { Tier } from "./users";

export const STRIPE_API = "https://api.stripe.com";
export const SIGNATURE_TOLERANCE_S = 300;

export type PaidTier = Exclude<Tier, "sandbox">;

/**
 * The Stripe account is shared with other products. Every object this service creates carries
 * metadata[app]=APP_TAG, and only objects that carry it are acted on.
 */
export const APP_TAG = "force-field-console";

export function isOurs(obj: { metadata?: Record<string, string> | null } | null | undefined): boolean {
  return obj?.metadata?.app === APP_TAG;
}

export type StripeConfig = {
  secret_key: string;
  webhook_secret: string;
  /** The Price each tier is SOLD at (Checkout). */
  prices: Record<PaidTier, string>;
  /**
   * Further Price ids that also map to the tier (audit H1): older prices kept by existing
   * subscribers after a price change, other intervals. Optional: STRIPE_PRICE_<TIER>_ACCEPTED,
   * comma separated. Never used for Checkout.
   */
  accepted?: Record<PaidTier, string[]>;
  /**
   * This service's own customer portal configuration (STRIPE_PORTAL_CONFIGURATION), passed on every portal
   * session: the account's default configuration is shared with other products and is never used. Without it
   * nothing is sold and no portal is opened.
   */
  portal_configuration?: string;
};

function priceList(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Price ids configured for BOTH tiers (primary or accepted), sorted; empty for a sound configuration. */
export function sharedPriceIds(cfg: StripeConfig): string[] {
  const operatorIds = new Set([cfg.prices.operator, ...(cfg.accepted?.operator ?? [])]);
  return [...new Set([cfg.prices.sovereign, ...(cfg.accepted?.sovereign ?? [])].filter((id) => operatorIds.has(id)))].sort();
}

/** Shared-id sets already alerted in this process (stripeConfig runs on every billing and health request). */
const sharedPriceAlerted = new Set<string>();

/**
 * The billing configuration, or null when any of the four required variables is missing. A price id configured for
 * both tiers is a configuration error, but billing stays ON: the shared id maps to no tier (tierForPrice), every other
 * price and every cancellation keeps working, Checkout refuses a tier whose own sale price is shared (billing.mts),
 * /api/health reports price_config_shared, and one ALERT line per process says so (no ids in the log).
 */
export function stripeConfig(): StripeConfig | null {
  const secret_key = env("STRIPE_SECRET_KEY");
  const webhook_secret = env("STRIPE_WEBHOOK_SECRET");
  const operator = env("STRIPE_PRICE_OPERATOR");
  const sovereign = env("STRIPE_PRICE_SOVEREIGN");
  if (!secret_key || !webhook_secret || !operator || !sovereign) return null;
  const cfg: StripeConfig = { secret_key, webhook_secret, prices: { operator, sovereign } };
  const accepted = { operator: priceList(env("STRIPE_PRICE_OPERATOR_ACCEPTED")), sovereign: priceList(env("STRIPE_PRICE_SOVEREIGN_ACCEPTED")) };
  if (accepted.operator.length || accepted.sovereign.length) cfg.accepted = accepted;
  const portal = env("STRIPE_PORTAL_CONFIGURATION");
  if (portal) cfg.portal_configuration = portal;
  const shared = sharedPriceIds(cfg);
  if (shared.length && !sharedPriceAlerted.has(shared.join(","))) {
    sharedPriceAlerted.add(shared.join(","));
    console.error("ALERT price_config_shared", JSON.stringify({ key: "price_config_shared", shared_ids: shared.length, sale_price_shared: shared.includes(operator) || shared.includes(sovereign) }));
  }
  return cfg;
}

/**
 * Map a Stripe price id to a paid tier; null for an unknown price. A price id configured for
 * BOTH tiers (primary or accepted) is ambiguous and maps to no tier: never guess an entitlement.
 */
export function tierForPrice(cfg: StripeConfig, priceId: string | null | undefined): PaidTier | null {
  if (!priceId) return null;
  const tiers = (["operator", "sovereign"] as const).filter((t) => priceId === cfg.prices[t] || (cfg.accepted?.[t] ?? []).includes(priceId));
  return tiers.length === 1 ? tiers[0] : null;
}

export class StripeError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** application/x-www-form-urlencoded, Stripe style (bracketed nested keys are literal). */
export function encodeForm(params: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
  }
  return parts.join("&");
}

export async function stripeRequest(
  cfg: StripeConfig,
  method: "GET" | "POST",
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
  fetchImpl: FetchLike = fetch,
  idempotencyKey?: string,
): Promise<any> {
  const headers: Record<string, string> = { authorization: `Bearer ${cfg.secret_key}` };
  if (idempotencyKey && method === "POST") headers["idempotency-key"] = idempotencyKey;
  let body: string | undefined;
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = encodeForm(params ?? {});
  }
  const url = STRIPE_API + path + (method === "GET" && params ? "?" + encodeForm(params) : "");
  let res: Response;
  try {
    res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(15000) });
  } catch (e: any) {
    throw new StripeError(0, "stripe_unreachable", `Stripe could not be reached (${e?.name ?? "error"}).`);
  }
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new StripeError(
      res.status,
      parsed?.error?.code ?? "stripe_error",
      parsed?.error?.message ?? `Stripe answered HTTP ${res.status}.`,
    );
  }
  return parsed;
}

export type CheckoutArgs = {
  user_id: string;
  email: string;
  customer_id?: string | null;
  tier: PaidTier;
  success_url: string;
  cancel_url: string;
  /** Stripe Idempotency-Key for the session creation (derived from the checkout claim token). */
  idempotency_key?: string;
};

/** Create a subscription Checkout Session; returns its hosted URL. */
export async function createCheckoutSession(
  cfg: StripeConfig,
  args: CheckoutArgs,
  fetchImpl: FetchLike = fetch,
): Promise<{ id: string; url: string }> {
  const params: Record<string, string | number> = {
    mode: "subscription",
    "line_items[0][price]": cfg.prices[args.tier],
    "line_items[0][quantity]": 1,
    success_url: args.success_url,
    cancel_url: args.cancel_url,
    client_reference_id: args.user_id,
    "metadata[user_id]": args.user_id,
    "metadata[tier]": args.tier,
    "subscription_data[metadata][user_id]": args.user_id,
    "subscription_data[metadata][tier]": args.tier,
    "metadata[app]": APP_TAG,
    "subscription_data[metadata][app]": APP_TAG,
    // Tax is calculated on every sale, which needs the billing address.
    "automatic_tax[enabled]": "true",
    billing_address_collection: "required",
  };
  if (args.customer_id) {
    params.customer = args.customer_id;
    params["customer_update[address]"] = "auto";
  } else params.customer_email = args.email;
  const session = await stripeRequest(cfg, "POST", "/v1/checkout/sessions", params, fetchImpl, args.idempotency_key);
  if (!session?.url || !session?.id) {
    throw new StripeError(502, "stripe_bad_response", "Stripe returned a Checkout Session without a URL.");
  }
  return { id: session.id, url: session.url };
}

/** Create a Customer Portal session (plan changes, payment method, cancel). */
export async function createPortalSession(
  cfg: StripeConfig,
  customer_id: string,
  return_url: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ url: string }> {
  if (!cfg.portal_configuration) throw new StripeError(501, "billing_not_configured", "No portal configuration is set.");
  const params = { customer: customer_id, return_url, configuration: cfg.portal_configuration };
  const s = await stripeRequest(cfg, "POST", "/v1/billing_portal/sessions", params, fetchImpl);
  if (!s?.url) throw new StripeError(502, "stripe_bad_response", "Stripe returned a portal session without a URL.");
  return { url: s.url };
}

export type StripeCheckoutSession = { id: string; status?: string; subscription?: string | null };

export async function getCheckoutSession(cfg: StripeConfig, id: string, fetchImpl: FetchLike = fetch): Promise<StripeCheckoutSession> {
  return (await stripeRequest(cfg, "GET", `/v1/checkout/sessions/${encodeURIComponent(id)}`, undefined, fetchImpl)) as StripeCheckoutSession;
}

/** Close an open Checkout Session so that it can no longer be paid. */
export async function expireCheckoutSession(cfg: StripeConfig, id: string, fetchImpl: FetchLike = fetch): Promise<void> {
  await stripeRequest(cfg, "POST", `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {}, fetchImpl);
}

export type StripeSubscription = {
  livemode?: boolean;
  id: string;
  status: string;
  customer: string;
  items?: { data?: { price?: { id?: string }; current_period_end?: number }[] };
  current_period_end?: number;
  metadata?: Record<string, string>;
};

export async function getSubscription(cfg: StripeConfig, id: string, fetchImpl: FetchLike = fetch): Promise<StripeSubscription> {
  return (await stripeRequest(cfg, "GET", `/v1/subscriptions/${encodeURIComponent(id)}`, undefined, fetchImpl)) as StripeSubscription;
}

/** All of a customer's subscriptions (any status, first 100: one customer never has more here). */
export async function listCustomerSubscriptions(cfg: StripeConfig, customer: string, fetchImpl: FetchLike = fetch): Promise<StripeSubscription[]> {
  const r = await stripeRequest(cfg, "GET", "/v1/subscriptions", { customer, status: "all", limit: 100 }, fetchImpl);
  return Array.isArray(r?.data) ? (r.data as StripeSubscription[]) : [];
}

/**
 * The price id that decides the tier. Without a config: the first item's (as before). With a config (audit L3): the
 * item whose price maps to a tier, wherever it sits (an add-on item may come first); items of two DIFFERENT tiers are
 * ambiguous and give null (maps to no tier, never a guess); no item maps: the first item's id, so the unmatched price
 * is the one alerted.
 */
export function subscriptionPriceId(sub: StripeSubscription, cfg?: StripeConfig): string | null {
  const first = sub.items?.data?.[0]?.price?.id ?? null;
  if (!cfg) return first;
  const mapped = (sub.items?.data ?? []).map((i) => i.price?.id).filter((id): id is string => Boolean(id) && tierForPrice(cfg, id) !== null);
  if (mapped.length === 0) return first;
  return new Set(mapped.map((id) => tierForPrice(cfg, id))).size === 1 ? mapped[0] : null;
}

/** Period end as unix seconds; newer API versions carry it on the item. */
export function subscriptionPeriodEnd(sub: StripeSubscription): number | null {
  const top = sub.current_period_end;
  if (typeof top === "number") return top;
  const item = sub.items?.data?.[0]?.current_period_end;
  return typeof item === "number" ? item : null;
}

/** Statuses under which the paid tier is granted (past_due rides Stripe's retry window). There is no trial. */
export const GRANTING_STATUSES = new Set(["active", "past_due"]);

/**
 * Statuses under which a subscription on an UNKNOWN price keeps the tier the user already has
 * (audit H1). Narrower than GRANTING_STATUSES on purpose (fail closed): an unknown price never
 * grants a tier, and past_due on an unknown price is not kept.
 */
export const KEEP_ON_UNKNOWN_PRICE_STATUSES = new Set(["active"]);

export function parseSignatureHeader(header: string | null): { t: number; v1: string[] } | null {
  if (!header) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = Number(v);
    else if (k === "v1") v1.push(v);
  }
  if (t === null || !Number.isFinite(t) || v1.length === 0) return null;
  return { t, v1 };
}

/**
 * Verify a Stripe-Signature header against the RAW request body.
 * Constant-time comparison; rejects timestamps outside the tolerance.
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowS: number = Math.floor(Date.now() / 1000),
  toleranceS: number = SIGNATURE_TOLERANCE_S,
): boolean {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  if (Math.abs(nowS - parsed.t) > toleranceS) return false;
  const expected = createHmac("sha256", secret).update(`${parsed.t}.${rawBody}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const sig of parsed.v1) {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf)) return true;
  }
  return false;
}

/** Build a Stripe-Signature header (tests and local rehearsal only). */
export function signPayload(rawBody: string, secret: string, tS: number): string {
  const v1 = createHmac("sha256", secret).update(`${tS}.${rawBody}`).digest("hex");
  return `t=${tS},v1=${v1}`;
}

/** Opt-in for Fly provisioning on Stripe TEST-mode events. Only the exact value "true" enables it; default off. */
export const TEST_MODE_PROVISIONING_VAR = "STRIPE_TEST_MODE_PROVISIONING";

/** Setting used by our own billing test runs; it is not set on the public site. */
export const TEST_CHECKOUT_VAR = "STRIPE_TEST_CHECKOUT";

/** Whether billing actions are available on this deployment: a RESTRICTED live-mode key, or the test setting. */
export function checkoutOpen(secretKey: string | null | undefined): boolean {
  return /^rk_live_/.test(secretKey ?? "") || env(TEST_CHECKOUT_VAR) === "true";
}

/** Whether the deployed key works on live-mode objects. */
export function liveKey(secretKey: string | null | undefined): boolean {
  return /^(?:sk|rk)_live_/.test(secretKey ?? "");
}

/**
 * Whether a stored billing record belongs to the mode this deployment works in. A record of the other mode is
 * treated as absent. A record with no stored mode was written before the mode was kept: it counts in test mode only.
 */
export function sameMode(billing: { livemode?: boolean } | null | undefined, secretKey: string | null | undefined): boolean {
  return Boolean(billing) && (billing!.livemode === true) === liveKey(secretKey);
}

/** Whether a Stripe event is applied on this deployment: a live-mode event, or the test setting. */
export function eventAccepted(livemode: unknown): boolean {
  return livemode === true || env(TEST_CHECKOUT_VAR) === "true";
}

/** The tier an account may use, from its stored record and this deployment's billing mode. The record is not rewritten. */
export function effectiveTier(user: { tier: Tier; billing?: { test_mode?: true; livemode?: boolean } | null }): Tier {
  if (user.billing && liveKey(env("STRIPE_SECRET_KEY")) && user.billing.livemode !== true) return "sandbox";
  return user.billing?.test_mode === true && env(TEST_CHECKOUT_VAR) !== "true" ? "sandbox" : user.tier;
}
