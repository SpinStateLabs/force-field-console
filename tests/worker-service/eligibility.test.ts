// Image eligibility gate (C-W4-17): every `elig-*` test of ADR-0182 and ADR-0166, the ADR-0184 K4 tests, Amendment 1 (v)
// and `worker-deploy-stale-policy` (K3b (g)). Test titles start with the ADR test name.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { tempDir } from "./helpers";
import {
  H, NOW, MemSource, Volume, d, entry, envelopeOf, gateOn, index, iso, payload, policy, prov, signer, upg, jcs,
  type Signer,
} from "./elig-helpers";
import { EligibilityError, checkWorkerDeployPolicy } from "../../worker-service/src/eligibility";
import { GENESIS, rowHash } from "../../worker-service/src/audit";

let t: ReturnType<typeof tempDir>;
let vol: Volume;
let k1: Signer;
beforeEach(() => { t = tempDir(); vol = new Volume(t.dir); k1 = signer("k1", 1); });
afterEach(() => { vol.close(); t.cleanup(); });

const auditRows = (kind: string) =>
  vol.db.prepare("SELECT body FROM audit_log WHERE kind = ? ORDER BY seq").all(kind).map((r) => JSON.parse(String(r.body)));
const openCode = async (g: { open(): Promise<void> }): Promise<string | undefined> => {
  try { await g.open(); } catch (e) { return e instanceof EligibilityError ? e.code : `other: ${String(e)}`; }
  return undefined;
};
/** A gate opened on `vol` over a store holding `items`. */
async function opened(items: Uint8Array[], o: Parameters<typeof gateOn>[2] = {}, keys: Signer[] = [k1]) {
  const r = gateOn(vol, keys, { source: new MemSource(items), ...o });
  await r.gate.open();
  return r;
}

describe("ADR-0166 D6 worker tests", () => {
  it("elig-pass: a verified, fresh index with an eligible Stage F entry admits its digest, and the decision is audited", async () => {
    const { gate } = await opened([index(payload(), [k1])]);
    const r = await gate.decide(prov(d(1)));
    expect(r).toMatchObject({ ok: true, code: "elig-pass", digest: d(1) });
    expect(auditRows("elig_decision").at(-1)).toMatchObject({ code: "elig-pass", image: d(1) });
  });

  it("elig-no-w7b: with no release-index verifier source configured every image is refused", async () => {
    const { gate } = gateOn(vol, [k1], { source: null });
    await gate.open();
    expect((await gate.decide(prov())).code).toBe("elig-no-w7b");
  });

  it("elig-no-record: an empty store, and a digest absent from the index, are refused", async () => {
    const empty = await opened([]);
    expect((await empty.gate.decide(prov())).code).toBe("elig-no-record");
    const { gate } = await opened([index(payload(), [k1])]);
    expect((await gate.decide(prov(d(77)))).code).toBe("elig-no-record");
  });

  it("elig-bad-sig: a signature by another key under the policy key-id, or over changed bytes, is refused", async () => {
    const other = signer("k1", 1);
    const a = await opened([index(payload(), [other])]);
    expect((await a.gate.decide(prov())).code).toBe("elig-bad-sig");
    const good = JSON.parse(index(payload(), [k1]).toString());
    good.payload = Buffer.from(jcs(payload({ seq: 2 }))).toString("base64");
    const b = await opened([Buffer.from(JSON.stringify(good))]);
    expect((await b.gate.decide(prov())).code).toBe("elig-bad-sig");
  });

  it("elig-wrong-type: the same payload signed under another payload type is refused; so is another `type` field", async () => {
    const other = "application/vnd.force-field.something-else+json";
    const a = await opened([index(payload(), [k1], { type: other })]);
    expect((await a.gate.decide(prov())).code).toBe("elig-wrong-type");
    const b = await opened([index(payload(), [k1], { signType: other })]); // envelope says index type, signature is over the other
    expect((await b.gate.decide(prov())).code).toBe("elig-bad-sig");
    const c = await opened([index(payload({ type: "ff.other.v1" }), [k1])]);
    expect((await c.gate.decide(prov())).code).toBe("elig-wrong-type");
  });

  it("elig-dup-key: a duplicate key in the payload or in the envelope is refused", async () => {
    const text = jcs(payload()).replace('"floor":1,', '"floor":1,"floor":1,');
    const a = await opened([envelopeOf(Buffer.from(text), [k1])]);
    expect((await a.gate.decide(prov())).code).toBe("elig-dup-key");
    const env = index(payload(), [k1]).toString().replace('{"payloadType":', '{"payloadType":"x","payloadType":');
    const b = await opened([Buffer.from(env)]);
    expect((await b.gate.decide(prov())).code).toBe("elig-dup-key");
  });

  it("elig-key-unknown: a key-id not in the policy, or an absent key-id, is refused and no other key is tried", async () => {
    const a = await opened([index(payload(), [k1], { keyids: ["k9"] })]);
    expect((await a.gate.decide(prov())).code).toBe("elig-key-unknown");
    const b = await opened([index(payload(), [k1], { keyids: [undefined] })]);
    expect((await b.gate.decide(prov())).code).toBe("elig-key-unknown");
  });

  it("elig-key-revoked: a signature from a revoked key-id is refused", async () => {
    const k2 = signer("k2", 2);
    const { gate } = await opened([index(payload(), [k1])], { policy: policy([k2], {}, [k1]) }, [k2]);
    expect((await gate.decide(prov())).code).toBe("elig-key-revoked");
  });

  it("elig-stage: an entry whose stage is not F is refused", async () => {
    const { gate, images } = await opened([index(payload({ entries: [entry({ stage: "M" })] }), [k1])]);
    images.labels.set(d(1), { stage: "M", case: "A" });
    expect((await gate.decide(prov())).code).toBe("elig-stage");
  });

  it("elig-label-mismatch: a label read by digest that differs from the entry, or cannot be read, is refused", async () => {
    const { gate, images } = await opened([index(payload(), [k1])]);
    images.labels.set(d(1), { stage: "M", case: "A" });
    expect((await gate.decide(prov())).code).toBe("elig-label-mismatch");
    images.labels.set(d(1), { stage: "F", case: "B" });
    expect((await gate.decide(prov())).code).toBe("elig-label-mismatch");
    images.labels.set(d(1), "throw");
    expect((await gate.decide(prov())).code).toBe("elig-label-mismatch");
  });

  it("elig-case-unknown: an entry whose case is neither A nor B is refused", async () => {
    const { gate, images } = await opened([index(payload({ entries: [entry({ case: "C" })] }), [k1])]);
    images.labels.set(d(1), { stage: "F", case: "C" });
    expect((await gate.decide(prov())).code).toBe("elig-case-unknown");
  });

  it("elig-tag: an image given by tag, not by digest, is refused", async () => {
    const { gate } = await opened([index(payload(), [k1])]);
    for (const ref of ["registry.example/estate-image:v1", "estate-image:latest", "sha256:abc"]) {
      expect((await gate.decide(prov(ref))).code).toBe("elig-tag");
    }
    expect((await gate.decide(prov(`registry.example/estate-image@${d(1)}`))).code).toBe("elig-pass");
  });

  it("elig-floor-rollback: an entry floor version below the pinned floor, and an index floor below it, are refused", async () => {
    const p = payload({ floor: 2, entries: [entry(), entry({ digest: d(2), release_seq: 2, floor_version: 2, rollback_bound: 1 })] });
    const r = await opened([index(p, [k1])]);
    expect((await r.gate.decide(prov(d(1)))).code).toBe("elig-floor-rollback");
    expect((await r.gate.decide(prov(d(2)))).code).toBe("elig-pass");
    r.source.items = [index(payload({ seq: 2, floor: 1, entries: [entry({ floor_version: 1 })] }), [k1])];
    expect((await r.gate.decide(prov(d(1)))).code).toBe("elig-floor-rollback");
    expect(r.gate.pinned()).toMatchObject({ floor: 2, seq: 1 });
  });

  it("elig-state-not-eligible: an entry that is canary or held is refused", async () => {
    const p = payload({ entries: [entry(), entry({ digest: d(2), release_seq: 2, state: "canary" }), entry({ digest: d(3), release_seq: 3, state: "held" })] });
    const { gate } = await opened([index(p, [k1])]);
    expect((await gate.decide(prov(d(2)))).code).toBe("elig-state-not-eligible");
    expect((await gate.decide(prov(d(3)))).code).toBe("elig-state-not-eligible");
  });

  it("elig-withdrawn: an entry whose state is withdrawn is refused", async () => {
    const { gate } = await opened([index(payload({ entries: [entry(), entry({ digest: d(2), release_seq: 2, state: "withdrawn", withdrawn_ref: "w1" })] }), [k1])]);
    expect((await gate.decide(prov(d(2)))).code).toBe("elig-withdrawn");
  });

  it("elig-expired: an expired highest index is refused, and the worker never falls back to a lower seq", async () => {
    const lower = index(payload({ seq: 1 }), [k1]);
    const expired = index(payload({ seq: 2, issued_at: iso(-7 * H), expires: iso(-H) }), [k1]);
    const { gate } = await opened([lower, expired]);
    expect((await gate.decide(prov())).code).toBe("elig-expired");
  });

  it("elig-flycast: an estate with a private address allocated is refused, and an unreadable count is refused", async () => {
    const { gate, estates } = await opened([index(payload(), [k1])]);
    estates.priv.set("e1", 1);
    expect((await gate.decide(prov())).code).toBe("elig-flycast");
    estates.priv.set("e1", "throw");
    expect((await gate.decide(prov())).code).toBe("elig-flycast");
  });
});

