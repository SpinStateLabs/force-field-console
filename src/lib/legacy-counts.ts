// Force-Field Console - counts of legacy accounts (C-W2-21a Proof: "taken by machine before the change").
//
// READ ONLY: this module calls `get` and `list` on the store handle it is given and nothing else, and its output is
// counts and nothing else (no e-mail, id, key, hash or name). Run against the live store by the deployer
// (scripts/legacy-counts.ts); never against the live store by a build agent.

import type { KV } from "./store";
import { readBlob } from "./claimaudit";
import { effectiveTier } from "./stripe";
import { RELEASED_ESTATES_PREFIX } from "./estates";
import type { User } from "./users";

export type LegacyCounts = {
  legacy_accounts: number;
  paid_accounts: number;
  accounts_with_estate_secrets: number;
  paid_with_estate_secrets: number;
  /** Paid accounts with no live key: cannot claim by I3 (b); each is an owner-approved case (plan C-W2-21a Risk). */
  paid_without_live_key: number;
  claimed_accounts: number;
  pending_claims: number;
  /** Accounts whose `claims/<uid>` blob is unreadable: counted here only, not as claimed or pending. */
  unreadable_claims: number;
};

export async function countLegacy(kv: Pick<KV, "get" | "list">): Promise<LegacyCounts> {
  const c: LegacyCounts = {
    legacy_accounts: 0, paid_accounts: 0, accounts_with_estate_secrets: 0, paid_with_estate_secrets: 0,
    paid_without_live_key: 0, claimed_accounts: 0, pending_claims: 0, unreadable_claims: 0,
  };
  const { blobs } = await kv.list({ prefix: "users/" });
  for (const b of blobs) {
    const u = (await kv.get(b.key, { type: "json" })) as User | null;
    if (!u || typeof u.id !== "string") continue;
    c.legacy_accounts++;
    const paid = effectiveTier(u) !== "sandbox";
    // Same rule as src/lib/claim.ts hasEstateSecrets: an estate record in any state, or a released copy.
    const secrets = (await kv.get("estates/" + u.id, { type: "json" })) !== null || (await kv.list({ prefix: RELEASED_ESTATES_PREFIX + u.id + "/" })).blobs.length > 0;
    const blob = await readBlob("claims/" + u.id, kv);
    const claim = blob.unreadable ? null : (blob.obj as { status?: string } | null);
    if (paid) c.paid_accounts++;
    if (secrets) c.accounts_with_estate_secrets++;
    if (paid && secrets) c.paid_with_estate_secrets++;
    if (paid && !(u.keys ?? []).some((k) => !k.revoked)) c.paid_without_live_key++;
    if (blob.unreadable) c.unreadable_claims++;
    if (claim?.status === "done") c.claimed_accounts++;
    if (claim?.status === "pending") c.pending_claims++;
  }
  return c;
}
