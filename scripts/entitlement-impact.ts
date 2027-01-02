// Counts the accounts by tier, billing state and entitlement record, and how many would lose access if the record were
// enforced (docs/entitlement-record.md). READ ONLY, counts only. Run by the operator against the live store (needs the
// Netlify blob environment):
//   CONTEXT=production npx vite-node scripts/entitlement-impact.ts
// With ENTITLEMENT_CONFIG also set, the stored records are verified; without it, only their presence is counted.
import { runEntitlementImpact, UsageError } from "../src/lib/entitlement-impact";
import { entitlementConfig } from "../src/lib/entitlement-store";
import { env, portalStore, storeScope } from "../src/lib/store";

try {
  const out = await runEntitlementImpact(process.argv.slice(2), { context: env("CONTEXT"), scope: storeScope(), open: portalStore, config: entitlementConfig });
  console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  console.error(err.message);
  process.exitCode = 2;
}
