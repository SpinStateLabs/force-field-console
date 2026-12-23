// Force-Field Console - the ONE place a Set-Cookie value is built.
//
// ADR-0159 I8 / C-W2-31: every cookie an app sets is `__Host-` prefixed, host-only (no Domain), Secure, Path=/.
// A session cookie is also HttpOnly. `assertHostCookie` is run on every value this module builds, and the cookie
// guard test (tests/cookie-guard.test.ts) runs it on every Set-Cookie the handlers emit and fails if any other
// source file builds a cookie by hand.

export const SESSION_COOKIE = "__Host-ff_session";
export const PRELOGIN_COOKIE = "__Host-ff_prelogin";

/** Throws unless `setCookie` satisfies I8. Returns the value for chaining. */
export function assertHostCookie(setCookie: string): string {
  const parts = setCookie.split(";").map((p) => p.trim());
  const first = parts[0] ?? "";
  const attrs = parts.slice(1).map((p) => p.toLowerCase());
  if (!first.startsWith("__Host-") || !first.includes("=")) throw new Error("cookie without __Host- prefix (ADR-0159 I8)");
  if (attrs.some((a) => a.startsWith("domain"))) throw new Error("cookie with Domain (ADR-0159 I8)");
  if (!attrs.includes("secure")) throw new Error("cookie without Secure (ADR-0159 I8)");
  if (!attrs.includes("path=/")) throw new Error("cookie without Path=/ (ADR-0159 I8)");
  if (!attrs.includes("httponly")) throw new Error("cookie without HttpOnly (ADR-0159 I8)");
  return setCookie;
}

// SameSite=Lax: the session must ride the top-level redirect back from the identity provider (the claim callback
// re-checks the legacy session), which Strict would also allow only while both hosts are same-site; Lax keeps links
// from outside working and still refuses cross-site sub-requests. CSRF is separate (token header), not left to SameSite.
export function hostCookie(name: string, value: string, maxAgeS: number): string {
  return assertHostCookie(`${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeS}`);
}

export function clearHostCookie(name: string): string {
  return hostCookie(name, "", 0);
}

/** All values of cookie `name` in a Cookie header (exact name match only). */
export function cookieValues(header: string | null, name: string): string[] {
  const out: string[] = [];
  for (const p of (header ?? "").split(";")) {
    const t = p.trim();
    const i = t.indexOf("=");
    if (i > 0 && t.slice(0, i) === name) out.push(t.slice(i + 1));
  }
  return out;
}
