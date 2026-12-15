// C-W0-15: no code path returns, or reaches, a shared route. The gateway routes a request to the caller's own ready
// dedicated estate or refuses it. Four proofs: (1) a table over every tier and every estate status; (2) the types
// no longer admit a "sandbox" route; (3) the two variable names that configured the shared origin appear nowhere under
// src/ or netlify/; (4) with both variables set, the gateway sends no request to that origin.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import handler from "../netlify/functions/gateway.mts";
import { freshStore, readyEstate } from "./helpers";
import { createUser, type Tier, type User } from "../src/lib/users";
import { TIERS } from "../src/lib/tiers";
import { issueKey } from "../src/lib/keys";
import { INTERNAL_ESTATE_APP_PREFIX, newAppName, queueEstate, resolveRoute, saveEstate, type Estate, type EstateStatus, type Route } from "../src/lib/estates";
import { estateOrigin } from "../src/lib/fly";
import { routeDecision, type RefusalCode } from "../src/lib/upstream";

const ctx = {} as any;
const ROOT = join(__dirname, "..");
const FLY_ENV = { FLY_API_TOKEN: "fo1_test", FLY_ORG_SLUG: "personal", FLY_ESTATE_IMAGE: "registry.fly.io/x:y", ESTATE_SECRET_MASTER: "master-0123456789" };
const STATUSES: EstateStatus[] = ["pending_manual", "provisioning", "ready", "suspended", "error"];
const TIER_NAMES = Object.keys(TIERS) as Tier[];

// The names are assembled so this file is not itself the thing a repository-wide search for them finds first.
const URL_VAR = "ESTATE" + "_URL";
const SECRET_VAR = "ESTATE" + "_SHARED_SECRET";

function estateRecord(user: User, status: EstateStatus, patch: Partial<Estate> = {}): Estate {
  return {
    user_id: user.id,
    app: newAppName(user.id),
    region: "yyz",
    status,
    step: status === "ready" ? "done" : "create_app",
    attempts: 0,
    polls: 0,
    error: null,
    log: [],
    volume_id: null,
    machine_id: null,
    ips: [],
    url: status === "ready" ? estateOrigin(newAppName(user.id)) : null,
    grantor: "g",
    roster: {} as any,
    public_keys: {},
    fingerprints: {},
    self_agents: {},
    posture: null,
    anthropic_key_set_at: null,
    image: null,
    health: null,
    upgrade_failed_image: null,
    suspended_from: null,
    lease_until: null,
    ...patch,
  } as Estate;
}

describe("(1) resolveRoute: every tier x every estate status is `estate` or `refuse`", () => {
  const cases: [Tier, string, Estate | null][] = [];
  for (const tier of TIER_NAMES) {
    const u = { id: "u1", tier } as User;
    cases.push([tier, "no record", null]);
    for (const st of STATUSES) cases.push([tier, st, estateRecord(u, st)]);
    cases.push([tier, "ready + suspend_pending", estateRecord(u, "ready", { suspend_pending: { failed: false } as any })]);
    cases.push([tier, "ready, no url", estateRecord(u, "ready", { url: null })]);
    cases.push([tier, "internal app (ff-int-*), ready", estateRecord(u, "ready", { app: INTERNAL_ESTATE_APP_PREFIX + "gate", url: "https://ff-int-gate.fly.dev" })]);
    cases.push([tier, "internal app (ff-int-*), suspended", estateRecord(u, "suspended", { app: INTERNAL_ESTATE_APP_PREFIX + "gate" })]);
  }

  beforeEach(() => {
    process.env.ESTATE_SECRET_MASTER = FLY_ENV.ESTATE_SECRET_MASTER; // the derived estate secret needs it
  });
  afterEach(() => {
    delete process.env.ESTATE_SECRET_MASTER;
  });

  it("covers every tier and every status", () => {
    expect(TIER_NAMES.length).toBeGreaterThanOrEqual(3);
    for (const tier of TIER_NAMES) for (const st of STATUSES) expect(cases.some(([t, label]) => t === tier && label === st), `${tier} ${st}`).toBe(true);
  });

  it.each(cases)("%s / %s: the route is estate or refuse, never anything else", (tier, _label, estate) => {
    const r = resolveRoute({ id: "u1", tier } as User, estate);
    expect(["estate", "refuse"]).toContain(r.kind);
    expect(Object.keys(r)).not.toContain("sandbox");
    expect(JSON.stringify(r)).not.toMatch(/sandbox/i);
  });

  it.each(cases)("%s / %s: only a ready, settled, customer-named record with a url is `estate`", (tier, label, estate) => {
    const r = resolveRoute({ id: "u1", tier } as User, estate);
    const reaches = label === "ready"; // the one case in the table that is a customer's own ready estate
    expect(r.kind === "estate", label).toBe(reaches);
    if (r.kind === "refuse") expect([403, 503]).toContain(r.status);
  });

  it("ownership: a ready record that is not this user's derived app and exact origin is refused (probe cases)", () => {
    const u = { id: "u1", tier: "operator" } as User;
    const own = newAppName(u.id);
    const probes: [string, string][] = [
      ["FF-INT-gate", "https://ff-int-gate.fly.dev"],
      ["ff-field-prod", "https://ff-field-prod.fly.dev"],
      ["ff-field-dev", "https://ff-field-dev.fly.dev"],
      ["force-field-sandbox", "https://force-field-sandbox.fly.dev"],
      ["x-ff-int-y", "https://x-ff-int-y.fly.dev"],
      [own, "http://ff-int-x.internal:8080"],
      [own, `https://${own}.fly.dev.evil.test`],
      [own, `https://${own}.fly.dev/`],
      [own, `https://${own.toUpperCase()}.FLY.DEV`],
      ["ff-est-deadbeef", estateOrigin("ff-est-deadbeef")],
    ];
    for (const [app, url] of probes) {
      expect(resolveRoute(u, estateRecord(u, "ready", { app, url })), app + " " + url).toMatchObject({ kind: "refuse" });
    }
    expect(resolveRoute(u, estateRecord(u, "ready", { app: own, url: estateOrigin(own) }))).toMatchObject({ kind: "estate" });
  });

  it("a record that names an internal ff-int-* estate is refused as no_estate_record (ADR-0167 RS10, Proposed)", () => {
    const u = { id: "u1", tier: "operator" } as User;
    for (const st of STATUSES) {
      const r = resolveRoute(u, estateRecord(u, st, { app: INTERNAL_ESTATE_APP_PREFIX + "x", url: "https://ff-int-x.fly.dev" }));
      expect(r, st).toMatchObject({ kind: "refuse", status: 403, code: "no_estate_record" });
    }
  });

  it("no record, and a queued (pending_manual) record, are refusals with fixed codes", () => {
    const u = { id: "u1", tier: "sandbox" } as User;
    expect(resolveRoute(u, null)).toMatchObject({ kind: "refuse", status: 403, code: "no_estate_record" });
    expect(resolveRoute(u, estateRecord(u, "pending_manual"))).toMatchObject({ kind: "refuse", status: 503, code: "estate_pending" });
  });
});

