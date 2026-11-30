// billing.mts — Force-Field Console v0.2.0
// Stripe billing: Checkout Session creation, Customer Portal sessions, and the
// signed webhook that is the only writer of paid tiers. Every endpoint answers
// 501 billing_not_configured until the four STRIPE_* variables are set — never
// a half-wired path. Never log request bodies, signatures or keys.
import type { Context, Config } from "@netlify/functions";
import { readSession } from "../../src/lib/session";
import { getUserById } from "../../src/lib/users";
import type { User } from "../../src/lib/users";
import { env } from "../../src/lib/store";
import {
  GRANTING_STATUSES,
  StripeError,
  checkoutOpen,
  createCheckoutSession,
  eventAccepted,
  createPortalSession,
  expireCheckoutSession,
  getCheckoutSession,
  getSubscription,
  liveKey,
  sameMode,
  stripeConfig,
  tierForPrice,
  verifyStripeSignature,
} from "../../src/lib/stripe";
import { checkoutIdempotencyKey, checkoutVersion, claimCheckout, claimEvent, eventDone, handleStripeEvent, holdsCheckout, lastCheckout, markProcessed, recordUnappliedPurchase, recordWebhookCheck, WEBHOOK_CHECK_TYPE, rememberCheckout, releaseCheckout, releaseEvent } from "../../src/lib/billing";
import { flyClientOrNull } from "../../src/lib/fly";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function err(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

/** Subscription statuses that are final in Stripe: such a purchase is over, whether or not it was ever applied. */
const ENDED = new Set(["canceled", "incomplete_expired"]);

const NOT_CONFIGURED = "Payments are not configured on this deployment yet; paid tiers are not for sale here.";
const NOT_OPEN = "Paid plans are not open on this deployment yet.";

async function requireUser(req: Request): Promise<User | null> {
  const userId = await readSession(req);
  return userId ? await getUserById(userId) : null;
}

/** The site's own origin for Stripe redirects: Netlify's URL variable, else the request origin. */
export function siteOrigin(req: Request): string {
  const configured = env("URL");
  if (configured && /^https?:\/\//.test(configured)) return configured.replace(/\/+$/, "");
  return new URL(req.url).origin;
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const pathname = new URL(req.url).pathname;
  if (req.method !== "POST") {
    return err(405, "method_not_allowed", "Use POST for this endpoint.");
  }
  const cfg = stripeConfig();

  // --- Stripe -> portal: signed webhook (no session; signature is the auth) ---
  if (pathname === "/api/billing/webhook") {
    if (!cfg) return err(501, "billing_not_configured", NOT_CONFIGURED);
    const raw = await req.text();
    if (!verifyStripeSignature(raw, req.headers.get("stripe-signature"), cfg.webhook_secret)) {
      return err(400, "bad_signature", "Stripe-Signature verification failed.");
    }
    let event: any;
    try {
      event = JSON.parse(raw);
    } catch {
      return err(400, "bad_json", "Webhook body must be JSON.");
    }
    if (typeof event?.id !== "string" || typeof event?.type !== "string") {
      return err(400, "bad_event", "Webhook body is not a Stripe event.");
    }
    // An event this deployment does not apply is acknowledged (so it is not sent again) and changes nothing.
    if (!eventAccepted(event.livemode)) return json(200, { received: true, ignored: true });
    if (event.type === WEBHOOK_CHECK_TYPE) {
      try {
        await recordWebhookCheck(event.id);
      } catch (e: any) {
        console.error("billing webhook: could not record the check event -", e?.message ?? e);
        return err(500, "webhook_failed", "The event could not be applied; Stripe will retry.");
      }
    }
    // Create-only claim: a redelivery (or a concurrent delivery) of the same event id is a no-op.
    if (!(await claimEvent(event.id, event.type))) {
      // Only a "done" record is a duplicate. A claim still "processing" may belong to a delivery
      // that was killed (no finally runs); a 2xx here would make Stripe stop retrying and lose the
      // event. Answer non-2xx so Stripe retries; once the claim is stale its retry takes it over.
      if (await eventDone(event.id)) return json(200, { received: true, duplicate: true });
      return err(409, "event_in_progress", "This event is still being applied; Stripe will retry.");
    }
    try {
      const outcome = await handleStripeEvent(event, { cfg, fly: flyClientOrNull() });
      await markProcessed(event.id, event.type);
      return json(200, { received: true, ...outcome });
    } catch (e: any) {
      // A 5xx makes Stripe retry; release the claim so that retry can apply the event.
      await releaseEvent(event.id).catch((re: any) =>
        console.error("billing webhook: RELEASE of the claim failed for", event.id, "- the retry takes it over after 10 min:", re?.message ?? re),
      );
      console.error("billing webhook: handling failed for", event.type, "-", e?.message ?? e);
      return err(500, "webhook_failed", "The event could not be applied; Stripe will retry.");
    }
  }

  // --- portal user -> Stripe: session-authenticated ---
  const user = await requireUser(req);
  if (!user) return err(401, "unauthenticated", "Sign in to manage billing.");
  if (!cfg) return err(501, "billing_not_configured", NOT_CONFIGURED);
  const origin = siteOrigin(req);

  try {
    if (pathname === "/api/billing/checkout") {
      let body: any;
      try {
        body = await req.json();
      } catch {
        return err(400, "bad_json", "Request body must be valid JSON.");
      }
      const tier = body?.tier;
      if (tier !== "operator" && tier !== "sovereign") {
        return err(400, "bad_tier", "tier must be \"operator\" or \"sovereign\".");
      }
      // A sale price that is also configured for the other tier maps to no tier: selling it would take money and
      // grant nothing. Refuse that tier until STRIPE_PRICE_* is fixed (ALERT price_config_shared is in the log).
      if (tierForPrice(cfg, cfg.prices[tier as "operator" | "sovereign"]) !== tier) {
        return err(501, "billing_not_configured", NOT_CONFIGURED);
      }
      if (!checkoutOpen(cfg.secret_key)) {
        return err(501, "billing_not_open", NOT_OPEN);
      }
      // A buyer must be able to cancel: without our own portal configuration nothing is sold.
      if (!cfg.portal_configuration) return err(501, "billing_not_configured", NOT_CONFIGURED);
      // A record of the other Stripe mode (a rehearsal) neither blocks nor serves a purchase.
      const billing = sameMode(user.billing, cfg.secret_key) ? user.billing! : null;
      if (billing?.subscription_id && GRANTING_STATUSES.has(billing.status)) {
        return err(409, "already_subscribed", "You already have a subscription; use Manage billing to change plans.");
      }
      // Create-only, short-TTL claim per user: two concurrent requests (a double click, two tabs)
      // must not each open a Stripe Checkout Session and risk two subscriptions.
      const claim = await claimCheckout(user.id);
      if (!claim) {
        return err(409, "checkout_in_progress", "A checkout for this account was just started; finish it, or try again in a minute.");
      }
      try {
        // At most one payable session per account: close the open one; refuse while a paid one is not yet applied.
        // A failing read refuses the sale (StripeError, 502).
        const version = await checkoutVersion(user.id); // read before the record, so a later write by another shows
        const last = await lastCheckout(user.id);
        if (last && last.livemode === liveKey(cfg.secret_key)) {
          const prev = await getCheckoutSession(cfg, last.id);
          if (prev.status === "open") await expireCheckoutSession(cfg, last.id);
          else if (prev.status === "complete" && prev.subscription && billing?.subscription_id !== prev.subscription
            && ENDED.has((await getSubscription(cfg, prev.subscription)).status)) {
            await recordUnappliedPurchase(user.id, last.id, prev.subscription); // listed before another sale is made
          } else if (prev.status !== "expired" && !(prev.status === "complete" && billing?.subscription_id === prev.subscription)) {
            console.error("ALERT checkout_unresolved", JSON.stringify({ key: "checkout_unresolved", user_id: user.id, session_id: last.id, status: prev.status ?? null }));
            await releaseCheckout(user.id, claim).catch(() => {});
            return err(409, "payment_pending", "A payment for this account is still being processed; contact support if your plan does not appear.");
          }
        }
        const session = await createCheckoutSession(cfg, {
          user_id: user.id,
          email: user.email,
          customer_id: billing?.customer_id ?? null,
          tier,
          success_url: origin + "/app.html?checkout=success",
          cancel_url: origin + "/app.html?checkout=cancelled",
          // the same key for a retry of a failed attempt; a new one once an earlier session exists
          idempotency_key: checkoutIdempotencyKey(user.id, tier, billing?.customer_id ?? null, new Date(), last?.id ?? null),
        });
        // A slow request may have lost its claim, or another may have recorded a session since this one read the
        // record: then its session is closed, nothing is overwritten and no address is handed out.
        const mine = (await holdsCheckout(user.id, claim))
          && (await rememberCheckout(user.id, session.id, liveKey(cfg.secret_key), version))
          && (await holdsCheckout(user.id, claim));
        if (!mine) {
          await expireCheckoutSession(cfg, session.id);
          return err(409, "checkout_in_progress", "Another request for this account took over; try again in a minute.");
        }
        return json(200, { url: session.url });
      } catch (e) {
        // No session was created: free the claim so the user can retry at once.
        await releaseCheckout(user.id, claim).catch(() => {});
        throw e;
      }
    }

    if (pathname === "/api/billing/portal") {
      if (!checkoutOpen(cfg.secret_key)) {
        return err(501, "billing_not_open", NOT_OPEN);
      }
      if (!cfg.portal_configuration) return err(501, "billing_not_configured", NOT_CONFIGURED);
      const record = sameMode(user.billing, cfg.secret_key) ? user.billing! : null;
      if (!record?.customer_id) {
        return err(404, "no_billing_account", "No billing account yet; start a subscription first.");
      }
      const portal = await createPortalSession(cfg, record.customer_id, origin + "/app.html");
      return json(200, { url: portal.url });
    }
  } catch (e: any) {
    if (e instanceof StripeError) {
      return err(502, "stripe_error", `Stripe refused the request: ${e.message}`);
    }
    throw e;
  }

  return err(404, "not_found", "Unknown billing endpoint.");
};

export const config: Config = {
  path: ["/api/billing/checkout", "/api/billing/portal", "/api/billing/webhook"],
};
