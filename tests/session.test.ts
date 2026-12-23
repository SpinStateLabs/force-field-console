import { describe, it, expect, beforeEach } from "vitest";
import { freshStore } from "./helpers";
import { issueSession, readSession, checkSession, sessionCookie, revokeSession, revokeAllSessions, csrfFor, SESSION_TTL_S, sessionKey } from "../src/lib/session";
import { portalStore } from "../src/lib/store";

const NAME = "__Host-ff_session";
const get = (cookie: string, method = "GET", extra: Record<string, string> = {}) =>
  new Request("http://portal.test/api/me", { method, headers: { cookie, ...extra } });

describe("server-side session (C-W2-21a; ADR-0159 I3, I8)", () => {
  beforeEach(() => {
    freshStore();
  });

  it("issueSession -> readSession round-trips via the __Host-ff_session cookie", async () => {
    const sid = await issueSession("user-1");
    const cookie = sessionCookie(sid);
    expect(cookie.startsWith(NAME + "=")).toBe(true);
    expect(await readSession(get(cookie.split(";")[0]))).toBe("user-1");
  });

  it("the store holds a hash of the id, never the id", async () => {
    const sid = await issueSession("user-1");
    const store = await portalStore();
    expect(await store.get("sessions/" + sid)).toBeNull();
    expect(await store.get(sessionKey(sid), { type: "json" })).not.toBeNull();
  });

  it("an unknown or tampered id is refused; no cookie is refused", async () => {
    const sid = await issueSession("user-1");
    expect(await readSession(get(`${NAME}=${sid}x`))).toBeNull();
    expect(await readSession(new Request("http://portal.test/api/me"))).toBeNull();
  });

  it("revoking a session ends it at once (server side)", async () => {
    const sid = await issueSession("user-1");
    expect(await readSession(get(`${NAME}=${sid}`))).toBe("user-1");
    await revokeSession(sid);
    const c = await checkSession(get(`${NAME}=${sid}`));
    expect(c).toEqual({ ok: false, reason: "unknown" });
  });

  it("revoking every session of an account ends them all, and a session created before the floor stays dead even if its record survives", async () => {
    const a = await issueSession("user-1", { now: new Date("2026-01-01T00:00:00Z") });
    const b = await issueSession("user-1", { now: new Date("2026-01-01T00:00:01Z") });
    const other = await issueSession("user-2");
    // Put a's record back after the revocation: the floor alone must refuse it.
    const store = await portalStore();
    const rec = await store.get(sessionKey(a), { type: "json" });
    expect(await revokeAllSessions("user-1", new Date("2026-01-02T00:00:00Z"))).toBe(2);
    await store.setJSON(sessionKey(a), rec);
    expect(await checkSession(get(`${NAME}=${a}`), new Date("2026-01-02T00:00:01Z"))).toEqual({ ok: false, reason: "revoked" });
    expect(await checkSession(get(`${NAME}=${b}`))).toMatchObject({ ok: false });
    expect(await readSession(get(`${NAME}=${other}`))).toBe("user-2");
  });

  it("the session floor never moves backwards: a later call with an earlier `now` leaves it, and sessions stay refused", async () => {
    const a = await issueSession("user-1", { now: new Date("2026-01-01T00:00:00Z") });
    const store = await portalStore();
    const mid = await issueSession("user-1", { now: new Date("2026-01-04T00:00:00Z") });
    const rec = await store.get(sessionKey(a), { type: "json" });
    const recMid = await store.get(sessionKey(mid), { type: "json" });
    await revokeAllSessions("user-1", new Date("2026-01-05T00:00:00Z"));
    await revokeAllSessions("user-1", new Date("2026-01-03T00:00:00Z")); // earlier now (clock skew)
    expect(await store.get("session_floor/user-1", { type: "json" })).toEqual({ valid_after: "2026-01-05T00:00:00.000Z" });
    // Surviving records of sessions made before the higher floor stay dead (the floor alone refuses them).
    await store.setJSON(sessionKey(a), rec);
    await store.setJSON(sessionKey(mid), recMid);
    expect(await checkSession(get(`${NAME}=${a}`), new Date("2026-01-05T00:00:01Z"))).toEqual({ ok: false, reason: "revoked" });
    expect(await checkSession(get(`${NAME}=${mid}`), new Date("2026-01-05T00:00:01Z"))).toEqual({ ok: false, reason: "revoked" });
    // A later call does raise it.
    await revokeAllSessions("user-1", new Date("2026-01-06T00:00:00Z"));
    expect(await store.get("session_floor/user-1", { type: "json" })).toEqual({ valid_after: "2026-01-06T00:00:00.000Z" });
  });

  it("expires after the lifetime, not before", async () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const sid = await issueSession("user-1", { now: t0 });
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    expect((await checkSession(get(`${NAME}=${sid}`), at(SESSION_TTL_S - 1))).ok).toBe(true);
    expect(await checkSession(get(`${NAME}=${sid}`), at(SESSION_TTL_S))).toEqual({ ok: false, reason: "expired" });
  });

  it("CSRF: a write without the token, or with another, is refused; reads need none; the right token passes", async () => {
    const sid = await issueSession("user-1");
    const cookie = `${NAME}=${sid}`;
    expect(await checkSession(get(cookie, "POST"))).toEqual({ ok: false, reason: "csrf" });
    expect(await checkSession(get(cookie, "POST", { "x-csrf-token": "wrong" }))).toEqual({ ok: false, reason: "csrf" });
    const other = await issueSession("user-1");
    expect(await checkSession(get(cookie, "DELETE", { "x-csrf-token": (await csrfFor(other))! }))).toEqual({ ok: false, reason: "csrf" });
    expect((await checkSession(get(cookie, "GET"))).ok).toBe(true);
    expect((await checkSession(get(cookie, "POST", { "x-csrf-token": (await csrfFor(sid))! }))).ok).toBe(true);
    expect(await readSession(get(cookie, "PUT"))).toBeNull();
  });

  describe("a cookie planted from a sibling host does not authenticate (C-W2-31)", () => {
    it("the old, non-__Host- name is not read, whatever its attributes were", async () => {
      const sid = await issueSession("user-1");
      expect(await readSession(get(`ff_session=${sid}`))).toBeNull();
      expect(await readSession(get(`x${NAME}=${sid}`))).toBeNull();
      expect(await readSession(get(`__Secure-ff_session=${sid}`))).toBeNull();
    });
    it("two cookies of the session name are refused, even if one is valid", async () => {
      const sid = await issueSession("user-1");
      expect(await checkSession(get(`${NAME}=planted; ${NAME}=${sid}`))).toEqual({ ok: false, reason: "ambiguous_cookie" });
    });
  });
});