describe("(2) the types no longer admit a shared route", () => {
  it("the compiler refuses a `sandbox` Route, a RouteKind member, a per-route flag and a refusal code (checked by tsc)", () => {
    // @ts-expect-error "sandbox" is not a Route kind
    const a: Route = { kind: "sandbox" };
    // @ts-expect-error routeDecision takes no route kind
    routeDecision("GET", "/ledger/health", "sandbox");
    // @ts-expect-error "not_on_sandbox" is not a refusal code
    const c: RefusalCode = "not_on_sandbox";
    void a;
    void c;
    expect(true).toBe(true);
  });
});

describe("(3) the shared-origin variables appear nowhere under src/ or netlify/", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  }

  it("neither name is in any file there", () => {
    const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "netlify"))];
    expect(files.length).toBeGreaterThan(10);
    const hits = files.filter((f) => {
      const t = readFileSync(f, "utf-8");
      return t.includes(URL_VAR) || t.includes(SECRET_VAR);
    });
    expect(hits).toEqual([]);
  });

  it("the health report carries no estate_attached flag", () => {
    expect(readFileSync(join(ROOT, "netlify/functions/health.mts"), "utf-8")).not.toContain("estate_attached");
  });
});

describe("(4) with both variables set, the gateway sends nothing to that origin", () => {
  const SHARED = "https://shared-origin.example";
  let user: User;
  let key: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  const call = (path = "/sentinel/check") =>
    handler(new Request("http://portal.test/api/v1" + path, { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: "{}" }), ctx);
  const origins = () => fetchMock.mock.calls.map((c) => new URL(String((c as [string])[0])).origin);

  beforeEach(async () => {
    freshStore();
    Object.assign(process.env, FLY_ENV);
    process.env[URL_VAR] = SHARED;
    process.env[SECRET_VAR] = "fake-shared-secret";
    user = await createUser("noshared@example.com", "sufficiently-long-pass");
    key = (await issueKey(user, "t")).plaintext;
    fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of Object.keys(FLY_ENV)) delete process.env[k];
    delete process.env[URL_VAR];
    delete process.env[SECRET_VAR];
  });

  it("an account with no estate record is refused and no request is made", async () => {
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("no_estate_record");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a queued, provisioning, suspended or errored record is refused and no request is made", async () => {
    const e = await queueEstate(user);
    for (const st of ["pending_manual", "provisioning", "suspended", "error"] as EstateStatus[]) {
      e.status = st;
      await saveEstate(e);
      expect((await call()).status, st).toBeGreaterThanOrEqual(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a record that names an internal ff-int-* estate is refused and no request is made", async () => {
    const e = await readyEstate(user);
    e.app = INTERNAL_ESTATE_APP_PREFIX + "gate";
    e.url = "https://ff-int-gate.fly.dev";
    await saveEstate(e);
    const res = await call();
    expect([res.status, (await res.json()).error.code]).toEqual([403, "no_estate_record"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a ready dedicated estate is reached at its own origin only, never the configured one", async () => {
    const e = await readyEstate(user);
    for (const p of ["/sentinel/check", "/gateway/v1/messages", "/registry/agents"]) expect((await call(p)).status).toBe(200);
    expect(origins()).toEqual([e.url, e.url, e.url]);
    expect(origins()).not.toContain(SHARED);
    for (const c of fetchMock.mock.calls) expect(String((c as [string])[0])).toMatch(/^https:\/\/ff-est-[0-9a-f]{8}\.fly\.dev\//);
    for (const c of fetchMock.mock.calls) expect(new Headers((c as [string, RequestInit])[1].headers).get("x-field-auth")).not.toBe("fake-shared-secret");
  });
});