describe("ADR-0182 D1 format", () => {
  it("elig-threshold: exactly `threshold` signatures from distinct active key-ids", async () => {
    const k2 = signer("k2", 2);
    const two = await opened([index(payload(), [k1, k2])], { policy: policy([k1, k2]) }, [k1, k2]);
    expect((await two.gate.decide(prov())).code).toBe("elig-threshold");
    const pol2 = policy([k1, k2], { threshold: 2 });
    const one = await opened([index(payload(), [k1])], { policy: pol2 }, [k1, k2]);
    expect((await one.gate.decide(prov())).code).toBe("elig-threshold");
    const same = await opened([index(payload(), [k1, k1])], { policy: pol2 }, [k1, k2]);
    expect((await same.gate.decide(prov())).code).toBe("elig-threshold");
    const ok = await opened([index(payload(), [k1, k2])], { policy: pol2 }, [k1, k2]);
    expect((await ok.gate.decide(prov())).code).toBe("elig-pass");
    expect(ok.gate.pinned().epoch).toBe(1); // the pair's key epoch is the lowest among the signers
  });

  it("elig-noncanonical: payload bytes that are not RFC 8785 canonical are refused", async () => {
    for (const text of [JSON.stringify(payload()), jcs(payload()).replace('"seq":1', '"seq":1.0'), ` ${jcs(payload())}`]) {
      const { gate } = await opened([envelopeOf(Buffer.from(text), [k1])]);
      expect((await gate.decide(prov())).code).toBe("elig-noncanonical");
    }
  });

  it("elig-unknown-field: an unknown payload, entry or envelope field is refused", async () => {
    const a = await opened([index(payload({ extra: 1 }), [k1])]);
    expect((await a.gate.decide(prov())).code).toBe("elig-unknown-field");
    const b = await opened([index(payload({ entries: [entry({ note: "x" })] }), [k1])]);
    expect((await b.gate.decide(prov())).code).toBe("elig-unknown-field");
    const c = await opened([index(payload(), [k1], { extra: { annotations: "x" } })]);
    expect((await c.gate.decide(prov())).code).toBe("elig-unknown-field");
  });

  it("elig-seq-range: a number that is not an integer in 0..2^53-1 is refused", async () => {
    for (const bad of ["9007199254740992", "-1", "1.5", "1e400"]) {
      const text = jcs(payload({ seq: 424242 })).replace("424242", bad);
      const { gate } = await opened([envelopeOf(Buffer.from(text), [k1])]);
      expect((await gate.decide(prov())).code).toBe("elig-seq-range");
    }
  });

  it("elig-dup-entry: two entries sharing a digest or a release_seq are refused", async () => {
    const a = await opened([index(payload({ entries: [entry(), entry({ release_seq: 2 })] }), [k1])]);
    expect((await a.gate.decide(prov())).code).toBe("elig-dup-entry");
    const b = await opened([index(payload({ entries: [entry(), entry({ digest: d(2) })] }), [k1])]);
    expect((await b.gate.decide(prov())).code).toBe("elig-dup-entry");
  });
});

