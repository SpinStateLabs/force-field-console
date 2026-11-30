// billing-reconcile.mts: scheduled read of Stripe, so that a missed webhook is not the end of the story.
// Runs only on the published production deploy (Netlify scheduled function); does nothing while billing is not open.
// Logs counts only.
import type { Config } from "@netlify/functions";
import { reconcileBilling } from "../../src/lib/billing";
import { flyClientOrNull } from "../../src/lib/fly";
import { checkoutOpen, stripeConfig } from "../../src/lib/stripe";

export default async (_req: Request): Promise<Response> => {
  const cfg = stripeConfig();
  if (!cfg || !checkoutOpen(cfg.secret_key)) return new Response(JSON.stringify({ ok: true, skipped: "billing not open" }), { status: 200 });
  const r = await reconcileBilling({ cfg, fly: flyClientOrNull() });
  console.log(`billing-reconcile: checked ${r.checked}, applied ${r.applied}, failed ${r.failed}`);
  return new Response(JSON.stringify({ ok: r.failed === 0, checked: r.checked, applied: r.applied, failed: r.failed }), { status: 200 });
};

export const config: Config = {
  schedule: "*/15 * * * *",
};
