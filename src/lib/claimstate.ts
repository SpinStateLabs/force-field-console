// Force-Field Console - the claim marker (C-W2-21a), kept apart so session.ts and the login can read it without a cycle.
//
// `claims/<user_id>` is the account-level atomic claim: create-only, bound to ONE (issuer, subject). A marker is
// "active" while done, or pending and not yet expired. While a marker is active the account has NO legacy password
// sign-in and no legacy session is honoured (ADR-0159 I3: a successful claim revokes every other session, and a
// session made in the pending window must not outlive it).

import { env, portalStore } from "./store";

export type ClaimMarker = {
  issuer: string;
  subject: string;
  status: "pending" | "done";
  proof_key: string;
  at: string;
  /** Pending only: the claim lapses at this time (CLAIM_PENDING_TTL_S). A pending marker without it counts as expired. */
  expires_at?: string;
};

export const CLAIM_TTL_VAR = "CLAIM_PENDING_TTL_S";
export const claimKey = (userId: string) => "claims/" + userId;

/**
 * How long a pending claim lives, in seconds. REQUIRED config (open value, [placeholder] for Don; coordinator ruling
 * 2026-12-20 proposes 259200 = 72 h): a missing, non-integer or non-positive value is null and every claim step refuses
 * with `open_value_unset`. There is no built-in default and the value is never treated as infinite.
 */
export function claimPendingTtlS(): number | null {
  const raw = env(CLAIM_TTL_VAR);
  if (raw === undefined || !/^[0-9]+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function getClaim(userId: string): Promise<ClaimMarker | null> {
  return ((await (await portalStore()).get(claimKey(userId), { type: "json" })) as ClaimMarker | null) ?? null;
}

export function pendingExpired(m: ClaimMarker, now: Date): boolean {
  if (m.status !== "pending") return false;
  const t = m.expires_at ? new Date(m.expires_at).getTime() : NaN;
  return !(t > now.getTime()); // missing, invalid or past: expired (fail closed, never infinite)
}

/** The marker if it still binds the account (done, or pending and not expired); otherwise null. */
export async function activeClaim(userId: string, now: Date = new Date()): Promise<ClaimMarker | null> {
  const m = await getClaim(userId);
  if (!m) return null;
  return pendingExpired(m, now) ? null : m;
}
