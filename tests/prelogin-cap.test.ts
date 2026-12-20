// Global pre-login cap (C-W2-21a follow-up): required config, no default, fail closed; counts across sources.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import authHandler from "../netlify/functions/auth.mts";
import claimHandler from "../netlify/functions/claim.mts";
import oidcHandler from "../netlify/functions/oidc.mts";
import { takeAttempt, preloginGlobalCap } from "../src/lib/authlimit";
import { freshStore } from "./helpers";

const at = new Date("2026-12-20T12:00:00Z");
const saved = process.env.PRELOGIN_GLOBAL_CAP;
beforeEach(() => { freshStore(); process.env.SIGNUP = "open"; process.env.CONSOLE_OIDC = "on"; });
afterEach(() => {
  if (saved === undefined) delete process.env.PRELOGIN_GLOBAL_CAP; else process.env.PRELOGIN_GLOBAL_CAP = saved;
  delete process.env.SIGNUP;
  delete process.env.CONSOLE_OIDC;
  vi.restoreAllMocks();
});

const KINDS = ["login", "register", "claim", "oidc_start"] as const;

describe("global pre-login cap", () => {
  it.each(KINDS)("%s: unset refuses with reason prelogin_cap_unset and logs an ALERT", async (kind) => {
    delete process.env.PRELOGIN_GLOBAL_CAP;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await takeAttempt(kind, "203.0.113.1", "a@example.com", at)).toMatchObject({ allowed: false, reason: "prelogin_cap_unset" });
    expect(log.mock.calls.some((c) => String(c[0]).includes("prelogin_global_cap_unset"))).toBe(true);
  });

  it.each(["", "0", "-5", "1.5", "abc", " 600", "0600", "600 ", "+600", "1e3", "9999999999"])("invalid value %j refuses", async (v) => {
    process.env.PRELOGIN_GLOBAL_CAP = v;
    expect(preloginGlobalCap()).toBeNull();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await takeAttempt("login", "203.0.113.1", "a@example.com", at)).toMatchObject({ allowed: false, reason: "prelogin_cap_unset" });
  });

  it("under the cap allowed; at the cap refused (exactly N allowed), across different sources and kinds", async () => {
    process.env.PRELOGIN_GLOBAL_CAP = "5";
    const kinds = ["login", "oidc_start", "register", "claim", "oidc_start"] as const;
    for (let i = 0; i < 5; i++) expect(await takeAttempt(kinds[i], "198.51.100." + i, "u" + i + "@example.com", at), "attempt " + i).toEqual({ allowed: true });
    const over = await takeAttempt("oidc_start", "192.0.2.99", "", at); // a source never seen before
    expect(over).toMatchObject({ allowed: false });
    expect((over as any).reason).toBeUndefined();
    expect((over as any).retry_after_s).toBeGreaterThan(0);
    expect((await takeAttempt("login", "192.0.2.100", "z@example.com", at)).allowed).toBe(false);
    // next window: counted afresh
    expect((await takeAttempt("login", "192.0.2.100", "z@example.com", new Date(at.getTime() + 900_000))).allowed).toBe(true);
  });

  it("an attempt refused by a per-source rule does not spend the global cap (one source cannot exhaust it)", async () => {
    process.env.PRELOGIN_GLOBAL_CAP = "40";
    // oidc_start per-source limit is 30 / 900 s (src/lib/authlimit.ts): 30 pass, the next 20 are refused per source.
    let passed = 0;
    for (let i = 0; i < 50; i++) if ((await takeAttempt("oidc_start", "203.0.113.7", "", at)).allowed) passed++;
    expect(passed).toBe(30);
    // the global budget spent is 30, not 50: ten other sources still get through
    for (let i = 0; i < 10; i++) expect((await takeAttempt("oidc_start", "198.51.100." + (20 + i), "", at)).allowed, "other " + i).toBe(true);
    expect((await takeAttempt("oidc_start", "192.0.2.50", "", at)).allowed).toBe(false);
  });

  it("locked_event (internal, not an entry point) is not counted", async () => {
    process.env.PRELOGIN_GLOBAL_CAP = "1";
    for (let i = 0; i < 3; i++) expect((await takeAttempt("locked_event", "", "subj" + i, at)).allowed).toBe(true);
    expect((await takeAttempt("login", "203.0.113.1", "a@example.com", at)).allowed).toBe(true);
  });

  it("the endpoints answer 503 (not 429, not a pass) when the cap is unset", async () => {
    delete process.env.PRELOGIN_GLOBAL_CAP;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = JSON.stringify({ email: "a@example.com", password: "sufficiently-long-pass", api_key: "ff_live_" + "0".repeat(40) });
    const post = (path: string) => new Request("http://portal.test" + path, { method: "POST", body });
    for (const path of ["/api/auth/login", "/api/auth/register"]) {
      const r = await authHandler(post(path), { ip: "203.0.113.1" } as any);
      expect(r.status, path).toBe(503);
      expect((await r.json()).error.code).toBe("open_value_unset");
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    process.env.CLAIM_PENDING_TTL_S = "259200";
    const c = await claimHandler(post("/api/auth/claim"), { ip: "203.0.113.1" } as any);
    delete process.env.CLAIM_PENDING_TTL_S;
    expect(c.status).toBe(503);
    expect((await c.json()).error.code).toBe("open_value_unset");
    const s = await oidcHandler(new Request("http://portal.test/auth/start"), { ip: "203.0.113.1" } as any);
    expect(s.status).toBe(503);
    expect(s.headers.get("location")).toBeNull();
  });

  it("the endpoints answer 429 over the cap from different sources", async () => {
    process.env.PRELOGIN_GLOBAL_CAP = "2";
    const login = (ip: string) => authHandler(new Request("http://portal.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: "n@example.com", password: "x" }) }), { ip } as any);
    expect((await login("203.0.113.1")).status).not.toBe(429);
    expect((await login("203.0.113.2")).status).not.toBe(429);
    const r = await login("203.0.113.3");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
