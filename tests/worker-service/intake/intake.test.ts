import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadIntakeConfig, parseKeySet, parsePins } from "../../../worker-service/src/intake/config.ts";
import { intakeEnabled, pollOnce } from "../../../worker-service/src/intake/intake.ts";
import { JOB_TYPES, REFUSALS } from "../../../worker-service/src/intake/refusals.ts";
import { verifyAudit } from "../../../worker-service/src/audit.ts";
import {
  AUD, ESTATE, KEYSET, NOW, ORG, TYP, billing, claims, config, current, jws, next, retired, rig, stranger, wire,
  wrongPurpose,
} from "./helpers.ts";

const NEEDS_RECORD = ["provision", "upgrade", "resume"];

describe("accepted jobs", () => {
  it.each([...JOB_TYPES])("%s reaches the seam", async (type) => {
    const r = rig(type === "set-customer-key" ? { proof: { verify: async () => null }, config: config({ proofAuthMaxAgeS: 60 }) } : {});
    expect(await r.send(jws(claims(type)))).toEqual({ outcome: "accepted" });
    expect(r.accepted).toHaveLength(1);
    expect(r.accepted[0].job.type).toBe(type);
    expect(r.accepted[0].record === null).toBe(!NEEDS_RECORD.includes(type));
    expect(r.feed.pulls).toEqual(NEEDS_RECORD.includes(type) ? [{ organisationId: ORG, audience: AUD }] : []);
    expect(verifyAudit(r.db).seq).toBeGreaterThan(0);
  });

  it("the job types are exactly the five", () => {
    expect([...JOB_TYPES]).toEqual(["provision", "status", "set-customer-key", "upgrade", "resume"]);
  });

  it("accepts the next key", async () => {
    const r = rig();
    const t = jws(claims("status"), next.privateKey, { alg: "EdDSA", typ: TYP, kid: "job-next" });
    expect(await r.send(t)).toEqual({ outcome: "accepted" });
  });

  it("accepts the same record pulled again, for a second job", async () => {
    const r = rig();
    expect(await r.send(jws(claims("upgrade")))).toEqual({ outcome: "accepted" });
    expect(await r.send(jws(claims("resume")))).toEqual({ outcome: "accepted" });
  });
});

async function refused(code: string, token: string, over: Parameters<typeof rig>[0] = {}, setup?: (r: ReturnType<typeof rig>) => void) {
  const r = rig(over);
  setup?.(r);
  const res = await r.send(token);
  expect(res).toEqual({ outcome: "refused", code });
  expect(r.accepted).toHaveLength(0);
  const last = r.auditRows().at(-1)!;
  expect(last.kind).toBe("job_refused");
  expect(JSON.parse(last.body).code).toBe(code);
  return r;
}

describe("signature and key", () => {
  it("forged signature", async () => {
    await refused("job_bad_signature", jws(claims("status"), stranger.privateKey));
  });
  it("key not in the set", async () => {
    await refused("job_unknown_key", jws(claims("status"), stranger.privateKey, { alg: "EdDSA", typ: TYP, kid: "nope" }));
  });
  it("retired key", async () => {
    await refused("job_key_retired", jws(claims("status"), retired.privateKey, { alg: "EdDSA", typ: TYP, kid: "job-retired" }));
  });
  it("key of another purpose", async () => {
    await refused("job_wrong_purpose", jws(claims("status"), wrongPurpose.privateKey, { alg: "EdDSA", typ: TYP, kid: "result-key" }));
  });
  it.each([
    ["alg none", { alg: "none", typ: TYP, kid: "job-current" }],
    ["another typ", { alg: "EdDSA", typ: "JWT", kid: "job-current" }],
    ["an extra header", { alg: "EdDSA", typ: TYP, kid: "job-current", jwk: {} }],
  ])("header with %s", async (_n, header) => {
    await refused("job_malformed", jws(claims("status"), current.privateKey, header));
  });
  it.each(["", "a.b", "a.b.c.d", "!!.!!.!!"])("not a compact JWS: %j", async (t) => {
    await refused("job_malformed", t);
  });
  it.each([
    ["an unknown claim", { role: "admin" }], ["a missing nonce", { nonce: undefined }], ["a text iat", { iat: "1" }],
    ["a bad organisation id", { organisation_id: "x" }], ["a numeric estate_id", { estate_id: 5 }],
    ["an object payload", { payload: {} }],
  ])("claims with %s", async (_n, over) => {
    await refused("job_malformed", jws(claims("status", over)));
  });
});

