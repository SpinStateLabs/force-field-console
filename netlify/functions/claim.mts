// claim.mts - start of a claim of a legacy account (C-W2-21a; ADR-0159 I3 (b)).
// POST /api/auth/claim { api_key } with the legacy session cookie and its CSRF token. Needs BOTH the legacy session
// and a live key of the same account; on success returns the authorization URL and sets the pre-login cookie.
// The key is never stored: only its hash goes into the pre-login record. Behind CONSOLE_OIDC (default off).
import type { Context, Config } from "@netlify/functions";
import { checkProof, proofKeyHash } from "../../src/lib/claim";
import { startSignIn, oidcEnabled, PRELOGIN_TTL } from "../../src/lib/oidc";
import { takeAttempt, limitedAlertLine } from "../../src/lib/authlimit";
import { claimPendingTtlS } from "../../src/lib/claimstate";
import { hostCookie, PRELOGIN_COOKIE } from "../../src/lib/cookies";

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(headers ?? {}) } });
}
const refuse = (status: number, code: string) => {
  console.error("claim refused", code); // the code only: no key, hash, address or subject
  const shown = code === "claim_state_unreadable" ? "key_unknown" : code; // damaged state is not told to the caller
  return json(status, { error: { code: shown, message: "Claim refused: " + shown } });
};

export default async (req: Request, context: Context): Promise<Response> => {
  if (req.method !== "POST") return refuse(405, "method_not_allowed");
  if (!oidcEnabled()) return refuse(404, "oidc_disabled");
  let body: any;
  try { body = await req.json(); } catch { return refuse(400, "bad_json"); }
  const hash = proofKeyHash(body?.api_key);
  // Counted before any read, per source and per key (a malformed key counts against the source alone).
  const attempt = await takeAttempt("claim", context?.ip || "unknown", hash ?? "malformed");
  if (!attempt.allowed && attempt.reason === "prelogin_cap_unset") return refuse(503, "sign_in_unavailable"); // PRELOGIN_GLOBAL_CAP missing or invalid (logged by takeAttempt)
  // The pending-claim lifetime is a required config value; without it no claim starts (fail closed). Answered like the
  // unset global cap and at the same point (after the body is read and the attempt counted, red-team F3): a generic 503 that
  // names no setting, logged through the rate-limited ALERT helper.
  if (claimPendingTtlS() === null) {
    limitedAlertLine("claim_pending_ttl_unset", "CLAIM_PENDING_TTL_S is missing or invalid; claims are refused");
    return refuse(503, "sign_in_unavailable");
  }
  if (!attempt.allowed) console.error("claim refused", "too_many_attempts");
  if (!attempt.allowed) return json(429, { error: { code: "too_many_attempts", message: "Too many attempts." } }, { "retry-after": String(attempt.retry_after_s) });
  const proof = await checkProof(req, hash);
  if (!proof.ok) return refuse(proof.code === "no_password_session" ? 401 : 403, proof.code);
  const started = await startSignIn({ user_id: proof.userId, key_hash: proof.keyHash, session_hash: proof.sessionHash });
  if (!started.ok) return refuse(503, started.code);
  return json(200, { authorize_url: started.authorize_url }, { "set-cookie": hostCookie(PRELOGIN_COOKIE, started.state, PRELOGIN_TTL) });
};

export const config: Config = { path: "/api/auth/claim" };
