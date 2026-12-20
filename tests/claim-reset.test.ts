// C-W2-40: audited operator reset of the first-claimant priority (src/lib/claim-reset.ts; scripts/claim-reset.ts is a thin shell).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshStore, type MemStore } from "./helpers";
import { createUser, type User } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";
import { issueSession, sessionCookie, checkSession } from "../src/lib/session";
import { completeClaim, checkProof, proofKeyHash, getClaim, claimKey, identityKey, releasedKey, type RevocationFeed, type RevocationEvent } from "../src/lib/claim";
import { resetClaimPriority, type ResetInput, type ResetResult } from "../src/lib/claim-reset";
import { subjectHash, claimSubjectKey } from "../src/lib/claimstate";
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
      ["whitespace-only reason", { reason: "  \t " }, "missing_argument"],
      ["empty operator name", { operatorName: "" }, "missing_argument"],
      ["whitespace-only operator name", { operatorName: "   " }, "missing_argument"],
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
      const { user } = await account();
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

    it("expect none with neither a record nor a pending marker is a NO-OP: exit 0, no event, nothing written; none with a pending marker is refused", async () => {
      const { user } = await account();
      const before = await snapshot(store);
      const { feed, events } = collect();
      const r = await resetClaimPriority(base(user.id, { expectSubjectHash: "none" }), feed);
      expect([r.exit, r.status, r.planned]).toEqual([0, "noop", []]);
      expect(events).toEqual([]);
      expect(logged).toEqual([]);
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
