// C-W2-40: audited operator reset of the first-claimant priority (src/lib/claim-reset.ts; scripts/claim-reset.ts is a thin shell).
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshStore, type MemStore } from "./helpers";
import { createUser, type User } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession, sessionCookie, checkSession } from "../src/lib/session";
import { completeClaim, checkProof, proofKeyHash, getClaim, claimKey, identityKey, releasedKey, type RevocationFeed, type RevocationEvent } from "../src/lib/claim";
import { resetClaimPriority, type ResetInput, type ResetResult } from "../src/lib/claim-reset";
import { subjectHash, claimSubjectKey, claimIndexKey } from "../src/lib/claimstate";
import { withUserLock } from "../src/lib/locks";
import { PINNED_ISSUER } from "../src/lib/oidc";

const SUB_A = "auth0|0123456789abcdef01234567";
const SUB_B = "auth0|76543210fedcba9876543210";
const HA = subjectHash(PINNED_ISSUER, SUB_A);
const HB = subjectHash(PINNED_ISSUER, SUB_B);
const COMMIT = "a".repeat(40);
let n = 0;

async function account(): Promise<{ user: User; key: string }> {
  const user = await createUser(`reset${++n}@example.test`, "correct horse battery");
  const { plaintext } = await issueKey(user, "k");
  return { user, key: plaintext };
}
const cookieOf = async (u: User) => sessionCookie(await issueSession(u.id, {})).split(";")[0];
const reqWith = (cookie: string) => new Request("http://portal.test/auth/callback", { headers: { cookie } });
async function claim(u: User, key: string, sub: string, feed?: RevocationFeed) {
  const c = await cookieOf(u);
  const p = await checkProof(reqWith(c), proofKeyHash(key));
  if (!p.ok) throw new Error("setup: " + p.code);
  return completeClaim(reqWith(c), { user_id: p.userId, key_hash: p.keyHash, session_hash: p.sessionHash }, PINNED_ISSUER, sub, feed);
}
const failOn = (type: string): RevocationFeed => ({ emit: async (e) => { if (e.type === type) throw new Error("down"); } });
const collect = (): { feed: RevocationFeed; events: RevocationEvent[] } => {
  const events: RevocationEvent[] = [];
  return { feed: { emit: async (e) => void events.push(e) }, events };
};
const keysOf = async (s: MemStore) => (await s.list()).blobs.map((b) => b.key).sort();
const snapshot = async (s: MemStore) => JSON.stringify(await Promise.all((await keysOf(s)).map(async (k) => [k, await s.get(k)])));

/** Seed the corruption cases directly: a record, a pending marker with its seat row, and a session. */
async function seed(userId: string, o: { record?: string; marker?: "pending" | "done"; markerHash?: string; tombstone?: string } = {}) {
  const s = (await import("../src/lib/store")).portalStore;
  const store = await s();
  if (o.record) await store.setJSON(claimSubjectKey(userId), { issuer: PINNED_ISSUER, subject_hash: o.record, at: "t" });
  if (o.marker) {
    const h = o.markerHash ?? o.record ?? HA;
    await store.setJSON(claimKey(userId), { issuer: PINNED_ISSUER, subject_hash: h, status: o.marker, proof_key: "x", at: "t", ...(o.marker === "pending" ? { expires_at: new Date(Date.now() + 3600_000).toISOString() } : {}) });
    await store.setJSON("identity/" + h, { user_id: userId });
  }
  if (o.tombstone) await store.setJSON(releasedKey(userId, o.tombstone), { at: "t" });
}
const base = (id: string, over: Partial<ResetInput> = {}): ResetInput => ({ accountId: id, operatorName: "ops", reason: "record corrupted", expectSubjectHash: HA, confirm: true, commit: COMMIT, ...over });
const code = (r: ResetResult) => (r.status === "refused" ? r.code : r.status);