describe("ADR-0182 D4 trust policy", () => {
  it("elig-policy-absent: an absent, unparseable or invalid policy refuses every image", async () => {
    const k2 = signer("k2", 2);
    const bad: (Buffer | null)[] = [
      null,
      Buffer.from("{not json"),
      policy([], { signing_key_id: "k1" }),
      policy([k1], { threshold: 0 }),
      policy([k1], { threshold: 2 }),
      policy([k1], { threshold: undefined }),
      policy([k1], { keys: [{ keyid: "k1", public_key: k1.x }] }),
      policy([k1, k2], { keys: [{ keyid: "k1", public_key: k1.x, epoch: 1 }, { keyid: "k2", public_key: k2.x, epoch: 1 }] }),
      policy([k1, k2], { keys: [{ keyid: "k2", public_key: k2.x, epoch: 2 }, { keyid: "k1", public_key: k1.x, epoch: 1 }] }),
      policy([k1, k2], { threshold: 2, keys: [{ keyid: "k1", public_key: k1.x, epoch: 1 }, { keyid: "k2", public_key: k1.x, epoch: 2 }] }),
      policy([k1], { reattest_c0: undefined }),
      policy([k1], { reattest_c0: 7 }),
      policy([k1], { revoked_key_ids: ["k1"] }), // a revoked key-id is never active or signing_key_id
      policy([k2], { signing_key_id: "k1" }, [k1]),
      policy([k1, k2], { signing_key_id: "k9" }),
      policy([k1], { ignored_withdrawals: ["not-a-digest"] }),
      policy([k1], { ignored_withdrawals: [d(5), d(5)] }),
      policy([k1], { adapt_caddy_digest: null }),
      policy([k1], { adapt_caddy_digest: "caddy-latest" }),
      policy([k2], { keys: [{ keyid: "k1", public_key: k1.x, epoch: 1 }, { keyid: "k2", public_key: k1.x, epoch: 2 }], revoked_key_ids: ["k1"], signing_key_id: "k2" }),
      policy([k1], { surprise: true }),
    ];
    for (const p of bad) {
      const { gate } = await opened([index(payload(), [k1])], { policy: p });
      expect((await gate.decide(prov())).code).toBe("elig-policy-absent");
    }
  });

  it("elig-ttl-unset: an unset max_ttl or re-issue interval refuses every image", async () => {
    for (const over of [{ max_ttl_s: null }, { reissue_interval_s: null }]) {
      const { gate } = await opened([index(payload(), [k1])], { policy: policy([k1], over) });
      expect((await gate.decide(prov())).code).toBe("elig-ttl-unset");
    }
  });
});

describe("ADR-0182 D2 freshness and R6 clock", () => {
  it("elig-future-issued: issued_at beyond the clock plus skew is refused", async () => {
    const { gate } = await opened([index(payload({ issued_at: iso(10 * 60_000), expires: iso(5 * H) }), [k1])]);
    expect((await gate.decide(prov())).code).toBe("elig-future-issued");
  });

  it("elig-ttl-too-long: expires - issued_at above max_ttl is refused", async () => {
    const { gate } = await opened([index(payload({ issued_at: iso(-H), expires: iso(6 * H) }), [k1])]);
    expect((await gate.decide(prov())).code).toBe("elig-ttl-too-long");
  });

  it("elig-clock-unset: with no clock check, a failing clock check, or no skew, every image is refused", async () => {
    const a = await opened([index(payload(), [k1])], { clockCheck: null });
    expect((await a.gate.decide(prov())).code).toBe("elig-clock-unset");
    expect(a.gate.pinned()).toMatchObject({ floor: 1, epoch: 1, seq: 1 }); // D2: the pin advances whatever the clock
    const b = await opened([index(payload(), [k1])], { clockCheck: () => false });
    expect((await b.gate.decide(prov())).code).toBe("elig-clock-unset");
    const c = await opened([index(payload(), [k1])], { policy: policy([k1], { skew_s: null }) });
    expect((await c.gate.decide(prov())).code).toBe("elig-clock-unset");
  });
});

