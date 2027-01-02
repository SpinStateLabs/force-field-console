// Counts legacy estate records, and migrates them to organisation-keyed records (C-W4-18). Output is counts only.
// `migrate` is a dry run unless --apply is given. Run by the deployer against the live store (needs the Netlify blob
// environment and CONTEXT=production), e.g.:
//   CONTEXT=production npx vite-node scripts/estate-records.ts count
//   CONTEXT=production npx vite-node scripts/estate-records.ts migrate --mapping mapping.json [--apply]
// mapping.json: { "<user id>": { "organisation_id", "estate_id", "profile", "display_name" }, ... }
import { readFileSync } from "node:fs";
import { runEstateRecords, UsageError } from "../src/lib/estate-records-cli";
import { portalStore, storeScope } from "../src/lib/store";

try {
  const out = await runEstateRecords(process.argv.slice(2), {
    scope: storeScope(), open: portalStore, readText: (p) => readFileSync(p, "utf8"),
  });
  console.log(JSON.stringify(out, null, 2));
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  console.error(err.message);
  process.exitCode = 2;
}
