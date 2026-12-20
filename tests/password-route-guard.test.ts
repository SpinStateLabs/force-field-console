// C-W2-21a Gate: "no new route accepts a password for sign-in". The only code that reads a password field is
// netlify/functions/auth.mts, and its route list is exactly the three routes that existed before this change:
//   /api/auth/login    the legacy login, from C-W2-21a claim proof only (ADR-0159 I3 (b), I12: closes later, C-W6-37..39)
//   /api/auth/register existing and closed by the SIGNUP flag; its retirement belongs to the sign-up item, not here
//   /api/auth/logout   reads nothing
// Any other function or library that reads a password fails this test.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import authFn, { config as authConfig } from "../netlify/functions/auth.mts";
import { config as claimConfig } from "../netlify/functions/claim.mts";
import { config as oidcConfig } from "../netlify/functions/oidc.mts";

const ROOT = join(__dirname, "..");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const PASSWORD = /\bpassword\b|\bpw_hash\b|bcrypt/i;
const ALLOWED_PASSWORD_ROUTES = ["/api/auth/login", "/api/auth/register", "/api/auth/logout"];

describe("password route guard", () => {
  it("the routes of auth.mts are exactly the three existing ones", () => {
    expect([...(authConfig.path as string[])].sort()).toEqual([...ALLOWED_PASSWORD_ROUTES].sort());
    expect(typeof authFn).toBe("function");
  });

  it("no other function file reads a password", () => {
    const fns = readdirSync(join(ROOT, "netlify/functions")).filter((f) => /\.mts?$/.test(f));
    const readers = fns.filter((f) => PASSWORD.test(strip(readFileSync(join(ROOT, "netlify/functions", f), "utf8"))));
    expect(readers).toEqual(["auth.mts"]);
  });

  it("the new claim and OIDC routes are not password routes and do not overlap the allowed ones", () => {
    const paths = [claimConfig.path, oidcConfig.path].flat() as string[];
    for (const p of paths) expect(ALLOWED_PASSWORD_ROUTES).not.toContain(p);
    for (const f of ["src/lib/claim.ts", "src/lib/oidc.ts", "src/lib/session.ts", "src/lib/cookies.ts"]) {
      expect(strip(readFileSync(join(ROOT, f), "utf8")), f).not.toMatch(PASSWORD);
    }
  });

  it("only users.ts (the legacy verifier) and auth.mts use the password hasher", () => {
    const users = readdirSync(join(ROOT, "src/lib")).filter((f) => /bcrypt/i.test(strip(readFileSync(join(ROOT, "src/lib", f), "utf8"))));
    expect(users).toEqual(["users.ts"]);
  });
});