describe("ADR-0182 D2 pin (A8): (key epoch, seq), floor, withdrawn set", () => {
  it("elig-seq-replay: an index whose pair is below the pin is refused and the pin does not move", async () => {
    const r = await opened([index(payload({ seq: 5 }), [k1])]);
    expect(r.gate.pinned()).toMatchObject({ epoch: 1, seq: 5 });
    r.source.items = [index(payload({ seq: 4 }), [k1])];
    expect((await r.gate.decide(prov())).code).toBe("elig-seq-replay");
    expect(r.gate.pinned()).toMatchObject({ epoch: 1, seq: 5 });
  });

  it("elig-seq-fork: the pinned pair with a different payload hash is refused and reported", async () => {
    const r = await opened([index(payload({ seq: 5 }), [k1])]);
    r.source.items = [index(payload({ seq: 5, d9_determination_ref: "d9-det-2" }), [k1])];
    expect((await r.gate.decide(prov())).code).toBe("elig-seq-fork");
    expect(r.alerts.map((a) => a.code)).toContain("elig-seq-fork");
    expect(r.alerts.find((a) => a.code === "elig-seq-fork")?.payload_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("elig-seq-poisoned-key: after rotation a new key's first index supersedes a poisoned seq; the old key is refused", async () => {
    const a = await opened([index(payload({ seq: 1000 }), [k1])]);
    expect(a.gate.pinned()).toMatchObject({ epoch: 1, seq: 1000 });
    const k2 = signer("k2", 2);
    const rotated = { policy: policy([k2], {}, [k1]) };
    const b = await opened([index(payload({ seq: 2 }), [k2])], rotated, [k2]);
    expect((await b.gate.decide(prov())).code).toBe("elig-pass");
    expect(b.gate.pinned()).toMatchObject({ epoch: 2, seq: 2 });
    b.source.items = [index(payload({ seq: 2000 }), [k1])];
    expect((await b.gate.decide(prov())).code).toBe("elig-key-revoked");
    expect(b.gate.pinned()).toMatchObject({ epoch: 2, seq: 2 });
  });

  it("elig-first-pin-from-store: the first pin is the store's highest verified index (floor, pair, withdrawn set)", async () => {
    const low = index(payload({ seq: 2, floor: 1 }), [k1]);
    const high = index(payload({ seq: 3, floor: 2, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 2 })] }), [k1]);
    const forged = envelopeOf(Buffer.from(jcs(payload({ seq: 99, floor: 5 }))), [signer("k1", 1)]);
    const { gate } = await opened([low, high, forged]);
    expect(gate.pinned()).toMatchObject({ floor: 2, epoch: 1, seq: 3 });
    expect(gate.pinned().withdrawn).toEqual([d(9)]);
    expect(auditRows("elig_pin").at(-1)).toMatchObject({ floor: 2, epoch: 1, seq: 3 });
  });

  it("elig-pin-deploy-lowered: a deployment-supplied floor, pair or withdrawn set not equal to the store's refuses start", async () => {
    const items = [index(payload({ seq: 3, floor: 2, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 2 })] }), [k1])];
    for (const deploy of [{ floor: 1 }, { epoch: 1, seq: 2 }, { withdrawn: [] as string[] }]) {
      const t2 = tempDir(), v2 = new Volume(t2.dir);
      const { gate } = gateOn(v2, [k1], { source: new MemSource(items), deploy });
      expect(await openCode(gate)).toBe("elig-pin-deploy-lowered");
      v2.close(); t2.cleanup();
    }
    const ok = gateOn(vol, [k1], { source: new MemSource(items), deploy: { floor: 2, epoch: 1, seq: 3, withdrawn: [d(9)] } });
    expect(await openCode(ok.gate)).toBeUndefined();
  });

  it("elig-pin-empty-store: with an empty store a supplied value refuses start; none starts unpinned and refuses", async () => {
    for (const deploy of [{ floor: 1 }, { epoch: 1, seq: 1 }, { withdrawn: [d(9)] }]) {
      const { gate } = gateOn(vol, [k1], { source: new MemSource([]), deploy });
      expect(await openCode(gate)).toBe("elig-pin-empty-store");
    }
    const r = await opened([]);
    expect(r.gate.pinned()).toMatchObject({ floor: null, epoch: null, seq: null, withdrawn: [] });
    expect((await r.gate.decide(prov())).code).toBe("elig-no-record");
    r.source.items = [index(payload({ floor: 1 }), [k1])];
    expect((await r.gate.decide(prov())).code).toBe("elig-pass");
    expect(r.gate.pinned()).toMatchObject({ floor: 1, epoch: 1, seq: 1 });
  });

  it("elig-pin-store-unreadable: an unreadable store refuses start and restore and is never treated as empty", async () => {
    await opened([index(payload({ seq: 5, floor: 2, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 2 })] }), [k1])]);
    const before = readFileSync(vol.pinPath, "utf8");
    const start = gateOn(vol, [k1], { source: new MemSource([], true) });
    expect(await openCode(start.gate)).toBe("elig-pin-store-unreadable");
    expect(readFileSync(vol.pinPath, "utf8")).toBe(before); // floor, pair and withdrawn set untouched
    vol.losePin();
    const restore = gateOn(vol, [k1], { source: new MemSource([], true) });
    expect(await openCode(restore.gate)).toBe("elig-pin-store-unreadable");
    expect(() => readFileSync(vol.pinPath)).toThrow();
    const r = await opened([index(payload({ seq: 5, floor: 2, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 2 })] }), [k1])]);
    r.source.broken = true;
    expect((await r.gate.decide(prov())).code).toBe("elig-pin-store-unreadable");
  });

  it("elig-pin-audit-unreadable: an unreadable audit log refuses start and restore", async () => {
    await opened([index(payload({ seq: 5 }), [k1])]);
    vol.db.exec("DROP TRIGGER audit_log_no_update");
    vol.db.prepare("UPDATE audit_log SET body = '{}' WHERE kind = 'elig_pin'").run();
    const start = gateOn(vol, [k1], { source: new MemSource([index(payload({ seq: 5 }), [k1])]) });
    expect(await openCode(start.gate)).toBe("elig-pin-audit-unreadable");
    vol.losePin();
    const restore = gateOn(vol, [k1], { source: new MemSource([index(payload({ seq: 5 }), [k1])]) });
    expect(await openCode(restore.gate)).toBe("elig-pin-audit-unreadable");
    expect(() => readFileSync(vol.pinPath)).toThrow();
  });

  it("elig-pin-audit-unreadable: a corrupted elig_withdrawn_seen row refuses start", async () => {
    await opened([index(payload({ withdrawn_digests: [d(9)] }), [k1])]);
    vol.db.exec("DROP TRIGGER audit_log_no_update");
    vol.db.prepare("UPDATE audit_log SET body = '{\"digests\":[]}' WHERE kind = 'elig_withdrawn_seen'").run();
    const start = gateOn(vol, [k1], { source: new MemSource([index(payload({ withdrawn_digests: [d(9)] }), [k1])]) });
    expect(await openCode(start.gate)).toBe("elig-pin-audit-unreadable");
  });

  it("elig-pin-audit-unreadable: a malformed elig_withdrawn_seen body under an intact hash chain refuses start", async () => {
    await opened([index(payload({ withdrawn_digests: [d(9)] }), [k1])]);
    vol.db.exec("DROP TRIGGER audit_log_no_update");
    vol.db.prepare("UPDATE audit_log SET body = '{\"digests\":[\"not-a-digest\"]}' WHERE kind = 'elig_withdrawn_seen'").run();
    let prev = GENESIS; // re-chain every row so only the body is wrong
    for (const r of vol.db.prepare("SELECT seq, at, kind, body FROM audit_log ORDER BY seq").all()) {
      const h = rowHash(prev, Number(r.seq), String(r.at), String(r.kind), String(r.body));
      vol.db.prepare("UPDATE audit_log SET prev_hash = ?, hash = ? WHERE seq = ?").run(prev, h, Number(r.seq));
      prev = h;
    }
    const start = gateOn(vol, [k1], { source: new MemSource([index(payload({ withdrawn_digests: [d(9)] }), [k1])]) });
    expect(await openCode(start.gate)).toBe("elig-pin-audit-unreadable");
  });

  it("elig-pin-audit-unreadable: a broken hash chain refuses start even when every row body still parses", async () => {
    await opened([index(payload({ seq: 5 }), [k1])]);
    vol.db.exec("DROP TRIGGER audit_log_no_update");
    vol.db.prepare("UPDATE audit_log SET at = '2000-01-01T00:00:00.000Z' WHERE kind = 'elig_pin'").run();
    const start = gateOn(vol, [k1], { source: new MemSource([index(payload({ seq: 5 }), [k1])]) });
    expect(await openCode(start.gate)).toBe("elig-pin-audit-unreadable");
  });

  describe("elig-floor-lost: a lost pin is restored from the store only at or above the audit maximum, with an alert", () => {
    const pinnedIdx = () => index(payload({ seq: 5, floor: 3, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 3 })] }), [k1]);
    it("elig-floor-lost (floor): restored with an alert; a store floor below the audit refuses every image", async () => {
      await opened([pinnedIdx()]);
      vol.losePin();
      const r = await opened([pinnedIdx()]);
      expect(r.alerts.map((a) => a.code)).toContain("elig-pin-restored");
      expect(r.gate.pinned()).toMatchObject({ floor: 3 });
      vol.losePin();
      const low = await opened([index(payload({ seq: 6, floor: 2, entries: [entry({ floor_version: 2 })] }), [k1])]);
      expect((await low.gate.decide(prov())).code).toBe("elig-pin-restore-below-audit");
      expect(low.gate.pinned().floor).toBe(3);
      expect(() => readFileSync(vol.pinPath)).toThrow();
    });
    it("elig-floor-lost (pair): a store pair below the audit maximum is not restored", async () => {
      await opened([pinnedIdx()]);
      vol.losePin();
      const low = await opened([index(payload({ seq: 4, floor: 3, entries: [entry({ floor_version: 3 })] }), [k1])]);
      expect((await low.gate.decide(prov())).code).toBe("elig-pin-restore-below-audit");
      expect(low.gate.pinned()).toMatchObject({ epoch: 1, seq: 5 });
    });
    it("elig-floor-lost (withdrawn set): the set is restored as the union of the index and the audit log", async () => {
      await opened([pinnedIdx()]);
      vol.losePin();
      const r = await opened([index(payload({ seq: 6, floor: 3, withdrawn_digests: [d(8)], entries: [entry({ floor_version: 3 })] }), [k1])]);
      expect(r.gate.pinned().withdrawn).toEqual([d(8), d(9)]);
      expect(r.alerts.map((a) => a.code)).toContain("elig-pin-restored");
    });
  });

  it("elig-pin-restore-below-audit: a lost pin is not restored below the audit maximum, also with an expired or absent index", async () => {
    const top = payload({ seq: 5, floor: 3, entries: [entry({ floor_version: 3 })] });
    await opened([index(top, [k1])]);
    vol.losePin();
    const variants: Uint8Array[][] = [
      [index(payload({ seq: 4, floor: 3, entries: [entry({ floor_version: 3 })] }), [k1])],
      [index({ ...top, seq: 4, issued_at: iso(-7 * H), expires: iso(-H) }, [k1])], // expired and below
      [],
    ];
    for (const items of variants) {
      const r = await opened(items);
      const code = (await r.gate.decide(prov())).code;
      expect(["elig-pin-restore-below-audit", "elig-no-record"]).toContain(code);
      expect(r.gate.pinned()).toMatchObject({ floor: 3, epoch: 1, seq: 5 });
      expect(() => readFileSync(vol.pinPath)).toThrow();
      r.source.items = [index(payload({ seq: 4, floor: 3, entries: [entry({ floor_version: 3 })] }), [k1])];
      expect((await r.gate.decide(prov())).code).toBe("elig-pin-restore-below-audit");
    }
    const lift = await opened([index({ ...top, seq: 6 }, [k1])]);
    expect((await lift.gate.decide(prov())).code).toBe("elig-pass");
  });

  it("elig-pin-restore-below-audit: an expired index at or above the audit maximum restores the pin; it stays refused for eligibility", async () => {
    const top = payload({ seq: 5, floor: 3, withdrawn_digests: [d(9)], entries: [entry({ floor_version: 3 })] });
    await opened([index(top, [k1])]);
    vol.losePin();
    const r = await opened([index({ ...top, seq: 6, issued_at: iso(-7 * H), expires: iso(-H) }, [k1])]);
    expect((await r.gate.decide(prov())).code).toBe("elig-expired");
    expect(r.alerts.map((a) => a.code)).toContain("elig-pin-restored");
    expect(JSON.parse(readFileSync(vol.pinPath, "utf8"))).toMatchObject({ floor: 3, epoch: 1, seq: 6, withdrawn: [d(9)] });
  });

  // ADR-0182 D2 :73, :75, :90; ADR-0184 Amendment 1 (v): a verified index pins and records its withdrawals even when it
  // fails freshness or the clock check; the refused index must not let an older one re-admit a withdrawn digest.
  for (const [name, over, rigo] of [
    ["future-issued", { issued_at: iso(10 * 60_000), expires: iso(5 * H) }, {}],
    ["expired", { issued_at: iso(-7 * H), expires: iso(-H) }, {}],
    ["TTL too long", { issued_at: iso(-H), expires: iso(6 * H) }, {}],
    ["clock check unset", {}, { clockCheck: null }],
  ] as const) {
    it(`elig-withdrawn-pinned: a withdrawal in a verified ${name} index is recorded and pinned; the older index cannot re-admit it`, async () => {
      const seq1 = index(payload({ entries: [entry(), entry({ digest: d(2), release_seq: 2 })] }), [k1]);
      await opened([seq1]);
      const seq2 = index(payload({ seq: 2, ...over, entries: [entry({ state: "withdrawn", withdrawn_ref: "w1" }), entry({ digest: d(2), release_seq: 2 })] }), [k1]);
      const r = await opened([seq2], rigo);
      expect((await r.gate.decide(prov(d(1)))).ok).toBe(false);
      expect(r.gate.pinned()).toMatchObject({ epoch: 1, seq: 2, withdrawn: [d(1)] });
      expect(auditRows("elig_withdrawn_seen").flatMap((x) => x.digests)).toContain(d(1));
      const back = await opened([seq1]);
      expect((await back.gate.decide(prov(d(1)))).code).toBe("elig-seq-replay");
      back.source.items = [index(payload({ seq: 3, entries: [entry(), entry({ digest: d(2), release_seq: 2 })] }), [k1])];
      expect((await back.gate.decide(prov(d(1)))).code).toBe("elig-withdrawn-pinned");
    });
  }

  it("elig-seq-fork: two verified indexes in the store with one pair and different payloads are refused, in either order", async () => {
    const a = index(payload({ seq: 3 }), [k1]);
    const b = index(payload({ seq: 3, d9_determination_ref: "d9-det-2" }), [k1]);
    const top = index(payload({ seq: 4 }), [k1]);
    for (const items of [[a, b], [b, a], [top, a, b], [a, top, b]]) {
      const t2 = tempDir(), v2 = new Volume(t2.dir);
      const r = gateOn(v2, [k1], { source: new MemSource(items) });
      await r.gate.open();
      expect((await r.gate.decide(prov())).code).toBe("elig-seq-fork");
      expect(r.alerts.map((x) => x.code)).toContain("elig-seq-fork");
      expect(r.gate.pinned()).toMatchObject({ seq: null });
      v2.close(); t2.cleanup();
    }
  });

  it("elig-withdrawn-pinned: a digest seen withdrawn is refused for ever, even after the set is lost and a stolen-key index omits it", async () => {
    const w = d(2);
    const first = payload({ entries: [entry(), entry({ digest: w, release_seq: 2, state: "withdrawn", withdrawn_ref: "w1" })] });
    await opened([index(first, [k1])]);
    expect(auditRows("elig_withdrawn_seen").flatMap((r) => r.digests)).toContain(w);
    vol.losePin();
    const stolen = payload({ seq: 2, entries: [entry(), entry({ digest: w, release_seq: 2, rollback_bound: 1 })] });
    const r = await opened([index(stolen, [k1])]);
    expect((await r.gate.decide(prov(w))).code).toBe("elig-withdrawn-pinned");
    expect(r.gate.pinned().withdrawn).toContain(w);
  });

  it("elig-withdrawn-pinned: every withdrawn_digests item is added durably before the pin advances (crash re-adds)", async () => {
    const r0 = await opened([index(payload(), [k1])]);
    expect(r0.gate.pinned()).toMatchObject({ seq: 1 });
    const writes: string[] = [];
    const real = writeFileSync;
    let n = 0;
    const exempt = index(payload({ seq: 2, entries: [entry()], withdrawn_digests: [d(5)] }), [k1]);
    const r = gateOn(vol, [k1], { source: new MemSource([exempt]) });
    // crash on the second durable write: after the withdrawn set, before the pin
    (r.gate as unknown as { pinStore: { write(x: unknown): void } }).pinStore.write = (rec: unknown) => {
      writes.push(JSON.stringify(rec));
      if (++n === 2) throw new Error("crash");
      real(vol.pinPath, JSON.stringify(rec));
    };
    await r.gate.open().catch(() => undefined);
    expect(JSON.parse(writes[0]!)).toMatchObject({ seq: 1, withdrawn: [d(5)] });
    const again = await opened([exempt]);
    expect(again.gate.pinned()).toMatchObject({ seq: 2, withdrawn: [d(5)] });
    expect((await again.gate.decide(prov(d(5)))).code).toBe("elig-withdrawn-pinned");
  });
});

