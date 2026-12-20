import { describe, it, expect, beforeEach, afterEach } from "vitest";
import handler from "../netlify/functions/auth.mts";
import health from "../netlify/functions/health.mts";
import { ATTEMPT_RULES, addressGroup, takeAttempt } from "../src/lib/authlimit";
import { createUser } from "../src/lib/users";
import { signupOpen } from "../src/lib/signup";
import { freshStore, type MemStore } from "./helpers";

const PASS = "sufficiently-long-pass";
const at = new Date("2026-11-28T12:00:00Z");

function post(path: string, email: string, password: string, ip: string | undefined = "203.0.113.7") {
  return handler(new Request("http://portal.test" + path, { method: "POST", body: JSON.stringify({ email, password }) }), { ip } as any);
}

let store: MemStore;
beforeEach(() => {
  store = freshStore();
  process.env.SIGNUP = "open";
});
afterEach(() => {
  delete process.env.SIGNUP;
});

describe("attempt limits", () => {
  it("one address gets ten tries at one account in a window, and the eleventh is refused even with the right password", async () => {
    await createUser("a@example.com", PASS);
    for (let i = 0; i < 10; i++) expect((await post("/api/auth/login", "a@example.com", "wrong-password")).status).toBe(401);
    const r = await post("/api/auth/login", "a@example.com", PASS);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect((await post("/api/auth/login", "a@example.com", PASS, "198.51.100.4")).status).toBe(200);
  });

  it("another spelling of the address shares the count", async () => {
    for (let i = 0; i < 10; i++) await takeAttempt("login", "ip", "a@example.com", at);
    expect((await takeAttempt("login", "ip", "  A@Example.com ", at)).allowed).toBe(false);
  });

  it("one address trying many accounts stops at thirty", async () => {
    for (let i = 0; i < 30; i++) expect((await takeAttempt("login", "ip", `u${i}@example.com`, at)).allowed).toBe(true);
    expect((await takeAttempt("login", "ip", "u99@example.com", at)).allowed).toBe(false);
  });

  it("many addresses trying one account stop at fifty", async () => {
    for (let i = 0; i < 50; i++) expect((await takeAttempt("login", `ip${i}`, "a@example.com", at)).allowed).toBe(true);
    expect((await takeAttempt("login", "ip-new", "a@example.com", at)).allowed).toBe(false);
  });

  it("the next window starts again", async () => {
    for (let i = 0; i < 10; i++) await takeAttempt("login", "ip", "a@example.com", at);
    expect((await takeAttempt("login", "ip", "a@example.com", at)).allowed).toBe(false);
    expect((await takeAttempt("login", "ip", "a@example.com", new Date(at.getTime() + 900_000))).allowed).toBe(true);
  });

  it("parallel attempts never pass more than the limit", async () => {
    const all = await Promise.all(Array.from({ length: 25 }, () => takeAttempt("login", "ip", "a@example.com", at)));
    expect(all.filter((r) => r.allowed).length).toBeLessThanOrEqual(10);
  });

  it("five registrations an hour from one address, the sixth refused and not stored", async () => {
    for (let i = 0; i < 5; i++) expect((await post("/api/auth/register", `n${i}@example.com`, PASS)).status).toBe(201);
    expect((await post("/api/auth/register", "n5@example.com", PASS)).status).toBe(429);
    expect((await store.list({ prefix: "users/" })).blobs.length).toBe(5);
  });

  it("an IPv6 caller is counted by its /64, however the address is written", async () => {
    const same = ["2001:db8:1:2::1", "2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd", "2001:DB8:1:2::ffff%eth0", "2001:db8:1:2:1:2:192.0.2.1"];
    expect(new Set(same.map(addressGroup))).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(addressGroup("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(addressGroup("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressGroup("::1")).toBe("0:0:0:0::/64");
    expect(addressGroup("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressGroup("203.0.113.7")).toBe("203.0.113.7");
    expect(addressGroup("unknown")).toBe("unknown");
    for (const bad of ["1::2::3", "zz:1:2:3:4:5:6:7", "1:2:3"]) expect(addressGroup(bad)).toBe(bad);
    for (let i = 0; i < 5; i++) expect((await post("/api/auth/register", `v${i}@example.com`, PASS, `2001:db8:1:2::${i + 1}`)).status).toBe(201);
    expect((await post("/api/auth/register", "v5@example.com", PASS, "2001:db8:1:2:ffff::9")).status).toBe(429);
    expect((await post("/api/auth/register", "v6@example.com", PASS, "2001:db8:1:3::1")).status).toBe(201);
  });

  it("no counter key holds an address or an e-mail", async () => {
    await takeAttempt("login", "203.0.113.7", "a@example.com", at);
    const keys = (await store.list({ prefix: "authlimit/" })).blobs.map((b) => b.key);
    expect(keys.length).toBe(ATTEMPT_RULES.login.length + 1); // the per-rule counters and the one global pre-login counter
    for (const k of keys) expect(k).not.toMatch(/203|example|@/);
  });
});

describe("the registration switch", () => {
  it("closed refuses a new account, stores nothing, and leaves sign-in working", async () => {
    await createUser("a@example.com", PASS);
    process.env.SIGNUP = "Closed";
    const r = await post("/api/auth/register", "b@example.com", PASS);
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe("signup_closed");
    expect((await store.list({ prefix: "users/" })).blobs.length).toBe(1);
    expect((await post("/api/auth/login", "a@example.com", PASS)).status).toBe(200);
  });

  it("is closed unless set to open, and says so on health", async () => {
    for (const v of [undefined, "", "closed", "opne", "true", "1"]) expect(signupOpen(v)).toBe(false);
    for (const v of ["open", " Open ", "OPEN"]) expect(signupOpen(v)).toBe(true);
    const flag = async () => (await (await health(new Request("http://portal.test/api/health"), {} as any)).json()).signup_open;
    expect(await flag()).toBe(true);
    delete process.env.SIGNUP;
    expect(await flag()).toBe(false);
    const r = await post("/api/auth/register", "c@example.com", PASS);
    expect(r.status).toBe(403);
    expect((await store.list({ prefix: "users/" })).blobs.length).toBe(0);
  });
});