describe("claim reset (C-W2-40)", () => {
  let store: MemStore;
  let logged: any[][];
  let origErr: typeof console.error;
  beforeEach(() => {
    store = freshStore();
    process.env.CLAIM_PENDING_TTL_S = "259200";
    logged = [];
    origErr = console.error;
    console.error = (...a: any[]) => void logged.push(a);
  });
  afterEach(() => {
    console.error = origErr;
    delete process.env.CLAIM_PENDING_TTL_S;
  });

  describe("refusals: exit 1, nothing written", () => {
    const cases: [string, Partial<ResetInput>, string][] = [
      ["empty reason", { reason: "" }, "missing_argument"],
      ["whitespace-only reason", { reason: "  \t " }, "bad_text"],
      ["empty operator name", { operatorName: "" }, "missing_argument"],
      ["whitespace-only operator name", { operatorName: "   " }, "bad_text"],
      ["missing account id", { accountId: "" }, "missing_argument"],
      ["missing expect hash", { expectSubjectHash: "" }, "missing_argument"],
      ["malformed expect hash", { expectSubjectHash: "ABC" }, "bad_expect_hash"],
      ["malformed account id (path injection)", { accountId: "a/b" }, "bad_account_id"],
      ["git commit not determined", { commit: null }, "commit_unknown"],
      ["git commit malformed", { commit: "HEAD" }, "commit_unknown"],
    ];
    for (const [name, over, want] of cases) {
      it(name, async () => {
        const { user } = await account();
        await seed(user.id, { record: HA, marker: "pending" });
        const before = await snapshot(store);
        const { feed, events } = collect();
        const r = await resetClaimPriority(base(user.id, over), feed);
        expect(r.exit).toBe(1);
        expect(code(r)).toBe(want);
        expect(events).toEqual([]);
        expect(await snapshot(store)).toBe(before);
      });
    }

    it("expect-hash differs from the record", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: HB }), feed);
      expect([r.exit, code(r)]).toEqual([1, "subject_mismatch"]);
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("with no record and no marker: any expect-hash (a hash or none) is a no-op; a record never matches none", async () => {
      const { user } = await account();
      const { feed } = collect();
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: HA }), feed))).toBe("noop");
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }), feed))).toBe("noop");
      await seed(user.id, { record: HA });
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }), feed))).toBe("subject_mismatch");
    });

    it("a DONE marker is terminal: refused, nothing written, even with a matching record", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "done" });
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id), feed);
      expect([r.exit, code(r)]).toEqual([1, "marker_done"]);
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("a DONE marker made by a real claim is refused", async () => {
      const { user, key } = await account();
      expect((await claim(user, key, SUB_A)).ok).toBe(true);
      const r = await resetClaimPriority(base(user.id));
      expect(code(r)).toBe("marker_done");
      expect((await getClaim(user.id))!.status).toBe("done");
    });

    it("the lock is busy", { timeout: 20000 }, async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const { feed, events } = collect();
      const r = await withUserLock(user.id, () => resetClaimPriority(base(user.id), feed));
      expect([r.exit, code(r)]).toEqual([1, "lock_busy"]);
      expect(events).toEqual([]);
      expect(await store.get(claimSubjectKey(user.id))).not.toBeNull();
    });
  });

  describe("dry run", () => {
    it("writes nothing (store keys and values unchanged, no event, no log), and prints hashes only", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending", tombstone: HB });
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { confirm: false, commit: null }), feed);
      expect(r.exit).toBe(0);
      expect(r.status).toBe("dry_run");
      expect(r.state).toEqual({
        record: { exists: true, subject_hash: HA },
        marker: { exists: true, status: "pending", subject_hash: HA },
      });
      expect(r.planned).toEqual(["emit claim_priority_reset", "delete claim_subject", "raise session floor", "free seat row held by this account", "delete marker"]);
      expect(events).toEqual([]);
      expect(logged).toEqual([]);
      expect(await snapshot(store)).toBe(before);
      expect(JSON.stringify(r)).not.toContain(SUB_A);
    });

    it("shows a refusal as exit 1 (and still writes nothing)", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const before = await snapshot(store);
      const r = await resetClaimPriority(base(user.id, { confirm: false, expectSubjectHash: HB }));
      expect([r.exit, code(r)]).toEqual([1, "subject_mismatch"]);
      expect(r.state!.record.subject_hash).toBe(HA);
      expect(await snapshot(store)).toBe(before);
    });
  });

  describe("confirm", () => {
    it("record only: event first (with the full before-state, commit, at), then the record is deleted; AUDIT line written", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const seen: string[][] = [];
      const feed: RevocationFeed = { emit: async (e) => void seen.push([e.type, String(await store.get(claimSubjectKey(user.id)) !== null)]) };
      const { events } = collect();
      const rec: RevocationEvent[] = [];
      const r = await resetClaimPriority(base(user.id, { operatorName: " ops ", reason: " why " }), { emit: async (e) => { rec.push(e); await feed.emit(e); } }, new Date("2026-12-20T10:00:00.000Z"));
      expect(events).toEqual([]);
      expect([r.exit, r.status]).toEqual([0, "done"]);
      expect(seen).toEqual([["claim_priority_reset", "true"]]); // the record still existed when the event was written
      expect(rec[0]).toEqual({
        type: "claim_priority_reset",
        account: user.id,
        issuer: PINNED_ISSUER,
        subject_hash: HA,
        operator: "ops",
        reason: "why",
        before: { record_hash: HA, marker: null },
        commit: COMMIT,
        at: "2026-12-20T10:00:00.000Z",
      });
      expect(await store.get(claimSubjectKey(user.id))).toBeNull();
      expect(logged.some((l) => l[0] === "AUDIT claim_priority_reset")).toBe(true);
    });

    it("the real outbox feed gets the event", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      expect((await resetClaimPriority(base(user.id))).exit).toBe(0);
      const outbox = (await keysOf(store)).filter((k) => k.startsWith("revocation_outbox/"));
      expect(outbox.length).toBe(1);
      expect(outbox[0]).toContain("claim_priority_reset");
    });

    it("a pending marker is cleared: floor raised (an old session is dead), seat row freed, marker gone", async () => {
      const { user, key } = await account();
      const old = await cookieOf(user);
      expect((await claim(user, key, SUB_A, failOn("claim"))).ok).toBe(false); // cut before done: marker stays pending
      expect((await getClaim(user.id))!.status).toBe("pending");
      expect(await store.get(claimIndexKey(HA))).toEqual({ user_id: user.id }); // the row exists before the reset
      expect(await store.get(identityKey(PINNED_ISSUER, SUB_A))).toEqual({ user_id: user.id });
      await new Promise((r) => setTimeout(r, 5));
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id), feed);
      expect([r.exit, r.status]).toEqual([0, "done"]);
      expect(events.map((e) => e.type)).toEqual(["claim_priority_reset"]);
      expect(events[0]).toMatchObject({ before: { record_hash: HA, marker: { status: "pending", subject_hash: HA } } });
      expect(await getClaim(user.id)).toBeNull();
      expect(await store.get(identityKey(PINNED_ISSUER, SUB_A))).toBeNull();
      expect(await store.get(claimSubjectKey(user.id))).toBeNull();
      expect(await store.get(claimIndexKey(HA))).toBeNull(); // N2: the claims-by-subject row goes with the marker
      expect((await checkSession(reqWith(old))).ok).toBe(false); // the floor is up: a session from before the reset is dead
    });

    it("no record, a pending marker: expect must be the MARKER's hash (none is refused); clearing writes no record and no claim_expired, only the reset event", async () => {
      const { user } = await account();
      await seed(user.id, { marker: "pending", markerHash: HA });
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "none" })))).toBe("subject_mismatch");
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: HB })))).toBe("subject_mismatch");
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: HA }));
      expect([r.exit, r.status]).toEqual([0, "done"]);
      expect(await store.get(claimSubjectKey(user.id))).toBeNull(); // no priority record written
      expect(await getClaim(user.id)).toBeNull();
      expect(await store.get("identity/" + HA)).toBeNull();
      const outbox = await Promise.all((await keysOf(store)).filter((k) => k.startsWith("revocation_outbox/")).map((k) => store.get(k)));
      expect(outbox.map((e) => e.type)).toEqual(["claim_priority_reset"]); // no claim_expired, no claim_subject_recorded
      expect(outbox[0].before).toEqual({ record_hash: null, marker: { status: "pending", subject_hash: HA } });
    });

    it("a pending marker with a record: only the reset event is written, and no record exists afterwards", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending" });
      expect((await resetClaimPriority(base(user.id))).exit).toBe(0);
      expect(await store.get(claimSubjectKey(user.id))).toBeNull();
      const types = (await Promise.all((await keysOf(store)).filter((k) => k.startsWith("revocation_outbox/")).map((k) => store.get(k)))).map((e) => e.type);
      expect(types).toEqual(["claim_priority_reset"]);
    });

    it("a seat row held by ANOTHER account is left alone", async () => {
      const a = await account();
      const b = await account();
      await seed(a.user.id, { record: HA, marker: "pending" });
      await store.setJSON("identity/" + HA, { user_id: b.user.id });
      expect((await resetClaimPriority(base(a.user.id))).exit).toBe(0);
      expect(await store.get("identity/" + HA)).toEqual({ user_id: b.user.id });
      expect(await getClaim(a.user.id)).toBeNull();
    });

    it("end to end: after a reset, a different subject can claim the account (and the old one is locked out before it)", async () => {
      const { user, key } = await account();
      expect((await claim(user, key, SUB_A, failOn("claim"))).ok).toBe(false);
      await new Promise((r) => setTimeout(r, 5));
      const bind = { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" };
      expect(await completeClaim(reqWith(await cookieOf(user)), bind, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" }); // priority binds before the reset
      expect((await resetClaimPriority(base(user.id))).exit).toBe(0);
      await new Promise((r) => setTimeout(r, 5));
      const ok = await claim(user, key, SUB_B);
      expect(ok.ok).toBe(true);
      expect((await getClaim(user.id))!.subject_hash).toBe(HB);
      expect((await store.get(claimSubjectKey(user.id))).subject_hash).toBe(HB);
    });

    it("release tombstones are NEVER touched: every one is still present after a confirmed reset (a release cannot be undone)", async () => {
      const { user, key } = await account();
      await seed(user.id, { record: HA, marker: "pending", tombstone: HA });
      await seed(user.id, { tombstone: HB });
      const tombs = (await keysOf(store)).filter((k) => k.startsWith("claim_subject_released/"));
      expect(tombs.length).toBe(2);
      const r = await resetClaimPriority(base(user.id));
      expect([r.exit, r.status]).toEqual([0, "done"]);
      expect((await keysOf(store)).filter((k) => k.startsWith("claim_subject_released/"))).toEqual(tombs);
      expect(await store.get(releasedKey(user.id, HB))).not.toBeNull();
      // and the released subject still has no priority: the lock against it stands
      expect((await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }))).status).toBe("noop");
      expect((await keysOf(store)).filter((k) => k.startsWith("claim_subject_released/"))).toEqual(tombs);
      // and a released subject stays locked out: a claim with it is refused after the reset (it cannot regain priority)
      const bind = { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" };
      expect(await completeClaim(reqWith(await cookieOf(user)), bind, PINNED_ISSUER, SUB_B)).toEqual({ ok: false, code: "claim_subject_locked" });
      expect(await completeClaim(reqWith(await cookieOf(user)), bind, PINNED_ISSUER, SUB_A)).toEqual({ ok: false, code: "claim_subject_locked" });
      expect(await getClaim(user.id)).toBeNull();
      // control: a third subject with no tombstone is NOT locked out, so the lock above comes from the tombstones
      const SUB_C = "auth0|aaaaaaaaaaaaaaaaaaaaaaaa";
      await new Promise((r) => setTimeout(r, 5)); // a session issued after the floor the reset raised
      expect((await claim(user, key, SUB_C)).ok).toBe(true);
    });
  });

  describe("audit first, under fault injection at each step", () => {
    /** Make `store.<method>` throw once when `pred(key)`. */
    const faultOnce = (method: "delete" | "setJSON", pred: (k: string) => boolean) => {
      const s = store as any;
      const real = s[method].bind(s);
      let armed = true;
      s[method] = async (k: string, ...rest: any[]) => {
        if (armed && pred(k)) {
          armed = false;
          throw new Error("store down");
        }
        return real(k, ...rest);
      };
    };

    it("a failing feed: exit 2 and the failed event means nothing changed (no record delete, no marker change, no floor)", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending" });
      const before = await snapshot(store);
      const r = await resetClaimPriority(base(user.id), failOn("claim_priority_reset"));
      expect([r.exit, r.status]).toEqual([2, "fault"]);
      expect((r as any).step).toBe("emit claim_priority_reset");
      expect((r as any).completed).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    const steps: [string, (id: string) => boolean][] = [
      ["delete claim_subject", (k) => k.startsWith("claim_subject/")],
      ["raise session floor", (k) => k.startsWith("session_floor/")],
      ["free seat row", (k) => k.startsWith("identity/")],
      ["delete marker", (k) => k.startsWith("claims/")],
    ];
    for (const [step, pred] of steps) {
      it(`fault at "${step}": the event was written first, exit 2, and a re-run with the SAME expect-hash finishes (idempotent)`, async () => {
        const { user } = await account();
        await seed(user.id, { record: HA, marker: "pending" });
        const sawEmit: string[] = [];
        const events: RevocationEvent[] = [];
        const feed: RevocationFeed = {
          emit: async (e) => {
            events.push(e);
            // At emit time nothing of the account had changed yet.
            sawEmit.push(String((await store.get(claimSubjectKey(user.id))) !== null && (await store.get(claimKey(user.id))) !== null && (await store.get("session_floor/" + user.id)) === null));
          },
        };
        const isDelete = step !== "raise session floor";
        faultOnce(isDelete ? "delete" : "setJSON", pred);
        const r = await resetClaimPriority(base(user.id), feed);
        expect([r.exit, r.status]).toEqual([2, "fault"]);
        expect((r as any).step).toBe(step);
        expect(events.map((e) => e.type)).toEqual(["claim_priority_reset"]);
        expect(sawEmit).toEqual(["true"]);
        const r2 = await resetClaimPriority(base(user.id), feed);
        expect([r2.exit, r2.status]).toEqual([0, "done"]);
        expect(await store.get(claimSubjectKey(user.id))).toBeNull();
        expect(await getClaim(user.id)).toBeNull();
        expect(await store.get("identity/" + HA)).toBeNull();
        expect(await store.get("session_floor/" + user.id)).not.toBeNull();
        // a third identical run finds neither record nor marker: a no-op, nothing written, no new event
        const n = events.length;
        const r3 = await resetClaimPriority(base(user.id), feed);
        expect([r3.exit, r3.status]).toEqual([0, "noop"]);
        expect(events.length).toBe(n);
      });
    }

    it("a store read fault before anything is written: exit 2, no event, no write", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const before = await snapshot(store);
      const s = store as any;
      const real = s.get.bind(s);
      s.get = async (k: string, o?: any) => {
        if (k.startsWith("claim_subject/")) throw new Error("read down");
        return real(k, o);
      };
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id), feed);
      s.get = real;
      expect([r.exit, r.status]).toEqual([2, "fault"]);
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("a cut between the record delete and the marker clear is continued by the SAME arguments (the marker names the confirmed subject)", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending" });
      faultOnce("setJSON", (k) => k.startsWith("session_floor/"));
      expect((await resetClaimPriority(base(user.id))).exit).toBe(2);
      expect(await store.get(claimSubjectKey(user.id))).toBeNull();
      expect(await getClaim(user.id)).not.toBeNull();
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "none" })))).toBe("subject_mismatch"); // a pending marker binds
      expect((await resetClaimPriority(base(user.id))).exit).toBe(0);
      expect(await getClaim(user.id)).toBeNull();
    });
  });

  describe("races and idempotence", () => {
    it("expect-hash race: the record changes between the dry run and the confirm; the confirm refuses and writes nothing", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const dry = await resetClaimPriority(base(user.id, { confirm: false }));
      expect(dry.exit).toBe(0);
      await store.setJSON(claimSubjectKey(user.id), { issuer: PINNED_ISSUER, subject_hash: HB, at: "t2" }); // another subject got priority meanwhile
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id), feed);
      expect([r.exit, code(r)]).toEqual([1, "subject_mismatch"]);
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("a marker that turns DONE between the dry run and the confirm is refused", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending" });
      expect((await resetClaimPriority(base(user.id, { confirm: false }))).exit).toBe(0);
      await seed(user.id, { marker: "done", markerHash: HA });
      expect(code(await resetClaimPriority(base(user.id)))).toBe("marker_done");
      expect(await getClaim(user.id)).not.toBeNull();
    });

    it("expect none with neither a record nor a pending marker is a NO-OP: exit 0, no event, nothing written", async () => {
      const { user } = await account();
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }), feed);
      expect([r.exit, r.status, r.planned]).toEqual([0, "noop", []]);
      expect(events).toEqual([]);
      expect(logged).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("expect none with a pending marker (and no record) is refused, nothing written", async () => {
      const { user } = await account();
      await seed(user.id, { marker: "pending", markerHash: HA });
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }), feed);
      expect([r.exit, code(r)]).toEqual([1, "subject_mismatch"]);
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("N1: a second identical run after success finds neither record nor marker: no-op, exit 0, no event, nothing written", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA, marker: "pending" });
      expect((await resetClaimPriority(base(user.id))).exit).toBe(0);
      const before = await snapshot(store);
      const { feed, events } = collect();
      for (const expectSubjectHash of [HA, HB, "none"]) {
        const again = await resetClaimPriority(base(user.id, { expectSubjectHash }), feed);
        expect([again.exit, again.status]).toEqual([0, "noop"]);
      }
      expect(events).toEqual([]);
      expect(logged.filter((l) => l[0] === "AUDIT claim_priority_reset").length).toBe(1); // only the first run
      expect(await snapshot(store)).toBe(before);
    });

    it("N2: a record and a PENDING marker naming different subjects: refused (exit 1), nothing written, whichever hash is given", async () => {
      const { user } = await account();
      await seed(user.id, { record: HB, marker: "pending", markerHash: HA });
      const before = await snapshot(store);
      const { feed, events } = collect();
      for (const expectSubjectHash of [HA, HB]) {
        const r = await resetClaimPriority(base(user.id, { expectSubjectHash }), feed);
        expect(r.exit).toBe(1);
        expect(code(r)).toBe(expectSubjectHash === HB ? "record_marker_differ" : "subject_mismatch");
      }
      expect(code(await resetClaimPriority(base(user.id, { confirm: false, expectSubjectHash: HB })))).toBe("record_marker_differ");
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
    });

    it("the lock is released afterwards (a refusal and a success leave no lock record)", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      await resetClaimPriority(base(user.id, { expectSubjectHash: HB }));
      await resetClaimPriority(base(user.id));
      expect(await store.get("user_locks/" + user.id)).toBeNull();
    });
  });

  describe("unreadable state (R1)", () => {
    const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
    const pendingExp = () => new Date(Date.now() + 3600_000).toISOString();
    type Kind = { name: string; put: (key: string, extra: object) => void; raw: (extra: object) => string };
    const kinds: Kind[] = [
      { name: "missing subject_hash", put: (k, x) => void store.setJSON(k, { issuer: PINNED_ISSUER, at: "t", ...x }), raw: (x) => JSON.stringify({ issuer: PINNED_ISSUER, at: "t", ...x }) },
      { name: "malformed subject_hash", put: (k, x) => void store.setJSON(k, { issuer: PINNED_ISSUER, subject_hash: "NOT-A-HASH", at: "t", ...x }), raw: (x) => JSON.stringify({ issuer: PINNED_ISSUER, subject_hash: "NOT-A-HASH", at: "t", ...x }) },
      { name: "null subject_hash", put: (k, x) => void store.setJSON(k, { issuer: PINNED_ISSUER, subject_hash: null, at: "t", ...x }), raw: (x) => JSON.stringify({ issuer: PINNED_ISSUER, subject_hash: null, at: "t", ...x }) },
      { name: "non-JSON blob", put: (k) => store.setRaw(k, "not json{"), raw: () => "not json{" },
    ];
    const OUTBOX = async () => Promise.all((await keysOf(store)).filter((k) => k.startsWith("revocation_outbox/")).map((k) => store.get(k)));

    for (const where of ["record", "marker"] as const) {
      const key = (id: string) => (where === "record" ? claimSubjectKey(id) : claimKey(id));
      const extra = where === "marker" ? { status: "pending", proof_key: "x", expires_at: pendingExp() } : {};
      for (const kind of kinds) {
        it(`${where}, ${kind.name}: dry run plans it; hex and none are refused; unreadable clears it (event: unreadable + raw-bytes hash)`, async () => {
          const { user } = await account();
          kind.put(key(user.id), extra);
          const rawText = kind.raw(extra);
          // the other expect values refuse it, never fault
          for (const e of [HA, "none"]) {
            const before = [await store.get(key(user.id), { type: "text" }), (await keysOf(store)).length];
            const r = await resetClaimPriority(base(user.id, { expectSubjectHash: e }), collect().feed);
            expect([r.exit, code(r)]).toEqual([1, "subject_mismatch"]);
            expect([await store.get(key(user.id), { type: "text" }), (await keysOf(store)).length]).toEqual(before);
          }
          const dry = await resetClaimPriority(base(user.id, { confirm: false, expectSubjectHash: "unreadable" }));
          expect([dry.exit, dry.status]).toEqual([0, "dry_run"]);
          expect(dry.state![where]).toMatchObject({ exists: true, subject_hash: null, unreadable: true, raw_sha256: sha(rawText) });
          expect(await OUTBOX()).toEqual([]);
          const { feed, events } = collect();
          const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed);
          expect([r.exit, r.status]).toEqual([0, "done"]);
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({ type: "claim_priority_reset", subject_hash: "unreadable", unreadable_sha256: where === "record" ? { record: sha(rawText), marker: null } : { record: null, marker: sha(rawText) } });
          expect(await store.get(key(user.id))).toBeNull();
          expect(await store.get(claimSubjectKey(user.id))).toBeNull();
          expect(await store.get(claimKey(user.id))).toBeNull();
          if (where === "marker") expect(await store.get("session_floor/" + user.id)).not.toBeNull(); // floor raised
          expect(JSON.stringify([events, logged])).not.toContain("NOT-A-HASH");
        });
      }
    }

    it("the hash is of the RAW STORED BYTES: two different invalid-UTF-8 blobs hash differently, each to sha256 of its exact bytes", async () => {
      const shaB = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
      const hashes: string[] = [];
      for (const bytes of [Uint8Array.from([0xff, 0x41]), Uint8Array.from([0xfe, 0x41])]) {
        const { user } = await account();
        store.setRaw(claimSubjectKey(user.id), bytes);
        const { feed, events } = collect();
        const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed);
        expect([r.exit, r.status]).toEqual([0, "done"]);
        expect(events[0]).toMatchObject({ unreadable_sha256: { record: shaB(bytes), marker: null } });
        hashes.push(shaB(bytes));
      }
      expect(hashes[0]).not.toBe(hashes[1]);
    });

    it("a BOM-prefixed unreadable blob: the hash includes the BOM bytes", async () => {
      const { user } = await account();
      const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify({ issuer: PINNED_ISSUER, at: "t" }))]);
      store.setRaw(claimKey(user.id), bytes);
      const { feed, events } = collect();
      const dry = await resetClaimPriority(base(user.id, { confirm: false, expectSubjectHash: "unreadable" }));
      expect(dry.state!.marker).toMatchObject({ unreadable: true, raw_sha256: createHash("sha256").update(bytes).digest("hex") });
      expect((await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed)).status).toBe("done");
      expect(events[0]).toMatchObject({ unreadable_sha256: { record: null, marker: createHash("sha256").update(bytes).digest("hex") } });
      expect(createHash("sha256").update(bytes).digest("hex")).not.toBe(createHash("sha256").update(bytes.slice(3)).digest("hex"));
    });

    it("`unreadable` on empty state is a no-op (exit 0, no event, nothing written); a re-run after a confirmed unreadable reset is a no-op too", async () => {
      const { user } = await account();
      const before = await snapshot(store);
      const { feed, events } = collect();
      for (const confirm of [true]) {
        const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable", confirm }), feed);
        expect([r.exit, r.status]).toEqual([0, "noop"]);
      }
      expect(events).toEqual([]);
      expect(await snapshot(store)).toBe(before);
      // a confirmed unreadable reset, then the same arguments again
      store.setRaw(claimSubjectKey(user.id), "garbage");
      expect((await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed)).status).toBe("done");
      const after = await snapshot(store);
      const again = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed);
      expect([again.exit, again.status]).toEqual([0, "noop"]);
      expect(events).toHaveLength(1);
      expect(await snapshot(store)).toBe(after);
    });

    it("the test store is faithful to the real one: a JSON read with etag of a non-JSON blob throws; bytes read as stored", async () => {
      store.setRaw("probe/raw", Uint8Array.from([0xff, 0x41]));
      await expect(store.getWithEtag("probe/raw")).rejects.toThrow();
      expect(new Uint8Array(await store.get("probe/raw", { type: "arrayBuffer" }))).toEqual(Uint8Array.from([0xff, 0x41]));
      await store.setJSON("probe/json", { a: 1 });
      expect(new TextDecoder().decode(await store.get("probe/json", { type: "arrayBuffer" }))).toBe('{"a":1}');
    });

    it("a 64-hex value never matches unreadable state; unreadable never matches a readable record or marker", async () => {
      const { user } = await account();
      await seed(user.id, { record: HA });
      const before = await snapshot(store);
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" })))).toBe("subject_mismatch");
      expect(await snapshot(store)).toBe(before);
      await store.delete(claimSubjectKey(user.id));
      await seed(user.id, { marker: "pending", markerHash: HA });
      expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" })))).toBe("subject_mismatch");
      expect(code(await resetClaimPriority(base(user.id, { confirm: false, expectSubjectHash: "unreadable" })))).toBe("subject_mismatch");
      expect(await getClaim(user.id)).not.toBeNull();
    });

    it("an unreadable DONE marker is still never reset", async () => {
      const { user } = await account();
      await store.setJSON(claimKey(user.id), { issuer: PINNED_ISSUER, status: "done", at: "t" });
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }));
      expect([r.exit, code(r)]).toEqual([1, "marker_done"]);
      expect(await getClaim(user.id)).not.toBeNull();
    });

    it("both unreadable: unreadable covers both, one event names both raw hashes, the seat row of nobody is touched", async () => {
      const { user } = await account();
      await store.setJSON(claimSubjectKey(user.id), { issuer: PINNED_ISSUER, at: "t" });
      store.setRaw(claimKey(user.id), "garbage");
      await store.setJSON("identity/" + HA, { user_id: user.id }); // an orphan seat row: unreachable by hash, left as a lapse leaves it
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }), feed);
      expect([r.exit, r.status]).toEqual([0, "done"]);
      expect(r.planned).toEqual(["emit claim_priority_reset", "delete claim_subject", "raise session floor", "delete marker"]);
      expect(events[0]).toMatchObject({ subject_hash: "unreadable", unreadable_sha256: { record: sha(JSON.stringify({ issuer: PINNED_ISSUER, at: "t" })), marker: sha("garbage") } });
      expect(await store.get(claimSubjectKey(user.id))).toBeNull();
      expect(await store.get(claimKey(user.id))).toBeNull();
      expect(await store.get("identity/" + HA)).toEqual({ user_id: user.id });
    });

    it("a mixed readable/unreadable pair is refused, nothing written, whatever the expect", async () => {
      for (const [recUnreadable, expectOf] of [[true, ["unreadable", HA, "none"]], [false, ["unreadable", HA, "none"]]] as const) {
        const { user } = await account();
        if (recUnreadable) {
          await store.setJSON(claimSubjectKey(user.id), { issuer: PINNED_ISSUER, at: "t" });
          await seed(user.id, { marker: "pending", markerHash: HA });
        } else {
          await seed(user.id, { record: HA });
          store.setRaw(claimKey(user.id), "garbage");
        }
        const before = [await keysOf(store), await store.get(claimSubjectKey(user.id), { type: "text" }), await store.get(claimKey(user.id), { type: "text" })];
        const { feed, events } = collect();
        for (const e of [...expectOf, "unreadable"]) {
          for (const confirm of [false, true]) {
            const r = await resetClaimPriority(base(user.id, { expectSubjectHash: e, confirm }), feed);
            expect(r.exit).toBe(1);
          }
        }
        // the record-unreadable pair names the differ rule when the expect fits the record
        if (recUnreadable) expect(code(await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" })))).toBe("record_marker_differ");
        expect(events).toEqual([]);
        expect([await keysOf(store), await store.get(claimSubjectKey(user.id), { type: "text" }), await store.get(claimKey(user.id), { type: "text" })]).toEqual(before);
      }
    });

    for (const kind of kinds) {
      it(`after an unreadable record (${kind.name}) is reset, a fresh claim on the account succeeds (the lock-out is gone)`, async () => {
        const { user, key } = await account();
        kind.put(claimSubjectKey(user.id), {});
        const bind = { user_id: user.id, key_hash: proofKeyHash(key)!, session_hash: "x" };
        // the unreadable record locks everyone out (a non-JSON blob makes the claim path throw: nothing is granted)
        const lockedOut = await completeClaim(reqWith(await cookieOf(user)), bind, PINNED_ISSUER, SUB_A).then((r) => !r.ok, () => true);
        expect(lockedOut).toBe(true);
        expect((await resetClaimPriority(base(user.id, { expectSubjectHash: "unreadable" }))).exit).toBe(0);
        await new Promise((r) => setTimeout(r, 5));
        expect((await claim(user, key, SUB_A)).ok).toBe(true);
        expect((await store.get(claimSubjectKey(user.id))).subject_hash).toBe(HA);
      });
    }
  });

  describe("operator and reason text (R2)", () => {
    const fields = ["operatorName", "reason"] as const;
    const cap = { operatorName: 100, reason: 500 } as const;
    const label = { operatorName: "operator", reason: "reason" } as const;
    for (const f of fields) {
      for (const [name, ch] of [["U+2028", "\u2028"], ["U+202E", "\u202e"], ["U+200B", "\u200b"], ["newline", "\n"], ["NUL", "\u0000"]] as const) {
        it(`${f}: ${name} is refused as bad_text (exit 1, message names the field), nothing written`, async () => {
          const { user } = await account();
          await seed(user.id, { record: HA });
          const before = await snapshot(store);
          const r = await resetClaimPriority(base(user.id, { [f]: `ab${ch}cd` }));
          expect([r.exit, code(r)]).toEqual([1, "bad_text"]);
          expect((r as any).message).toContain(label[f]);
          expect(await snapshot(store)).toBe(before);
          expect(code(await resetClaimPriority(base(user.id, { [f]: `ab${ch}cd`, confirm: false })))).toBe("bad_text");
        });
      }
      it(`${f}: whitespace-only is bad_text; an absent (empty) one is missing_argument`, async () => {
        const { user } = await account();
        await seed(user.id, { record: HA });
        for (const v of ["   ", " \u00a0 ", "\t"]) expect(code(await resetClaimPriority(base(user.id, { [f]: v })))).toBe("bad_text");
        expect(code(await resetClaimPriority(base(user.id, { [f]: "" })))).toBe("missing_argument");
      });
      it(`${f}: the cap is exact (${cap[f]} accepted, ${cap[f] + 1} refused); the refusal names field and cap`, async () => {
        const { user } = await account();
        await seed(user.id, { record: HA });
        const ok = await resetClaimPriority(base(user.id, { [f]: "x".repeat(cap[f]), confirm: false }));
        expect(ok.status).toBe("dry_run");
        const bad = await resetClaimPriority(base(user.id, { [f]: "x".repeat(cap[f] + 1), confirm: false }));
        expect([bad.exit, code(bad)]).toEqual([1, "bad_text"]);
        expect((bad as any).message).toBe(`${label[f]} exceeds ${cap[f]} code points`);
      });
      it(`${f}: an astral character counts as one code point`, async () => {
        const { user } = await account();
        await seed(user.id, { record: HA });
        const astral = "\u{1F600}"; // two UTF-16 units, one code point
        expect((await resetClaimPriority(base(user.id, { [f]: astral.repeat(cap[f]), confirm: false }))).status).toBe("dry_run");
        expect(code(await resetClaimPriority(base(user.id, { [f]: astral.repeat(cap[f] + 1), confirm: false })))).toBe("bad_text");
      });
    }
  });

  it("no raw subject appears in any event, output or log line", async () => {
    const { user, key } = await account();
    expect((await claim(user, key, SUB_A, failOn("claim"))).ok).toBe(false);
    const { feed, events } = collect();
    const dry = await resetClaimPriority(base(user.id, { confirm: false }), feed);
    const done = await resetClaimPriority(base(user.id), feed);
    const text = JSON.stringify([dry, done, events, logged]);
    expect(done.status).toBe("done");
    expect(text).not.toContain(SUB_A);
    expect(text).not.toContain(SUB_B);
    expect(text).toContain(HA);
  });
});