describe("ADR-0184 Amendment 1 (v): withdrawn_digests", () => {
  it("elig-withdrawn-digests-malformed: missing, unsorted, duplicate, malformed or entry-overlapping lists are refused", async () => {
    const bads = [
      payload({ withdrawn_digests: undefined }),
      payload({ withdrawn_digests: [d(9), d(8)] }),
      payload({ withdrawn_digests: [d(8), d(8)] }),
      payload({ withdrawn_digests: [`sha256:${d(0xabc).slice(7).toUpperCase()}`] }),
      payload({ withdrawn_digests: ["8".repeat(64)] }),
      payload({ withdrawn_digests: [d(1)] }),
    ];
    for (const p of bads) {
      if (p.withdrawn_digests === undefined) delete p.withdrawn_digests;
      const t2 = tempDir(), v2 = new Volume(t2.dir);
      const { gate } = gateOn(v2, [k1], { source: new MemSource([index(p, [k1])]) });
      await gate.open();
      expect((await gate.decide(prov())).code).toBe("elig-withdrawn-digests-malformed");
      expect(gate.pinned()).toMatchObject({ seq: null, withdrawn: [] });
      v2.close(); t2.cleanup();
    }
  });
});

describe("ADR-0184 K4 floor ceiling in the worker image", () => {
  it("elig-floor-ceiling-unset: an image with no floor_ceiling refuses every index and pins nothing", async () => {
    const { gate } = await opened([index(payload(), [k1])], { ceiling: null });
    expect((await gate.decide(prov())).code).toBe("elig-floor-ceiling-unset");
    expect(gate.pinned()).toMatchObject({ floor: null, seq: null });
  });

  it("elig-floor-above-image: an index floor above the image's ceiling is refused and reported; no pin moves", async () => {
    const r = await opened([index(payload(), [k1])]);
    r.source.items = [index(payload({ seq: 2, floor: 11, entries: [entry({ floor_version: 11 })] }), [k1])];
    expect((await r.gate.decide(prov())).code).toBe("elig-floor-above-image");
    expect(r.alerts.map((a) => a.code)).toContain("elig-floor-above-image");
    expect(r.gate.pinned()).toMatchObject({ floor: 1, seq: 1 });
  });

  it("elig-floor-no-target: a floor above the pin with no canary or eligible entry at it is refused; no pin moves", async () => {
    const unpinned = await opened([index(payload({ floor: 3, entries: [entry({ floor_version: 2 })] }), [k1])]);
    expect((await unpinned.gate.decide(prov())).code).toBe("elig-floor-no-target");
    expect(unpinned.gate.pinned()).toMatchObject({ floor: null, seq: null });
    unpinned.source.items = [index(payload({ seq: 2, floor: 1, entries: [] }), [k1])]; // exempt issue shape
    expect((await unpinned.gate.decide(prov())).code).toBe("elig-floor-no-target");
    const pinned = await opened([index(payload(), [k1])]);
    pinned.source.items = [index(payload({ seq: 2, floor: 10, entries: [entry({ floor_version: 1 }), entry({ digest: d(2), release_seq: 2, floor_version: 10, state: "held", rollback_bound: 1 })] }), [k1])];
    expect((await pinned.gate.decide(prov())).code).toBe("elig-floor-no-target");
    expect(pinned.alerts.map((a) => a.code)).toContain("elig-floor-no-target");
    expect(pinned.gate.pinned()).toMatchObject({ floor: 1, seq: 1 });
  });

  it("elig-floor-unsigned-ignored: an unsigned or badly signed index with a floor above the ceiling stops nothing", async () => {
    const good = index(payload(), [k1]);
    const high = Buffer.from(jcs(payload({ seq: 9, floor: 99 })));
    const unsigned = Buffer.from(JSON.stringify({ payloadType: "application/vnd.force-field.estate-release-index.v1+json", payload: high.toString("base64"), signatures: [] }));
    const forged = envelopeOf(high, [signer("k1", 1)]);
    const r = await opened([good, unsigned, forged]);
    expect((await r.gate.decide(prov())).code).toBe("elig-pass");
    expect(r.alerts.map((a) => a.code)).not.toContain("elig-floor-above-image");
    expect(r.gate.pinned()).toMatchObject({ floor: 1, seq: 1 });
  });
});

