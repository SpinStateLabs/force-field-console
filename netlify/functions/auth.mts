// auth.mts — Force-Field Console v0.1.0
// Registration, login, logout. Session is a server-side record behind the __Host-ff_session cookie (src/lib/session.ts).
// These two password routes are the ONLY ones that read a password (tests/password-route-guard.test.ts); login is, from
// C-W2-21a, claim proof only for the legacy window (ADR-0159 I3 (b), I12).
// Never log emails, passwords, or tokens.
import type { Context, Config } from "@netlify/functions";
import { createUser, verifyUser, BadEmail, WeakPassword, EmailTaken } from "../../src/lib/users";
import { issueSession, sessionCookie, clearSessionCookie, revokeSession, csrfFor, checkSession } from "../../src/lib/session";
import { getClaimAudited, pendingExpired } from "../../src/lib/claimstate";
import { isUnreadable } from "../../src/lib/claimaudit";
import { processLapsedClaim } from "../../src/lib/claim";
import { withUserLock, LockBusyError } from "../../src/lib/locks";
import { accessFor } from "../../src/lib/paid";
import { takeAttempt } from "../../src/lib/authlimit";
import { env } from "../../src/lib/store";
import { SIGNUP_VAR, signupOpen } from "../../src/lib/signup";

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

/** A lock that stayed taken: retryable, nothing was issued. */
// The retry-after of 2 s is a [placeholder] (open-values row 18).
const busy = () => json(503, { error: { code: "busy", message: "Busy; try again shortly." } }, { "retry-after": "2" });

function err(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

export default async (req: Request, context: Context): Promise<Response> => {
  const pathname = new URL(req.url).pathname;

  if (req.method !== "POST") {
    return err(405, "method_not_allowed", "Use POST for this endpoint.");
  }

  if (pathname === "/api/auth/logout") {
    // Server-side end of the session (the record is deleted), then the cookie is cleared. A live session needs its CSRF
    // token (a cross-site page must not log a person out); no session at all just clears the cookie.
    const c = await checkSession(req);
    if (!c.ok && c.reason === "csrf") return err(403, "csrf", "Missing or wrong CSRF token.");
    // No live session: 204 and NO Set-Cookie, so a cross-site POST cannot clear a person's cookie.
    if (!c.ok) return new Response(null, { status: 204 });
    await revokeSession(c.sid);
    return new Response(null, {
      status: 204,
      headers: { "set-cookie": clearSessionCookie() },
    });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return err(400, "bad_json", "Request body must be valid JSON.");
  }
  const email = typeof body?.email === "string" ? body.email : "";
  const password = typeof body?.password === "string" ? body.password : "";

  if (pathname === "/api/auth/register" && !signupOpen(env(SIGNUP_VAR))) {
    return err(403, "signup_closed", "Registration is closed for now.");
  }

  // Counted before any user read or password work. No address from the platform: one shared count.
  if (pathname === "/api/auth/register" || pathname === "/api/auth/login") {
    const kind = pathname === "/api/auth/login" ? "login" : "register";
    const attempt = await takeAttempt(kind, context?.ip || "unknown", email);
    if (!attempt.allowed && attempt.reason === "prelogin_cap_unset") {
      return err(503, "sign_in_unavailable", "Sign-in is unavailable.");
    }
    if (!attempt.allowed) {
      return json(
        429,
        { error: { code: "too_many_attempts", message: "Too many attempts. Wait a while and try again." } },
        { "retry-after": String(attempt.retry_after_s) },
      );
    }
  }

  if (pathname === "/api/auth/register") {
    try {
      const user = await createUser(email, password);
      const token = await issueSession(user.id);
      return json(201, { email: user.email, tier: (await accessFor(user)).tier, csrf_token: await csrfFor(token) }, { "set-cookie": sessionCookie(token) });
    } catch (e) {
      if (e instanceof BadEmail) {
        return err(400, "bad_email", "That does not look like a valid email address.");
      }
      if (e instanceof WeakPassword) {
        return err(400, "weak_password", "Password must be >= 10 characters.");
      }
      if (e instanceof EmailTaken) {
        return err(409, "email_taken", "An account with that email already exists.");
      }
      throw e;
    }
  }

  if (pathname === "/api/auth/login") {
    // The password is checked FIRST: a wrong password is always 401 invalid_credentials, whatever the lock or lapse state.
    const user = await verifyUser(email, password);
    if (!user) {
      return err(401, "invalid_credentials", "Email or password is incorrect.");
    }
    // ADR-0159 I3, F8: an account with a claim (pending, lapsed-unprocessed or done) has no password sign-in left. The
    // answer is the one a wrong password gets, so it tells nothing; the log keeps the true reason. A LAPSED pending claim
    // reopens login only after it has been processed under the lock (audit event written, seat freed, marker deleted); if
    // the audit cannot be written, access stays closed. Only a correct password reaches this (it may answer 503).
    // An UNREADABLE marker is an active claim: no lapse is known, so login stays closed.
    const m = await getClaimAudited(user.id);
    if (m) {
      let reopened = false;
      const lapsed = !isUnreadable(m) && pendingExpired(m, new Date());
      if (lapsed) {
        try {
          reopened = (await processLapsedClaim(user.id)) && !(await getClaimAudited(user.id));
        } catch (e) {
          if (e instanceof LockBusyError) return busy();
          throw e;
        }
      }
      if (!reopened) {
        console.error("login refused", "account_claimed", lapsed ? "lapse_unprocessed" : "claimed");
        return err(401, "invalid_credentials", "Email or password is incorrect.");
      }
    }
    let token: string | null;
    try {
      token = await withUserLock(user.id, async () => {
        // Re-checked inside the account lock: a claim that started meanwhile ends legacy sign-in (fix round F1).
        if (await getClaimAudited(user.id)) return null;
        return issueSession(user.id);
      });
    } catch (e) {
      if (e instanceof LockBusyError) return busy();
      throw e;
    }
    if (!token) {
      console.error("login refused", "account_claimed", "claimed");
      return err(401, "invalid_credentials", "Email or password is incorrect.");
    }
    return json(200, { email: user.email, tier: (await accessFor(user)).tier, csrf_token: await csrfFor(token) }, { "set-cookie": sessionCookie(token) });
  }

  return err(404, "not_found", "Unknown auth endpoint.");
};

export const config: Config = {
  path: ["/api/auth/register", "/api/auth/login", "/api/auth/logout"],
};
