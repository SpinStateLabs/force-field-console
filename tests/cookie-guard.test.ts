// C-W2-31 / ADR-0159 I8: every cookie this app sets is `__Host-` prefixed, with no Domain, Secure, Path=/, HttpOnly.
// The guard fails on any Set-Cookie without the prefix or with Domain=, and on any source that builds a cookie by hand.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { freshStore } from "./helpers";
import { assertHostCookie, hostCookie, clearHostCookie } from "../src/lib/cookies";
import { createUser } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession, sessionCookie } from "../src/lib/session";
import authHandler from "../netlify/functions/auth.mts";
import claimHandler from "../netlify/functions/claim.mts";
import oidcHandler from "../netlify/functions/oidc.mts";
import { csrfHeaders } from "./helpers";

const ROOT = join(__dirname, "..");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));

describe("cookie guard (I8)", () => {
  it("the validator refuses a value without the prefix, with Domain, without Secure, Path other than /, or without HttpOnly", () => {
    const ok = "__Host-a=b; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=1";
    expect(assertHostCookie(ok)).toBe(ok);
    for (const bad of [
      "ff_session=b; HttpOnly; Secure; Path=/",
      "__Secure-a=b; HttpOnly; Secure; Path=/",
      "__Host-a=b; HttpOnly; Secure; Path=/; Domain=force-field.ai",
      "__Host-a=b; HttpOnly; Secure; Path=/; domain=.force-field.ai",
      "__Host-a=b; HttpOnly; Path=/",
      "__Host-a=b; HttpOnly; Secure; Path=/auth",
      "__Host-a=b; Secure; Path=/",
    ]) expect(() => assertHostCookie(bad), bad).toThrow();
    expect(() => hostCookie("ff_session", "x", 1)).toThrow();
    expect(clearHostCookie("__Host-x")).toContain("Max-Age=0");
  });

  it("no source file builds a cookie outside src/lib/cookies.ts", () => {
    const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "netlify"))].filter((f) => /\.(ts|mts)$/.test(f) && !f.endsWith("src/lib/cookies.ts"));
    const offenders = files.filter((f) => /HttpOnly|;\s*Path=|Domain=|SameSite|Max-Age=/i.test(readFileSync(f, "utf8").replace(/\/\/.*$/gm, "")));
    expect(offenders).toEqual([]);
    // the page never touches cookies
    for (const js of ["public/app.js", "public/setup.js", "public/pricing.js"]) expect(readFileSync(join(ROOT, js), "utf8")).not.toMatch(/document\.cookie/);
  });

  describe("every Set-Cookie the handlers emit", () => {
    beforeEach(() => {
      freshStore();
      process.env.CONSOLE_OIDC = "on";
      process.env.CLAIM_PENDING_TTL_S = "259200";
      process.env.OIDC_CLIENT_ID = "test-client-console";
      process.env.SIGNUP = "open";
    });
    afterEach(() => {
      delete process.env.CONSOLE_OIDC;
      delete process.env.CLAIM_PENDING_TTL_S;
      delete process.env.OIDC_CLIENT_ID;
      delete process.env.SIGNUP;
    });
    it("register, login, logout, claim start, OIDC start and callback refusal", async () => {
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        authHandler(new Request("http://portal.test" + path, { method: "POST", headers, body: JSON.stringify(body) }), { ip: "9.9.9.9" } as any);
      const reg = await post("/api/auth/register", { email: "guard@example.test", password: "correct horse battery" });
      const login = await post("/api/auth/login", { email: "guard@example.test", password: "correct horse battery" });
      const out = await post("/api/auth/logout", {});
      const user = (await import("../src/lib/users")).getUserById;
      void user;
      const u = await createUser("guard2@example.test", "correct horse battery");
      const { plaintext } = await issueKey(u, "k");
      const cookie = sessionCookie(await issueSession(u.id)).split(";")[0];
      const claim = await claimHandler(new Request("http://portal.test/api/auth/claim", { method: "POST", headers: await csrfHeaders(cookie), body: JSON.stringify({ api_key: plaintext }) }), { ip: "9.9.9.9" } as any);
      const start = await oidcHandler(new Request("https://ops-console.force-field.ai/auth/start"), {} as any);
      const cbRefused = await oidcHandler(new Request("https://ops-console.force-field.ai/auth/callback?code=c&state=s"), {} as any);
      const all = [reg, login, out, claim, start, cbRefused].flatMap((r) => r.headers.getSetCookie());
      // logout with no live session emits none (N9), so five of the six answers carry a cookie
      expect(out.headers.get("set-cookie")).toBeNull();
      expect(all.length).toBeGreaterThanOrEqual(5);
      for (const c of all) expect(() => assertHostCookie(c), c).not.toThrow();
      expect(all.some((c) => /domain=/i.test(c))).toBe(false);
    });
  });
});