describe("ADR-0182 D6 rollback bound and rule", () => {
  // rs1 reads/writes f1; rs2 and rs3 read f1,f2 and write f2: bound(rs3) = bound(rs2) = 2.
  const three = (over: Record<string, unknown> = {}, extra: Record<string, unknown>[] = []) => payload({
    entries: [
      entry({ digest: d(1), release_seq: 1, reads: ["f1"], writes: ["f1"], rollback_bound: 1 }),
      entry({ digest: d(2), release_seq: 2, reads: ["f1", "f2"], writes: ["f2"], rollback_bound: 2 }),
      entry({ digest: d(3), release_seq: 3, reads: ["f1", "f2"], writes: ["f2"], rollback_bound: 2 }),
      ...extra,
    ],
    ...over,
  });

  it("elig-bound-mismatch: a rollback_bound that differs from the one recomputed from the entries is refused", async () => {
    const p = three();
    (p.entries as Record<string, unknown>[])[2]!.rollback_bound = 1;
    const { gate } = await opened([index(p, [k1])]);
    expect((await gate.decide(prov(d(3)))).code).toBe("elig-bound-mismatch");
  });

  it("elig-rollback-bound: a target below the live image's bound is refused; at the bound it passes", async () => {
    const { gate, estates } = await opened([index(three(), [k1])]);
    estates.live.set("e1", d(3));
    expect((await gate.decide(upg(d(1)))).code).toBe("elig-rollback-bound");
    expect((await gate.decide(upg(d(2)))).code).toBe("elig-pass");
  });

  it("elig-rollback-live-unknown: with the live image unknown or unreadable, a target that is not the top is refused", async () => {
    const { gate, estates } = await opened([index(three(), [k1])]);
    estates.live.set("e1", "throw");
    expect((await gate.decide(upg(d(2)))).code).toBe("elig-rollback-live-unknown");
    estates.live.set("e1", d(55));
    expect((await gate.decide(upg(d(2)))).code).toBe("elig-rollback-live-unknown");
  });

  it("elig-fix-forward: with the live image unknown, the highest eligible entry with nothing indexed above it passes", async () => {
    const a = await opened([index(three(), [k1])]);
    a.estates.live.set("e1", "throw");
    expect((await a.gate.decide(upg(d(3)))).code).toBe("elig-pass");
    const b = await opened([index(three({ seq: 2 }, [entry({ digest: d(4), release_seq: 4, state: "held", reads: ["f1", "f2"], writes: ["f2"], rollback_bound: 2 })]), [k1])]);
    b.estates.live.set("e1", "throw");
    expect((await b.gate.decide(upg(d(3)))).code).toBe("elig-rollback-live-unknown");
  });

  it("elig-no-safe-target: when no eligible target passes, the worker refuses and the estate stays on its image", async () => {
    const p = three();
    (p.entries as Record<string, unknown>[])[1]!.state = "held";
    const { gate, estates } = await opened([index(p, [k1])]);
    estates.live.set("e1", d(3));
    expect(await gate.selectTarget("e1")).toMatchObject({ ok: false, code: "elig-no-safe-target" });
    const q = await opened([index(three({ seq: 2 }, [entry({ digest: d(4), release_seq: 4, state: "held", reads: ["f1", "f2"], writes: ["f2"], rollback_bound: 2 })]), [k1])]);
    q.estates.live.set("e1", "throw");
    expect(await q.gate.selectTarget("e1")).toMatchObject({ ok: false, code: "elig-no-safe-target" });
    const ok = await opened([index(three({ seq: 3 }), [k1])]);
    ok.estates.live.set("e1", d(2));
    expect(await ok.gate.selectTarget("e1")).toMatchObject({ ok: true, digest: d(3) });
  });
});