describe("audience and time", () => {
  it("another audience", async () => {
    await refused("job_wrong_audience", jws(claims("status", { aud: "ff-console" })));
  });
  it("expired", async () => {
    await refused("job_expired", jws(claims("status", { iat: NOW - 100, exp: NOW })));
  });
  it("issued in the future beyond the skew", async () => {
    await refused("job_not_yet_valid", jws(claims("status", { iat: NOW + 31, exp: NOW + 90 })));
  });
  it("within the skew is accepted", async () => {
    expect(await rig().send(jws(claims("status", { iat: NOW + 30, exp: NOW + 90 })))).toEqual({ outcome: "accepted" });
  });
  it("longer lived than the maximum", async () => {
    await refused("job_lifetime_too_long", jws(claims("status", { iat: NOW, exp: NOW + 301 })));
  });
});

describe("replay", () => {
  it("the same job twice", async () => {
    const r = rig();
    const t = jws(claims("status"));
    expect(await r.send(t)).toEqual({ outcome: "accepted" });
    expect(await r.send(t)).toEqual({ outcome: "refused", code: "job_replayed" });
    expect(r.accepted).toHaveLength(1);
  });
  it("after a restart: the nonce is persisted", async () => {
    const a = rig();
    const t = jws(claims("status"));
    await a.send(t);
    a.db.close();
    const b = rig({}, a.path);
    expect(await b.send(t)).toEqual({ outcome: "refused", code: "job_replayed" });
  });
  it("a new nonce on a used job_id, and a new job_id on a used nonce", async () => {
    const r = rig();
    const c = claims("status");
    await r.send(jws(c));
    expect(await r.send(jws({ ...c, nonce: "another-nonce-000000" }))).toEqual({ outcome: "refused", code: "job_replayed" });
    expect(await r.send(jws({ ...c, job_id: "another-job" }))).toEqual({ outcome: "refused", code: "job_replayed" });
  });
  it("a forged job does not burn a nonce", async () => {
    const r = rig();
    const c = claims("status");
    await r.send(jws(c, stranger.privateKey));
    expect(await r.send(jws(c))).toEqual({ outcome: "accepted" });
  });
  it("keeps a nonce until its expiry plus the maximum lifetime", async () => {
    let now = NOW;
    const r = rig({ nowS: () => now });
    await r.send(jws(claims("status", { nonce: "kept-nonce-0000000", exp: NOW + 50 })));
    const held = () => r.db.prepare("SELECT count(*) AS n FROM intake_nonces WHERE nonce = 'kept-nonce-0000000'").get()?.n;
    const other = () => r.send(jws(claims("status", { iat: now, exp: now + 50 })));
    now = NOW + 50 + 300; // exp + maximum lifetime (the fixture config's 300)
    await other();
    expect(held()).toBe(1);
    now += 1;
    await other();
    expect(held()).toBe(0);
  });
  it("purges only nonces long past expiry", async () => {
    let now = NOW;
    const r = rig({ nowS: () => now });
    const t = jws(claims("status"));
    await r.send(t);
    now = NOW + 49; // still inside the window
    await r.send(jws(claims("status", { iat: now, exp: now + 50 })));
    expect(await r.send(t)).toEqual({ outcome: "refused", code: "job_replayed" });
    now = NOW + 1000;
    await r.send(jws(claims("status", { iat: now, exp: now + 50 })));
    expect(r.db.prepare("SELECT count(*) AS n FROM intake_nonces").get()?.n).toBe(1);
  });
});

