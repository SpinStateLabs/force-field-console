// health.mts — Force-Field Console v0.2.0
// Liveness probe plus the deployment's capability flags. Each flag reports
// whether the variables for that capability are SET — it does not probe
// Stripe, Fly or the engine (Declared, not Enforced). The landing page renders
// its honest note from these flags, so the copy can never claim more than the
// deployment is configured for.
import type { Context, Config } from "@netlify/functions";
import { env, portalStore, storeScope } from "../../src/lib/store";
import { SIGNUP_VAR, signupOpen } from "../../src/lib/signup";
import { checkoutOpen, sharedPriceIds, stripeConfig } from "../../src/lib/stripe";
import { BILLING_FLAGS_KEY, RECONCILE_KEY, TEST_MODE_PROVISIONING_VAR, WEBHOOK_CHECK_KEY } from "../../src/lib/billing";
import { flyConfig } from "../../src/lib/fly";

/** 0.2.3: the first version that carries the Stripe test-mode guard (PR 21) and reports it below. */
export const PORTAL_VERSION = "0.2.3";

/**
 * Stripe mode from the secret key's PREFIX only (sk_/rk_ + test_/live_); the key itself never leaves this function.
 * null when billing is not configured or the prefix is not one Stripe documents (unknown, never guessed).
 */
export function stripeMode(secretKey: string | null | undefined): "test" | "live" | null {
  const m = /^(?:sk|rk)_(test|live)_/.exec(secretKey ?? "");
  return m ? (m[1] as "test" | "live") : null;
}

/**
 * The deployed commit, from the Netlify build variable COMMIT_REF, as a lower-case hex SHA only (7 to 40 chars).
 * Anything else (unset, empty, a ref name, text) reports "unknown": nothing but a SHA ever leaves this function.
 * Netlify documents COMMIT_REF as a build variable; whether it is visible to a function at runtime is confirmed
 * by the proof in docs/release.md, and "unknown" is the honest answer until it is.
 */
export function deployCommit(raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  return /^[0-9a-f]{7,40}$/.test(v) ? v : "unknown";
}

export default async (req: Request, _context: Context): Promise<Response> => {
  if (req.method !== "GET") {
    return new Response(
      JSON.stringify({ error: { code: "method_not_allowed", message: "Use GET for this endpoint." } }),
      { status: 405, headers: { "content-type": "application/json" } },
    );
  }

  // Whether any estate's suspension could not be completed (a machine still runs). One small
  // record kept by the scheduled tick; this unauthenticated endpoint never scans the estates and
  // exposes a boolean only. null when unknown (no tick has run yet / unreadable).
  let suspendFailed: boolean | null = null;
  let resumeFailed: boolean | null = null;
  let machineStopped: boolean | null = null;
  let provisionFailed: boolean | null = null;
  try {
    const rec = (await (await portalStore()).get("ops/suspend_failed", { type: "json" })) as { count?: number; resume_failed?: number; machine_stopped?: number; provision_failed?: number } | null;
    suspendFailed = rec ? Number(rec.count ?? 0) > 0 : null;
    resumeFailed = rec ? Number(rec.resume_failed ?? 0) > 0 : null;
    machineStopped = rec ? Number(rec.machine_stopped ?? 0) > 0 : null;
    provisionFailed = rec ? Number(rec.provision_failed ?? 0) > 0 : null;
  } catch {
    suspendFailed = null;
    resumeFailed = null;
    machineStopped = null;
    provisionFailed = null;
  }

  // Billing states an operator must look at (audit H1, H3): one small record written by the webhook, read here as
  // booleans only (no ids leave this endpoint, nothing is listed). Absent record = nothing flagged; null when unreadable.
  let unmatchedPrice: boolean | null = null;
  let unmatchedEvents: boolean | null = null;
  try {
    const f = (await (await portalStore()).get(BILLING_FLAGS_KEY, { type: "json" })) as { unmatched_price_users?: unknown[]; unmatched_events?: unknown[]; unmatched_events_dropped?: number } | null;
    unmatchedPrice = (f?.unmatched_price_users?.length ?? 0) > 0;
    unmatchedEvents = (f?.unmatched_events?.length ?? 0) > 0 || Number(f?.unmatched_events_dropped ?? 0) > 0;
  } catch {
    unmatchedPrice = null;
    unmatchedEvents = null;
  }

  // Hashes of the ids of recent check events that arrived with a valid signature (the live check compares its own).
  let webhookCheckSeen: string[] | null = null;
  try {
    const rec = (await (await portalStore()).get(WEBHOOK_CHECK_KEY, { type: "json" })) as { seen?: string[] } | null;
    webhookCheckSeen = rec?.seen ?? [];
  } catch {
    webhookCheckSeen = null;
  }

  // The scheduled reconcile: when it last wrote, and whether that run failed on anything. null = never ran or unreadable.
  let reconcileAt: string | null = null;
  let reconcileFailed: boolean | null = null;
  try {
    const rec = (await (await portalStore()).get(RECONCILE_KEY, { type: "json" })) as { at?: string; failed?: number } | null;
    reconcileAt = rec?.at ?? null;
    reconcileFailed = rec ? Number(rec.failed ?? 0) > 0 : null;
  } catch {
    reconcileAt = null;
    reconcileFailed = null;
  }

  const billingCfg = stripeConfig();
  return new Response(
    JSON.stringify({
      ok: true,
      suspend_failed: suspendFailed,
      resume_failed: resumeFailed,
      machine_stopped: machineStopped,
      provision_failed: provisionFailed,
      unmatched_price: unmatchedPrice,
      unmatched_events: unmatchedEvents,
      webhook_check_seen: webhookCheckSeen,
      reconcile_at: reconcileAt,
      reconcile_failed: reconcileFailed,
      billing_configured: billingCfg !== null,
      // whether billing actions are available here (src/lib/stripe.ts); null when billing is not configured.
      checkout_open: billingCfg ? checkoutOpen(billingCfg.secret_key) : null,
      // A Stripe price id is configured for both tiers (it maps to no tier until STRIPE_PRICE_* is fixed); null when billing is not configured.
      price_config_shared: billingCfg ? sharedPriceIds(billingCfg).length > 0 : null,
      provisioning_configured: flyConfig() !== null,
      // Stripe key mode from its prefix only ("test" | "live" | null). With "test" and test_mode_provisioning false,
      // a checkout grants the tier but provisions nothing on Fly (src/lib/billing.ts provisioningAllowed).
      stripe_mode: billingCfg ? stripeMode(billingCfg.secret_key) : null,
      test_mode_provisioning: env(TEST_MODE_PROVISIONING_VAR) === "true",
      // Which blob store this invocation uses: "site" on production, "deploy" elsewhere.
      // "deploy" on the production URL means records will not survive the next deploy.
      store_scope: storeScope(),
      // true only when the registration setting is "open" (src/lib/signup.ts).
      signup_open: signupOpen(env(SIGNUP_VAR)),
      version: PORTAL_VERSION,
      // The commit this deploy was built from (a hex SHA, or "unknown"); lets a release or rollback be checked from outside.
      commit: deployCommit(env("COMMIT_REF")),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

export const config: Config = {
  path: "/api/health",
};