describe("ADR-0184 K3b (g) deploy path", () => {
  it("worker-deploy-stale-policy: a worker policy that does not revoke every key-id the head policy revokes is refused", () => {
    const k0 = signer("k0", 1), k2 = signer("k2", 2), k3 = signer("k3", 3);
    const head = policy([k2], {}, [k0]);
    expect(checkWorkerDeployPolicy(policy([k0, k2]), head)).toMatchObject({ ok: false, code: "worker-deploy-stale-policy" });
    expect(checkWorkerDeployPolicy(policy([k2], {}, [k0]), head)).toMatchObject({ ok: true });
    expect(checkWorkerDeployPolicy(policy([k3], {}, [k0, k2]), head)).toMatchObject({ ok: true });
    expect(checkWorkerDeployPolicy(Buffer.from("{"), head)).toMatchObject({ ok: false, code: "elig-policy-absent" });
    expect(checkWorkerDeployPolicy(policy([k2], {}, [k0]), Buffer.from("{"))).toMatchObject({ ok: false, code: "elig-policy-absent" });
  });
});

describe("gate lifecycle", () => {
  it("a decision before open() is refused", async () => {
    const { gate } = gateOn(vol, [k1], { source: new MemSource([index(payload(), [k1])]) });
    expect((await gate.decide(prov())).code).toBe("elig-not-open");
  });
  it("a refusal writes its elig_decision audit row", async () => {
    const { gate } = await opened([index(payload(), [k1])]);
    expect((await gate.decide(prov("estate-image:latest"))).code).toBe("elig-tag");
    expect((await gate.decide(prov(d(77)))).code).toBe("elig-no-record");
    expect(auditRows("elig_decision").map((r) => r.code)).toEqual(["elig-tag", "elig-no-record"]);
  });

  it("an exception inside a decision (alert sink down) is a refusal, and it is audited", async () => {
    await opened([index(payload(), [k1])]);
    const r = gateOn(vol, [k1], { source: new MemSource([index(payload({ seq: 2, floor: 11 }), [k1])]), alertThrows: true });
    await r.gate.open().catch(() => undefined);
    const dec = await r.gate.decide(prov());
    expect(dec).toMatchObject({ ok: false, code: "elig-internal-error" });
    expect(auditRows("elig_decision").at(-1)).toMatchObject({ code: "elig-internal-error" });
    expect(await r.gate.selectTarget("e1")).toMatchObject({ ok: false, code: "elig-internal-error" });
  });

  it("a pass whose audit row cannot be written is refused", async () => {
    const { gate } = await opened([index(payload(), [k1])]);
    vol.db.exec("CREATE TRIGGER no_decision BEFORE INSERT ON audit_log WHEN NEW.kind = 'elig_decision' BEGIN SELECT RAISE(ABORT, 'audit down'); END;");
    expect(await gate.decide(prov())).toMatchObject({ ok: false, code: "elig-internal-error" });
  });

  it("issued_at and expires must be UTC times written with Z; anything else refuses the index", async () => {
    for (const t of ["2026-12-20T11:00:00+00:00", "2026-12-20T11:00:00", "2026-02-30T11:00:00Z", "2026-12-20 11:00:00Z"]) {
      const t2 = tempDir(), v2 = new Volume(t2.dir);
      const { gate } = gateOn(v2, [k1], { source: new MemSource([index(payload({ issued_at: t }), [k1])]) });
      await gate.open();
      expect((await gate.decide(prov())).code).toBe("elig-malformed");
      v2.close(); t2.cleanup();
    }
  });

  it("an unreadable pin record refuses start and is not treated as lost", async () => {
    await opened([index(payload(), [k1])]);
    writeFileSync(vol.pinPath, '{"floor":1,"floor":2}');
    const { gate } = gateOn(vol, [k1], { source: new MemSource([index(payload(), [k1])]) });
    expect(await openCode(gate)).toBe("elig-pin-record-unreadable");
    expect(readFileSync(vol.pinPath, "utf8")).toBe('{"floor":1,"floor":2}');
  });
  it("the clock used is the injected one (NOW is fixed)", () => { expect(NOW.toISOString()).toBe("2026-12-20T12:00:00.000Z"); });
});