describe("payload and user_id (C5 section 1)", () => {
  it.each(["provision", "status", "upgrade", "resume"])("a payload on %s is refused and never reaches the seam", async (type) => {
    for (const payload of ["x", ""]) await refused("job_fields_invalid", jws(claims(type, { payload })));
  });
  it.each(["usr-", "u-1", "0001", "usr-A", "usr-a:b", "usr--a", "usr-a-", `usr-${"a".repeat(125)}`])("user_id %j is refused", async (user_id) => {
    await refused("job_malformed", jws(claims("set-customer-key", { user_id })), { config: config({ proofAuthMaxAgeS: 60 }), proof: { verify: async () => null } });
  });
  it.each(["usr-a", "usr-test0001", "usr-a.b_c-d", `usr-${"a".repeat(124)}`])("user_id %j is accepted", async (user_id) => {
    const r = rig({ config: config({ proofAuthMaxAgeS: 60 }), proof: { verify: async () => null } });
    expect(await r.send(jws(claims("set-customer-key", { user_id })))).toEqual({ outcome: "accepted" });
  });
});

describe("a verified record raises the stored sequence even when it is refused (ADR-0161 E11)", () => {
  const upgrade = () => jws(claims("upgrade"));
  const older = { sequence: 5 };
  it.each([
    ["trialing with an expiry", { status: "trialing" }, "record_unpaid"],
    ["past_due with an expiry", { status: "past_due" }, "record_unpaid"],
    ["canceled with an expiry", { status: "canceled" }, "record_unverifiable"],
    ["active without an expiry", { expires_at: null }, "record_unverifiable"],
    ["already expired", { issued_at: NOW - 50, expires_at: NOW }, "record_stale"],
    ["grant window too long", { expires_at: NOW + 4000 }, "record_unverifiable"],
    ["expiry after the term", { term: { start: NOW - 1000, end: NOW + 10 } }, "record_unverifiable"],
    ["issued in the future", { issued_at: NOW + 500, expires_at: NOW + 900 }, "record_unverifiable"],
    ["removing, with an older issue time", { status: "canceled", expires_at: null, issued_at: NOW - 200 }, "record_stale"],
  ])("%s, then an older active record is stale, after a restart too", async (_n, over, code) => {
    const a = rig();
    a.feed.set(ORG, wire({ sequence: 4 }));
    expect(await a.send(upgrade())).toEqual({ outcome: "accepted" });
    a.feed.set(ORG, wire({ sequence: 9, ...over }));
    expect(await a.send(upgrade())).toEqual({ outcome: "refused", code });
    a.db.close();
    const b = rig({}, a.path);
    b.feed.set(ORG, wire(older));
    expect(await b.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
    expect(b.accepted).toHaveLength(0);
  });
  it("a refused record pulled again is still refused", async () => {
    for (const over of [{ status: "trialing" }, { status: "canceled", expires_at: null, issued_at: NOW - 200 }, { issued_at: NOW - 200 }]) {
      const r = rig();
      await r.send(upgrade());
      r.feed.set(ORG, wire({ sequence: 9, ...over }));
      await r.send(upgrade());
      expect((await r.send(upgrade())).outcome).toBe("refused");
      expect(r.accepted).toHaveLength(1);
    }
  });
  it("an older record never lowers the stored sequence, however often it is pulled", async () => {
    const r = rig();
    r.feed.set(ORG, wire({ sequence: 9 }));
    await r.send(upgrade());
    for (const over of [older, { ...older, status: "trialing" }, older]) {
      r.feed.set(ORG, wire(over));
      expect((await r.send(upgrade())).outcome).toBe("refused");
    }
    expect(r.db.prepare("SELECT sequence FROM intake_records").get()?.sequence).toBe(9);
    expect(r.accepted).toHaveLength(1);
  });
  it("a record issued in the future does not raise the issue-time floor", async () => {
    const r = rig();
    r.feed.set(ORG, wire({ sequence: 9, issued_at: NOW + 5000, expires_at: NOW + 5900 }));
    await r.send(upgrade());
    r.feed.set(ORG, wire({ sequence: 10 }));
    expect(await r.send(upgrade())).toEqual({ outcome: "accepted" });
  });
  it.each([["paying", {}], ["removing", { status: "canceled", expires_at: null }]])(
    "a future-dated %s record raises the issue-time floor once it is taken as current", async (_n, over) => {
      let now = NOW;
      const r = rig({ nowS: () => now });
      const send = () => r.send(jws(claims("upgrade", { iat: now - 10, exp: now + 50 })));
      expect(await send()).toEqual({ outcome: "accepted" }); // sequence 5, issued NOW - 100
      r.feed.set(ORG, wire({ sequence: 9, issued_at: NOW + 500, expires_at: NOW + 1400, ...over }));
      expect((await send()).outcome).toBe("refused"); // issued in the future: stored, floor unchanged
      now = NOW + 600;
      await send(); // the same record, now current
      r.feed.set(ORG, wire({ sequence: 10, issued_at: NOW + 100, expires_at: NOW + 1000 }));
      expect(await send()).toEqual({ outcome: "refused", code: "record_stale" });
    });
  it("an older-issued removing record does not lower the issue-time floor", async () => {
    const r = rig();
    await r.send(upgrade()); // sequence 5, issued NOW - 100
    r.feed.set(ORG, wire({ sequence: 9, status: "canceled", expires_at: null, issued_at: NOW - 200 }));
    await r.send(upgrade());
    r.feed.set(ORG, wire({ sequence: 10, issued_at: NOW - 150 }));
    expect(await r.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
  });
  it("another body at the held sequence is refused on every pull, never swapped in", async () => {
    const r = rig();
    await r.send(upgrade()); // sequence 5
    r.feed.set(ORG, wire({ sequence: 9, status: "canceled", expires_at: null })); // removing record held at 9
    expect((await r.send(upgrade())).outcome).toBe("refused");
    r.feed.set(ORG, wire({ sequence: 9, issued_at: NOW - 50 })); // a paying body at the same sequence
    expect(await r.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
    expect(await r.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
    expect(r.accepted).toHaveLength(1);
  });
  it.each([
    ["a forged record", wire({ sequence: 9 }, stranger.privateKey)],
    ["another audience", wire({ sequence: 9, audience: "console" })],
    ["another organisation", wire({ sequence: 9, organisation_id: "org-0002" })],
    ["another mode", wire({ sequence: 9, mode: "test" })],
    ["another product", wire({ sequence: 9, product: "other-product" })],
  ])("%s does not raise it", async (_n, w) => {
    const r = rig();
    r.feed.set(ORG, w);
    await r.send(upgrade());
    r.feed.set(ORG, wire(older));
    expect(await r.send(upgrade())).toEqual({ outcome: "accepted" });
  });
});

describe("organisation_id grammar", () => {
  it.each(["org-ABC:..", "org-A", "org-aB", "org-a.", "org-a-", "org-a_", "org-.a", "org-a:b", "org-", `org-${"a".repeat(125)}`])(
    "%j is refused", async (organisation_id) => {
      await refused("job_malformed", jws(claims("provision", { organisation_id })));
    });
  it.each(["org-a", "org-0001", "org-test0001", "org-a.b_c-d", `org-${"a".repeat(124)}`])("%j is accepted", async (organisation_id) => {
    const r = rig();
    r.feed.set(organisation_id, wire({ organisation_id }));
    expect(await r.send(jws(claims("provision", { organisation_id })))).toEqual({ outcome: "accepted" });
  });
});

describe("type, fields and binding", () => {
  it.each(["destroy", "handoff", "gateway-credential", "DESTROY", ""])("type %j is unknown", async (type) => {
    await refused("job_unknown_type", jws(claims(type || "x", { type })));
  });
  it("a destroy request has no route: no such type, nothing reaches the seam, the estate is untouched", async () => {
    const r = await refused("job_unknown_type", jws(claims("destroy")));
    expect(JOB_TYPES).not.toContain("destroy");
    expect(r.db.prepare("SELECT body FROM estate_lifetime").get()?.body).toContain('"running"');
    const src = join(__dirname, "../../../worker-service/src/intake");
    for (const f of readdirSync(src)) expect(readFileSync(join(src, f), "utf8")).not.toMatch(/createServer|listen\(|["']destroy["']/);
  });
  it.each([
    ["provision with an estate", "provision", { estate_id: ESTATE }],
    ["upgrade without an estate", "upgrade", { estate_id: null }],
    ["a user on an upgrade", "upgrade", { user_id: "usr-0001" }],
    ["a proof on an upgrade", "upgrade", { proof: "x" }],
    ["set-customer-key without a user", "set-customer-key", { user_id: null }],
    ["set-customer-key without a payload", "set-customer-key", { payload: undefined }],
  ])("%s", async (_n, type, over) => {
    await refused("job_fields_invalid", jws(claims(type, over)));
  });
  it.each(["status", "upgrade", "resume"])("%s on another organisation's estate", async (type) => {
    await refused("estate_not_bound", jws(claims(type, { organisation_id: "org-0002" })), {}, (r) =>
      r.feed.set("org-0002", wire({ organisation_id: "org-0002" })));
  });
  it("an estate the worker does not hold", async () => {
    await refused("estate_not_bound", jws(claims("status", { estate_id: "est-9999" })));
  });
});

describe("set-customer-key proof", () => {
  it("no proof", async () => {
    await refused("proof_missing", jws(claims("set-customer-key", { proof: undefined })));
  });
  it("JOB_PROOF_AUTH_MAX_AGE_S unset", async () => {
    await refused("proof_max_age_unset", jws(claims("set-customer-key")), { proof: { verify: async () => null } });
  });
  it("no proof verifier is built, so it is refused", async () => {
    await refused("proof_unverifiable", jws(claims("set-customer-key")), { config: config({ proofAuthMaxAgeS: 60 }) });
  });
  it("the verifier refuses, or throws", async () => {
    for (const verify of [async () => "proof_job_mismatch", async () => { throw new Error("x"); }]) {
      await refused("proof_refused", jws(claims("set-customer-key")), { config: config({ proofAuthMaxAgeS: 60 }), proof: { verify } });
    }
  });
  it("neither the ciphertext nor the proof is stored or audited", async () => {
    const r = rig({ config: config({ proofAuthMaxAgeS: 60 }), proof: { verify: async () => null } });
    await r.send(jws(claims("set-customer-key", { payload: "SECRETPAYLOAD", proof: "SECRETPROOF" })));
    expect(r.accepted[0].job.payload).toBe("SECRETPAYLOAD");
    r.db.close();
    expect(readFileSync(r.path).includes("SECRETPAYLOAD")).toBe(false);
    expect(readFileSync(r.path).includes("SECRETPROOF")).toBe(false);
    expect(statSync(r.path).size).toBeGreaterThan(0);
  });
});

describe("entitlement", () => {
  const upgrade = () => jws(claims("upgrade"));
  const withWire = (w: string) => (r: ReturnType<typeof rig>) => r.feed.set(ORG, w);
  const removing = { expires_at: null };

  it.each(NEEDS_RECORD)("forged %s for an organisation whose record is not paid", async (type) => {
    await refused("record_unpaid", jws(claims(type)), {}, withWire(wire({ status: "unpaid", ...removing })));
  });
  it.each([
    ["canceled", removing], ["past_due", removing], ["trialing", removing],
  ])("status %s is not paid", async (status, extra) => {
    await refused("record_unpaid", upgrade(), {}, withWire(wire({ status, ...extra })));
  });
  it.each(["trialing", "past_due"])("status %s with an expiry is not paid", async (status) => {
    await refused("record_unpaid", upgrade(), {}, withWire(wire({ status })));
  });
  it("comp is paid", async () => {
    const r = rig();
    r.feed.set(ORG, wire({ status: "comp", source: "operator" }));
    expect(await r.send(upgrade())).toEqual({ outcome: "accepted" });
  });
  it("no record", async () => {
    const r = await refused("record_absent", jws(claims("provision", { organisation_id: "org-none" })));
    expect(r.feed.pulls).toHaveLength(1);
  });
  it("feed unreachable", async () => {
    await refused("feed_unavailable", upgrade(), {}, (r) => { r.feed.down = true; });
  });
  it("stale: expired", async () => {
    await refused("record_stale", upgrade(), {}, withWire(wire({ issued_at: NOW - 1000, expires_at: NOW })));
  });
  it("stale: an older record after a newer removing one, across a restart", async () => {
    const a = rig();
    a.feed.set(ORG, wire({ sequence: 9, status: "canceled", expires_at: null }));
    expect(await a.send(upgrade())).toEqual({ outcome: "refused", code: "record_unpaid" });
    a.db.close();
    const b = rig({}, a.path);
    b.feed.set(ORG, wire({ sequence: 5 }));
    expect(await b.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
  });
  it.each([
    ["the same sequence with another body", { seats: 2 }],
    ["a higher sequence with an older issue time", { sequence: 6, issued_at: NOW - 200 }],
  ])("stale: %s", async (_n, over) => {
    const r = rig();
    await r.send(upgrade());
    r.feed.set(ORG, wire(over));
    expect(await r.send(upgrade())).toEqual({ outcome: "refused", code: "record_stale" });
  });
  it("wrong audience", async () => {
    await refused("record_wrong_audience", upgrade(), {}, withWire(wire({ audience: "console" })));
  });
  it.each([
    ["another organisation", { organisation_id: "org-0002" }],
    ["another mode", { mode: "test" }],
    ["a product that is not pinned", { product: "other-product" }],
  ])("mismatch: %s", async (_n, over) => {
    await refused("record_mismatch", upgrade(), {}, withWire(wire(over)));
  });
  it("forged record", async () => {
    await refused("record_unverifiable", upgrade(), {}, withWire(wire({}, stranger.privateKey)));
  });
  it("garbage from the feed", async () => {
    await refused("record_unverifiable", upgrade(), {}, withWire("{}"));
  });
  it.each(["audience", "pins"] as const)("unset %s refuses every entitlement check", async (which) => {
    for (const type of NEEDS_RECORD) {
      const r = await refused(which === "audience" ? "audience_unset" : "entitlement_unconfigured", jws(claims(type)),
        { config: config({ [which]: null }) });
      expect(r.feed.pulls).toHaveLength(0);
    }
  });
  it("an audience that is not the pinned one refuses", async () => {
    await refused("entitlement_unconfigured", upgrade(), { config: config({ audience: "other" }) });
  });
});

describe("open values fail closed", () => {
  it.each(["keys", "typ", "maxLifetimeS", "skewS"] as const)("unset %s refuses all", async (k) => {
    for (const type of JOB_TYPES) await refused("intake_unconfigured", jws(claims(type)), { config: config({ [k]: null }) });
  });
  it("an empty environment configures nothing", () => {
    expect(loadIntakeConfig({})).toEqual({
      keys: null, typ: null, maxLifetimeS: null, skewS: null, audience: null, pins: null, proofAuthMaxAgeS: null,
    });
  });
  it.each(["[placeholder]", "", "0", "-1", "1.5"])("lifetime %j is unset", (v) => {
    expect(loadIntakeConfig({ WORKER_JOB_MAX_LIFETIME_S: v }).maxLifetimeS).toBeNull();
  });
  it("placeholder strings are unset", () => {
    const c = loadIntakeConfig({ WORKER_JOB_TYP: "[placeholder]", WORKER_ENTITLEMENT_AUDIENCE: "[placeholder]" });
    expect([c.typ, c.audience]).toEqual([null, null]);
  });
  it("reads the key set and pins from their files", () => {
    const files: Record<string, string> = {
      k: JSON.stringify(KEYSET),
      p: JSON.stringify({ audience: AUD, schema_version: 2, mode: "live", max_grant_window_s: 3600, skew_s: 60,
        keys: { active: billing.raw.toString("hex"), standby: current.raw.toString("hex") }, products: ["test-product"] }),
    };
    const c = loadIntakeConfig({ WORKER_JOB_KEYS_PATH: "k", WORKER_ENTITLEMENT_PINS_PATH: "p" }, (p) => files[p]);
    expect(c.keys).toHaveLength(4);
    expect(c.pins?.keys.size).toBe(2);
  });
  it("a malformed key set or placeholder pins are unset", () => {
    const k = KEYSET.keys[0];
    for (const bad of ["x", "{}", '{"keys":[]}', JSON.stringify({ keys: [k, k] }),
      JSON.stringify({ keys: [k, { ...k, kid: "two" }] }), JSON.stringify({ keys: [{ ...k, state: "new" }] }),
      JSON.stringify({ keys: [{ ...k, x: "[placeholder]" }] })]) expect(parseKeySet(bad)).toBeNull();
    expect(parsePins(JSON.stringify({ audience: "[placeholder]" }))).toBeNull();
  });
});

describe("default off and the lease", () => {
  it('only the exact value "on" enables', () => {
    for (const v of [undefined, "", "ON", "true", "1", " on"]) expect(intakeEnabled({ WORKER_JOB_INTAKE: v })).toBe(false);
    expect(intakeEnabled({ WORKER_JOB_INTAKE: "on" })).toBe(true);
  });
  it("disabled takes nothing and writes nothing", async () => {
    const r = rig({ enabled: false });
    const before = r.auditRows().length;
    expect(await r.send(jws(claims("status")))).toEqual({ outcome: "disabled" });
    expect([r.taken.length, r.accepted.length, r.auditRows().length - before]).toEqual([0, 0, 0]);
  });
  it("main.ts does not start the intake", () => {
    expect(readFileSync(join(__dirname, "../../../worker-service/src/main.ts"), "utf8")).not.toMatch(/\/intake\/|pollOnce/);
  });
  it("without the lease nothing is taken", async () => {
    const r = rig({ lease: { guardAct: () => { throw new Error("no lease"); } } });
    expect(await r.send(jws(claims("status")))).toEqual({ outcome: "no_lease" });
    expect(r.taken).toHaveLength(0);
  });
  it("a lease lost during the checks stops the handoff", async () => {
    let calls = 0;
    await refused("lease_lost", jws(claims("upgrade")), { lease: { guardAct: () => { if (++calls > 1) throw new Error("lost"); } } });
  });
  it("an empty queue is idle", async () => {
    expect(await pollOnce(rig().deps)).toEqual({ outcome: "idle" });
  });
  it("a failing seam is recorded", async () => {
    const r = rig({ seam: { accept: async () => { throw new Error("boom"); } } });
    expect(await r.send(jws(claims("status")))).toEqual({ outcome: "handoff_failed" });
    expect(r.auditRows().at(-1)!.kind).toBe("job_handoff_failed");
  });
  it("nothing under src imports the stub feed", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true })
      .flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
    for (const d of ["../../../worker-service/src", "../../../src"]) {
      for (const f of walk(join(__dirname, d))) expect(readFileSync(f, "utf8")).not.toContain("stub-feed");
    }
  });
  it("the README table lists every refusal code", () => {
    const readme = readFileSync(join(__dirname, "../../../worker-service/README.md"), "utf8");
    for (const code of Object.keys(REFUSALS)) expect(readme).toContain(`| \`${code}\` |`);
  });
});
