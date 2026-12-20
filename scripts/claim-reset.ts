// Audited operator reset of an account's first-claimant priority (C-W2-40). CLI only, run by the deployer against the live
// store (needs the Netlify blob environment). DRY RUN by default: prints the state and the plan and writes nothing.
//   npx vite-node scripts/claim-reset.ts --account-id ID --operator-name NAME --reason TEXT --expect-subject-hash HASH|none \
//     [--confirm]
// Exit codes: 0 done, no-op or dry run; 1 refused (nothing written); 2 store or feed fault: the audit event may exist without the change; re-run with the same arguments ("completed" lists the steps done).
// Output is JSON of hashes and step names only; no raw subject is ever read or printed.
import { execFileSync } from "node:child_process";
import { resetClaimPriority } from "../src/lib/claim-reset";

const FLAGS = new Set(["--account-id", "--operator-name", "--reason", "--expect-subject-hash", "--confirm"]);
const args = new Map<string, string | true>();
const argv = process.argv.slice(2);
let bad = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!FLAGS.has(a) || args.has(a)) bad = true;
  else if (a === "--confirm") args.set(a, true);
  else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args.set(a, argv[++i]);
  else bad = true;
}
const str = (k: string): string => (typeof args.get(k) === "string" ? (args.get(k) as string) : "");

let code = 1;
if (bad) {
  console.log(JSON.stringify({ exit: 1, status: "refused", code: "missing_argument" }, null, 2));
} else {
  let commit: string | null = null;
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    commit = null;
  }
  const r = await resetClaimPriority({
    accountId: str("--account-id"),
    operatorName: str("--operator-name"),
    reason: str("--reason"),
    expectSubjectHash: str("--expect-subject-hash"),
    confirm: args.get("--confirm") === true,
    commit,
  });
  console.log(JSON.stringify(r, null, 2));
  code = r.exit;
}
process.exitCode = code;
