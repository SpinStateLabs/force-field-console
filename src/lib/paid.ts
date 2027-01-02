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
import { env, portalStore } from "./store";
import { TEST_MODE_PROVISIONING_VAR, effectiveTier } from "./stripe";
import { getUserById, organisationId, type Tier, type User } from "./users";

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

// --- may run an estate ---------------------------------------------------------------------------------------------

/** "entitlement_trace/<user id>": the decisions taken for an account's estate, each with the record sequence. */
export const TRACE_PREFIX = "entitlement_trace/";
export const MAX_TRACE = 100;
export type Decision = { at: string; action: string; allowed: boolean; state: Standing["state"]; sequence: number | null };

/** Every decision goes to the log; the stored trace gains a line when the answer for that action changes. */
async function trace(userId: string, d: Decision): Promise<void> {
  console.log("entitlement_decision", JSON.stringify({ user_id: userId, ...d }));
  const store = await portalStore();
  const key = TRACE_PREFIX + userId;
  for (let i = 0; i < 8; i++) {
    const read = await store.getWithEtag(key);
    const lines = (read?.data?.decisions ?? []) as Decision[];
    const last = [...lines].reverse().find((l) => l.action === d.action);
    if (last && last.allowed === d.allowed && last.state === d.state && last.sequence === d.sequence) return;
    const next = { decisions: [...lines, d].slice(-MAX_TRACE) };
    if (read ? await store.setJSONIfMatch(key, next, read.etag) : await store.setJSONIfNew(key, next)) return;
  }
  throw new Error("the decision trace kept changing");
}

export async function standingOf(userId: string, now: Date = new Date()): Promise<Standing> {
  const user = await getUserById(userId);
  if (!user) return { state: "none", tier: null, estate: false, sequence: null };
  return readStanding(entitlementConfig(), organisationId(user), now);
}

/**
 * Only for the switch on: may something be created or started for this account's estate now? A current record that
 * includes an estate, and nothing else. A test-mode configuration spends nothing unless the test-mode opt-in is set.
 * The decision is traced before it is returned. A read or a trace write that fails answers no, for this account only:
 * it never throws, so one account cannot abort the scheduled tick.
 */
export async function mayRunEstate(userId: string, action: string, now: Date = new Date()): Promise<boolean> {
  try {
    const standing = await standingOf(userId, now);
    const spend = entitlementConfig()?.mode === "live" || env(TEST_MODE_PROVISIONING_VAR) === "true";
    const allowed = standing.state === "entitled" && standing.estate && spend;
    await trace(userId, { at: now.toISOString(), action, allowed, state: standing.state, sequence: standing.sequence });
    return allowed;
  } catch (err) {
    decisionFailed(userId, action, err);
    return false;
  }
}

function decisionFailed(userId: string, action: string, err: unknown): void {
  console.error("ALERT entitlement_decision_failed", JSON.stringify({ key: "entitlement_decision_failed", user_id: userId, action }), String((err as any)?.message ?? err).slice(0, 200));
}

/** Why the record orders this account's estate stopped; null when it does not (nothing reliable never stops one). */
export function stopReason(s: Standing): string | null {
  if (s.state === "dormant" || s.state === "hold" || s.state === "ended") return s.state;
  return s.state === "entitled" && !s.estate ? "no estate in the plan" : null;
}

/** A stop is the safe direction: a trace that cannot be written is alerted and the stop goes ahead. */
export async function traceStop(userId: string, standing: Standing, now: Date): Promise<void> {
  try {
    await trace(userId, { at: now.toISOString(), action: "stop", allowed: false, state: standing.state, sequence: standing.sequence });
  } catch (err) {
    decisionFailed(userId, "stop", err);
  }
}
