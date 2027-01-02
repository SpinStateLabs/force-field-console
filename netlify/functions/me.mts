// me.mts — Force-Field Console v0.2.0
// Returns the authenticated user's profile, Declared tier limits, the billing
// mirror (status only — never card data) and the estate summary.
import type { Context, Config } from "@netlify/functions";
import { checkSession } from "../../src/lib/session";
import { getUserById } from "../../src/lib/users";
import { TIERS } from "../../src/lib/tiers";
import { effectiveTier } from "../../src/lib/stripe";
import { accessFor } from "../../src/lib/paid";
import { getEstate } from "../../src/lib/estates";

function err(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export default async (req: Request, _context: Context): Promise<Response> => {
  if (req.method !== "GET") {
    return err(405, "method_not_allowed", "Use GET for this endpoint.");
  }

  const sess = await checkSession(req);
  const user = sess.ok ? await getUserById(sess.userId) : null;
  if (!user) {
    return err(401, "unauthenticated", "Sign in to access this endpoint.");
  }

  const access = await accessFor(user);
  const usable = access.tier;
  const tier = TIERS[usable];
  const estate = await getEstate(user.id);
  return new Response(
    JSON.stringify({
      email: user.email,
      csrf_token: sess.ok ? sess.record.csrf : null,
      tier: usable,
      tier_label: tier.label,
      created_at: user.created_at,
      limits: { rpm: tier.rpm, rpd: tier.rpd },
      billing: user.billing
        ? {
            status: user.billing.status,
            tier: access.standing ? usable : effectiveTier({ tier: user.billing.tier, billing: user.billing }),
            current_period_end: user.billing.current_period_end,
            has_customer: Boolean(user.billing.customer_id),
          }
        : null,
      estate: estate ? { status: estate.status, url: estate.url, step: estate.step } : null,
      // Present only while the entitlement record is enforced.
      ...(access.standing ? { entitlement: { state: access.standing.state, access: access.allowed, estate: access.standing.estate } } : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

export const config: Config = {
  path: "/api/me",
};
