// oidc.mts - the Console as an OIDC client (C-W2-21a): /auth/start and /auth/callback (the callback path is the
// one in infra/auth0/clients.yaml, ff-console). Behind CONSOLE_OIDC (default off): every path answers 404 while off.
// A refused sign-in answers 302 to the Console's own page with `error=sign_in_failed` only (spec section 2.1); the
// code goes to the log. A refused CLAIM names its reason code (the person already proved password session and key).
import type { Context, Config } from "@netlify/functions";
import { createRemoteJWKSet } from "jose";
import { oidcEnabled, startSignIn, completeCallback, oidcDepsOverride, JWKS_URL, PRELOGIN_TTL } from "../../src/lib/oidc";
import { completeClaim, resumeClaim, seatFor } from "../../src/lib/claim";
import { subjectHash } from "../../src/lib/claimstate";
import { LockBusyError } from "../../src/lib/locks";
import { takeAttempt } from "../../src/lib/authlimit";
import { issueSession, sessionCookie, checkSession, revokeSession } from "../../src/lib/session";
import { cookieValues, hostCookie, clearHostCookie, PRELOGIN_COOKIE, SESSION_COOKIE } from "../../src/lib/cookies";

const FAIL = "/?error=sign_in_failed";
function redirect(location: string, cookies: string[] = []): Response {
  const h = new Headers({ location });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
const getKey = (header: any, token: any) => (jwks ??= createRemoteJWKSet(new URL(JWKS_URL)))(header, token);

export default async (req: Request, context: Context): Promise<Response> => {
  if (!oidcEnabled()) return new Response("Not found", { status: 404 });
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const url = new URL(req.url);
  if (url.pathname === "/auth/start") {
    // One pre-login record per call: counted per source before it is written (fix round F6).
    const attempt = await takeAttempt("oidc_start", context?.ip || "unknown", "");
    if (!attempt.allowed && attempt.reason === "prelogin_cap_unset") return new Response("Sign-in unavailable", { status: 503 });
    if (!attempt.allowed) return new Response("Too many attempts", { status: 429, headers: { "retry-after": String(attempt.retry_after_s) } });
    const s = await startSignIn();
    if (!s.ok) return redirect(FAIL);
    return redirect(s.authorize_url, [hostCookie(PRELOGIN_COOKIE, s.state, PRELOGIN_TTL)]);
  }
  // /auth/callback. The pre-login cookie is cleared on every outcome.
  const clearPre = clearHostCookie(PRELOGIN_COOKIE);
  const cookies = cookieValues(req.headers.get("cookie"), PRELOGIN_COOKIE);
  const r = await completeCallback(url, cookies.length === 1 ? cookies[0] : null, oidcDepsOverride() ?? { fetch, getKey });
  if (!r.ok) {
    console.error("oidc callback refused", r.code);
    return redirect(FAIL, [clearPre]);
  }
  try {
    return await afterSignIn(req, r, clearPre);
  } catch (e) {
    // The account lock stayed taken. The pre-login record is already consumed, so a retry of THIS callback cannot work:
    // clear the pre-login cookie and answer as every other callback failure (a fresh sign-in starts again). No retry-after.
    if (e instanceof LockBusyError) {
      console.error(r.prelogin.claim ? "claim refused" : "oidc callback refused", "busy");
      return redirect(r.prelogin.claim ? "/app.html?claim_error=busy" : FAIL, [clearPre]);
    }
    throw e;
  }
};

/** What the person is told: the neutral code for a subject locked out by the first claimant, or for damaged claim state (the true reason is logged). */
const outward = (code: string) => (code === "claim_subject_locked" || code === "claim_state_unreadable" ? "key_unknown" : code);

async function afterSignIn(req: Request, r: { issuer: string; subject: string; prelogin: { claim?: { user_id: string; key_hash: string; session_hash: string } } }, clearPre: string): Promise<Response> {
  const claim = r.prelogin.claim;
  if (claim) {
    // The legacy session and the key were proved at the start; the claim re-proves both here (same account, same key,
    // same session), so a callback from another browser or after a revocation completes nothing.
    const done = await completeClaim(req, claim, r.issuer, r.subject);
    if (!done.ok) {
      console.error("claim refused", done.code);
      return redirect("/app.html?claim_error=" + outward(done.code), [clearPre]);
    }
    const sid = await issueSession(done.userId, { via: "oidc", issuer: r.issuer, subject: r.subject });
    return redirect("/app.html", [clearPre, sessionCookie(sid)]);
  }
  // H26 first: a live session of this app for a different subject ends here and nothing new is created.
  const live = await checkSession(req);
  if (live.ok && live.record.via === "oidc" && (live.record.subject_hash !== subjectHash(r.issuer, r.subject) || live.record.issuer !== r.issuer)) {
    await revokeSession(live.sid);
    console.error("oidc callback refused", "subject_changed");
    return redirect(FAIL, [clearPre, clearHostCookie(SESSION_COOKIE)]);
  }
  // A PENDING claim of this very subject (the feed was down, or the claim was cut short) is finished by signing in again.
  const resumed = await resumeClaim(r.issuer, r.subject);
  if (resumed && !resumed.ok) {
    console.error("claim refused", resumed.code);
    return redirect("/app.html?claim_error=" + outward(resumed.code), [clearPre]);
  }
  const userId = resumed ? resumed.userId : await seatFor(r.issuer, r.subject);
  if (!userId) {
    console.error("oidc callback refused", "no_seat");
    return redirect(FAIL, [clearPre]);
  }
  if (live.ok) await revokeSession(live.sid);
  const sid = await issueSession(userId, { via: "oidc", issuer: r.issuer, subject: r.subject });
  return redirect("/app.html", [clearPre, sessionCookie(sid)]);
}

export const config: Config = { path: ["/auth/start", "/auth/callback"] };
