// Force-Field Console — who decides what an account may use.
//
// The switch. ENTITLEMENT_RECORD="enforce" (any case) takes an account's tier, and whether it may run an estate, from
// a signed entitlement record only (docs/entitlement-record.md). Unset, or anything else (a typo included), leaves
// the switch off and access behaves as before, with the tier taken from the billing records. /api/health reports the
// state, so a mistyped value shows.
//
// This is a switch of its own and not the registration switch (src/lib/signup.ts): SIGNUP decides whether NEW
// accounts may be created, this decides what EXISTING accounts may use. Turning it on cuts off every account that
// holds no record, so it must never happen as a side effect of opening or closing registration.
import { entitlementConfig, readStanding, type Standing } from "./entitlement-store";
import { env } from "./store";
import { effectiveTier } from "./stripe";
import { organisationId, type Tier, type User } from "./users";

export const ENTITLEMENT_VAR = "ENTITLEMENT_RECORD";

export function recordEnforced(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "enforce";
}

/** The switch as this invocation reads it. */
export function enforced(): boolean {
  return recordEnforced(env(ENTITLEMENT_VAR));
}

export type Access = {
  /** Whether the account may use the gateway and be issued keys. Always true with the switch off. */
  allowed: boolean;
  /** The tier in force; "sandbox" when nothing is allowed. */
  tier: Tier;
  /** What the record says; null with the switch off. */
  standing: Standing | null;
};

/**
 * The one answer to "what may this account use". Every handler asks here; with the switch on, nothing in the answer
 * comes from the user's stored tier or billing fields, or from the Stripe settings.
 */
export async function accessFor(user: User, now: Date = new Date()): Promise<Access> {
  if (!enforced()) return { allowed: true, tier: effectiveTier(user), standing: null };
  const standing = await readStanding(entitlementConfig(), organisationId(user), now);
  return { allowed: standing.state === "entitled", tier: standing.tier ?? "sandbox", standing };
}
