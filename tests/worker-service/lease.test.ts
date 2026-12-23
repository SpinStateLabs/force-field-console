import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { ReferenceReceiver } from "./receiver-ref";
import { backup, backupKey, restore } from "../../worker-service/src/backup";
import { appendAudit } from "../../worker-service/src/audit";
import { storeSeq } from "../../worker-service/src/store";
import { LeaseError, LeaseManager, storedEpoch } from "../../worker-service/src/lease";
import { FIX, ManualClock, WrappedReceiver, localTarget, worker } from "./lease-helpers";
import { openStore } from "../../worker-service/src/store";
import { key, tempDir } from "./helpers";

let t: ReturnType<typeof tempDir>;
beforeEach(() => { t = tempDir(); });
afterEach(() => { vi.useRealTimers(); t.cleanup(); });

const code = async (p: Promise<unknown> | (() => unknown)): Promise<string | undefined> => {
  try { await (typeof p === "function" ? p() : p); } catch (e) { return e instanceof LeaseError ? e.code : "other"; }
  return undefined;
};

/** One receiver clock and one target; each worker gets its own clock (own machine). */
function rig() {
  const rc = new ManualClock(0);
  const inner = new ReferenceReceiver(rc, { leaseS: FIX.leaseS, marginS: FIX.marginS });
  const receiver = new WrappedReceiver(inner);
  const target = localTarget(t.dir);
  return { rc, inner, receiver, target };
}
/** Advance every clock by the same amount of real time. */
const tick = (s: number, ...cs: ManualClock[]) => cs.forEach((c) => c.advance(s));

describe("D5 (d) stale volume refused at start; (i) restore only by an explicit job", () => {
  it("(d) a second worker on a copy of an older volume refuses to start and alerts", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(100), cb = new ManualClock(5000);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start(); // bootstrap: claims epoch 1
    const olderSeq = storeSeq(a.db);
    for (let i = 0; i < 3; i++) { tick(1, rc, ca); await a.mgr.renew(); } // receiver's sequence moves past the copy's
    const b = worker(t.dir, "b", receiver, target, cb, undefined, { epoch: 1, seq: olderSeq }); // the copy carries epoch 1
    const bm = b.mgr;
    expect(storeSeq(b.db)).toBeLessThan((await receiver.read())!.seq);
    expect(await code(bm.start())).toBe("stale_store");
    expect(b.alerts.map((x) => x.code)).toContain("stale_store");
    expect(() => bm.guardAct()).toThrow(LeaseError);
    expect(target.exists("epochs/2")).toBe(false);
  });

  it("(d) a store from an older epoch with a higher sequence is refused too (stale epoch)", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(0), cb = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    tick(FIX.leaseS + FIX.marginS + 1, rc, ca, cb);
    const b = worker(t.dir, "b", receiver, target, cb, undefined, { epoch: 1, seq: storeSeq(a.db) });
    await b.mgr.start(); // epoch 2
    for (let i = 0; i < 20; i++) appendAudit(a.db, "local-only", {}); // a kept writing locally past the receiver's sequence
    const again = new LeaseManager({ db: a.db, receiver, target, clock: ca, constants: { leaseS: FIX.leaseS, ackS: FIX.ackS }, alert: (x) => a.alerts.push(x) });
    expect(await code(again.start())).toBe("stale_epoch");
    expect(a.alerts.map((x) => x.code)).toContain("stale_epoch");
  });

  it("(i) a worker found behind without a restore job refuses; with the job it writes the restore row and claims a new epoch", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(0), cb = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    appendAudit(a.db, "work", {});
    const bk = key();
    const objectKey = backup(a.db, bk, target, 1, t.dir);
    const seqAtBackup = storeSeq(a.db);
    expect(objectKey).toBe(backupKey(1, seqAtBackup));
    for (let i = 0; i < 4; i++) { tick(1, rc, ca); await a.mgr.renew(); }
    // restore onto a fresh path
    const fresh = join(t.dir, "restored.sqlite");
    restore(target, objectKey, bk, fresh);
    const mk = (path: string) => { const db = openStore(path); const alerts: { code: string }[] = []; return { db, alerts, mgr: new LeaseManager({ db, receiver, target, clock: cb, constants: { leaseS: FIX.leaseS, ackS: FIX.ackS }, alert: (x) => alerts.push(x) }) }; };
    const r1 = mk(fresh);
    expect(storeSeq(r1.db)).toBe(seqAtBackup);
    expect(await code(r1.mgr.start())).toBe("stale_store"); // never inferred to be a restore
    expect(r1.alerts.map((x) => x.code)).toContain("stale_store");
    expect(r1.db.prepare("SELECT count(*) AS n FROM audit_log WHERE kind = 'restore'").get()!.n).toBe(0);
    // a job whose key does not match its (epoch, seq) is refused
    expect(await code(r1.mgr.start({ objectKey, epoch: 1, seq: seqAtBackup + 1, jobId: "job-fixture-1" }))).toBe("bad_restore_job");
    expect(await code(r1.mgr.start({ objectKey, epoch: 1, seq: seqAtBackup, jobId: "" }))).toBe("bad_restore_job");
    // the old holder is still inside its lease: the claim waits for expiry + margin
    expect(await code(r1.mgr.start({ objectKey, epoch: 1, seq: seqAtBackup, jobId: "job-fixture-1" }))).toBe("claim_refused");
    tick(FIX.leaseS + FIX.marginS + 1, rc, ca, cb);
    const r2 = r1; // the same store, the job retried: no second restore row
    await r2.mgr.start({ objectKey, epoch: 1, seq: seqAtBackup, jobId: "job-fixture-1" });
    const row = r2.db.prepare("SELECT body FROM audit_log WHERE kind = 'restore' ORDER BY seq DESC LIMIT 1").get()!;
    expect(JSON.parse(String(row.body))).toEqual({ backup_epoch: 1, backup_seq: seqAtBackup, backup_key: objectKey, job_id: "job-fixture-1" });
    expect(r2.db.prepare("SELECT count(*) AS n FROM audit_log WHERE kind = 'restore'").get()!.n).toBe(1);
    expect(r2.mgr.currentEpoch).toBe(2);
    expect(target.exists("epochs/2")).toBe(true);
    expect(() => r2.mgr.guardAct()).not.toThrow();
  });
});

describe("D5 (d)(e) the first worker's lease lapses and it stops before the second acts", () => {
  it("the old worker's guardAct refuses before the receiver grants epoch + 1; the new one acts after; the old one is then fenced", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(10), cb = new ManualClock(900);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    expect(() => a.mgr.guardAct()).not.toThrow();
    const b = worker(t.dir, "b", receiver, target, cb, undefined, { epoch: 1, seq: storeSeq(a.db) }); // failover machine, copy of a's volume
    // a is cut off from the receiver from here on and renews nothing. Step one second at a time on every machine.
    let firstGrant = -1;
    let aStoppedBy = -1;
    for (let s = 0; s <= FIX.leaseS + FIX.marginS + 3; s++) {
      let aActs = true;
      try { a.mgr.guardAct(); } catch { aActs = false; }
      if (!aActs && aStoppedBy < 0) aStoppedBy = s;
      const r = await code(b.mgr.start());
      if (r === undefined) { firstGrant = s; expect(aActs).toBe(false); break; } // no overlap: a had already stopped
      expect(r).toBe("claim_refused");
      tick(1, rc, ca, cb);
    }
    expect(aStoppedBy).toBe(FIX.leaseS);
    expect(firstGrant).toBeGreaterThan(FIX.leaseS + FIX.marginS - 1); // not before the receiver's expiry + margin
    expect(() => b.mgr.guardAct()).not.toThrow();
    expect(b.mgr.currentEpoch).toBe(2);
    // a, if it comes back, sends nothing: the fence object exists
    expect(await code(a.mgr.renew())).toBe("epoch_superseded_by_fence");
    expect(a.alerts.map((x) => x.code)).toContain("epoch_superseded_by_fence");
    expect(a.mgr.stopped).not.toBeNull();
  });

  it("a worker with a live lease acts, and refuses exactly at expiry (counted from the send)", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    tick(FIX.leaseS - 1, rc, ca);
    expect(() => a.mgr.guardAct()).not.toThrow();
    tick(1, rc, ca);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
  });

  it("the lease is counted from the moment the renewal was sent, not from the answer", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    receiver.onCall = () => ca.advance(8); // the answer comes 8 s after sending
    await a.mgr.start();
    expect(ca.nowS()).toBe(8);
    ca.advance(FIX.leaseS - 8 - 1);
    expect(() => a.mgr.guardAct()).not.toThrow(); // t = 29
    ca.advance(1);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired"); // t = 30 = send + leaseS
    expect((await a.mgr.renew()).ok).toBe(true); // renewal path: sent at t = 30, answered at t = 38
    ca.advance(FIX.leaseS - 8 - 1);
    expect(() => a.mgr.guardAct()).not.toThrow(); // t = 59
    ca.advance(1);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired"); // t = 60 = send + leaseS
  });
});

describe("D5 (f) re-seed with a stale worker running", () => {
  it("epoch and sequence come from the backup store; the stale worker refuses; a below-seq worker refuses to re-seed", async () => {
    const { rc, inner, receiver, target } = rig();
    const ca = new ManualClock(0), cb = new ManualClock(0), cc = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start(); // epoch 1
    appendAudit(a.db, "work", {});
    const bk = key();
    backup(a.db, bk, target, 1, t.dir);
    const top = storeSeq(a.db);
    appendAudit(a.db, "later", {});
    backup(a.db, bk, target, 1, t.dir); // highest sequence under epoch 1
    const highest = storeSeq(a.db);
    expect(highest).toBeGreaterThan(top);
    inner.lose();
    // a stale worker (an older copy, below the backup store's highest sequence) cannot re-seed
    const stale = worker(t.dir, "stale", receiver, target, cc, undefined, { epoch: 1, seq: 1 });
    expect(await code(stale.mgr.reseed())).toBe("stale_store");
    // a worker at the highest sequence re-seeds, after the unknown old lease has certainly ended
    const b = worker(t.dir, "b", receiver, target, cb, undefined, { epoch: 1, seq: highest });
    expect(await code(b.mgr.reseed())).toBe("claim_refused");
    expect(target.exists("epochs/2")).toBe(false); // a refused claim does not burn the epoch
    tick(FIX.leaseS + FIX.marginS + 1, rc, ca, cb, cc);
    await b.mgr.reseed();
    expect(b.mgr.currentEpoch).toBe(2);
    expect((await receiver.read())!.epoch).toBe(2);
    // the stale worker still running is refused at its next renewal, and the old store refuses at start
    expect(await code(a.mgr.renew())).toBe("epoch_superseded_by_fence");
    expect(await code(worker(t.dir, "stale2", receiver, target, cc).mgr.start())).toBe("stale_epoch");
    // reseed is refused while the receiver still has its record
    expect(await code(worker(t.dir, "b2", receiver, target, cb).mgr.reseed())).toBe("reseed_not_needed");
  });

  it("a lost record without a re-seed fails closed: start refuses", async () => {
    const { inner, receiver, target } = rig();
    inner.lose();
    const a = worker(t.dir, "a", receiver, target, new ManualClock(0));
    expect(await code(a.mgr.start())).toBe("receiver_record_missing");
    expect(() => a.mgr.guardAct()).toThrow(LeaseError);
  });
});

describe("D5 (f) re-seed picks the highest epoch and its highest backup sequence", () => {
  it("with several epochs and backups present, claims highest epoch + 1 and checks the sequence under that epoch only", async () => {
    const { target, receiver, inner } = rig();
    for (const n of [1, 3, 2]) target.put(`epochs/${n}`, Buffer.from("{}"));
    target.put(backupKey(2, 9), Buffer.from("x"));
    target.put(backupKey(3, 4), Buffer.from("x"));
    target.put(backupKey(3, 2), Buffer.from("x"));
    inner.lose();
    const low = worker(t.dir, "low", receiver, target, new ManualClock(0), undefined, { epoch: 3, seq: 3 });
    expect(await code(low.mgr.reseed())).toBe("stale_store"); // 3 is below epoch 3's highest, 4
    const ok = worker(t.dir, "ok", receiver, target, new ManualClock(1000), undefined, { epoch: 3, seq: 4 });
    expect(await code(ok.mgr.reseed())).toBe("claim_refused"); // wait for the lost record's unknown lease
    expect(target.exists("epochs/4")).toBe(false);
  });
});

describe("D5 (h) clock skew between worker and receiver", () => {
  it("worker clock offset by far more than WORKER_LEASE_S, and the wall clock jumping, change nothing: no overlap", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z")); // [fixture]
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(1_000_000), cb = new ManualClock(-50_000 + 60_000);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    vi.setSystemTime(new Date("2040-01-01T00:00:00Z")); // wall clock leaps forward by years
    expect(() => a.mgr.guardAct()).not.toThrow();
    tick(FIX.leaseS - 1, rc, ca);
    vi.setSystemTime(new Date("2020-01-01T00:00:00Z")); // and back: neither extends nor cuts the lease
    expect(() => a.mgr.guardAct()).not.toThrow();
    tick(1, rc, ca);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
    // second worker: cannot claim until the receiver's own clock passes expiry + margin
    const b = worker(t.dir, "b", receiver, target, cb, undefined, { epoch: 1, seq: storeSeq(a.db) });
    const bm = b.mgr;
    expect(await code(bm.start())).toBe("claim_refused"); // receiver: still within expiry + margin
    tick(FIX.marginS, rc, ca, cb);
    expect(await code(bm.start())).toBe("claim_refused"); // at expiry + margin exactly: not yet past it
    tick(1, rc, ca, cb);
    await bm.start();
    expect(() => bm.guardAct()).not.toThrow();
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
  });
});

describe("D5 (l) lease_granted_s", () => {
  it("above WORKER_LEASE_S counts WORKER_LEASE_S; a shorter grant shortens the lease", async () => {
    const { receiver, target } = rig();
    receiver.tamper = (a) => (a.ok ? { ...a, lease_granted_s: FIX.leaseS * 10 } : a);
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    ca.advance(FIX.leaseS - 1);
    expect(() => a.mgr.guardAct()).not.toThrow();
    ca.advance(1);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
    receiver.tamper = (x) => (x.ok ? { ...x, lease_granted_s: FIX.leaseS * 10 } : x);
    expect((await a.mgr.renew()).ok).toBe(true); // the renewal path counts WORKER_LEASE_S too
    ca.advance(FIX.leaseS - 1);
    expect(() => a.mgr.guardAct()).not.toThrow();
    ca.advance(1);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
    receiver.tamper = (x) => (x.ok ? { ...x, lease_granted_s: 7 } : x);
    expect((await a.mgr.renew()).ok).toBe(true);
    ca.advance(6);
    expect(() => a.mgr.guardAct()).not.toThrow();
    ca.advance(1);
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
  });
  it.each([["missing", undefined], ["zero", 0], ["negative", -5], ["fraction", 2.5], ["string", "30"], ["null", null], ["NaN", NaN]])(
    "a %s lease_granted_s is a failed renewal and extends nothing", async (_n, v) => {
      const { receiver, target } = rig();
      const ca = new ManualClock(0);
      const a = worker(t.dir, "a", receiver, target, ca);
      await a.mgr.start();
      ca.advance(20);
      receiver.tamper = (x) => (x.ok ? { ok: true, epoch: x.epoch, lease_granted_s: v } : x);
      const r = await a.mgr.renew();
      expect(r.ok).toBe(false);
      ca.advance(10); // original expiry (t = 30)
      expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
    });
  it("an answer for another epoch is a failed renewal", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    receiver.tamper = (x) => (x.ok ? { ...x, epoch: x.epoch + 1 } : x);
    expect((await a.mgr.renew()).ok).toBe(false);
  });
  it("a refusal for a superseded epoch stops the worker at once and alerts; acting stays refused", async () => {
    const { rc, inner, receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    tick(FIX.leaseS + FIX.marginS + 1, rc, ca);
    expect((await inner.claim(2, 99)).ok).toBe(true); // someone else holds epoch 2 at the receiver (no fence object)
    ca.t = 0; // would be inside a fresh lease if it were not stopped
    expect(await code(a.mgr.renew())).toBe("epoch_superseded");
    expect(a.alerts.map((x) => x.code)).toContain("epoch_superseded");
    expect(await code(() => a.mgr.guardAct())).toBe("stopped");
    expect(await code(a.mgr.renew())).toBe("stopped");
  });
  it("a receiver refusal that is not a supersession (sequence not above) extends nothing and does not stop", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    receiver.tamper = () => ({ ok: false, reason: "seq_not_above" });
    ca.advance(5);
    expect((await a.mgr.renew()).ok).toBe(false);
    expect(a.mgr.stopped).toBeNull();
    receiver.down = true;
    expect((await a.mgr.renew()).ok).toBe(false);
  });
});

describe("D5 (m) epochs/<epoch + 1> present", () => {
  it("sends no renewal, stops acting and raises an alert", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    let calls = 0;
    receiver.onCall = () => { calls++; };
    target.put("epochs/2", Buffer.from("{}")); // another worker claimed past us
    ca.advance(3);
    expect(await code(a.mgr.renew())).toBe("epoch_superseded_by_fence");
    expect(calls).toBe(0);
    expect(a.alerts.map((x) => x.code)).toContain("epoch_superseded_by_fence");
    expect(await code(() => a.mgr.guardAct())).toBe("stopped");
    expect(JSON.stringify(a.alerts)).not.toMatch(/key|secret|token/i);
  });
  it("an unreadable fence sends no renewal and extends nothing", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    let calls = 0;
    receiver.onCall = () => { calls++; };
    target.exists = () => { throw new Error("storage down"); };
    expect((await a.mgr.renew()).ok).toBe(false);
    expect(calls).toBe(0);
  });
  it("a claim whose epochs/<n> object already exists stops the claimer (create-only put fails)", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(0);
    target.put("epochs/1", Buffer.from("{}")); // a second worker got there first
    const a = worker(t.dir, "a", receiver, target, ca);
    expect(rc.nowS()).toBe(0);
    expect(await code(a.mgr.start())).toBe("epoch_fence_taken");
    expect(a.alerts.map((x) => x.code)).toContain("epoch_fence_taken");
    expect(await code(() => a.mgr.guardAct())).toBe("stopped");
    expect(a.mgr.currentEpoch).toBe(0);
  });
});

describe("destructive acts need a renewal acknowledged within DESTRUCTIVE_ACK_S", () => {
  it("is made when acknowledged in time", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    receiver.onCall = () => ca.advance(FIX.ackS); // exactly the bound
    await a.mgr.guardDestructive();
  });
  it("is not made when the acknowledgement takes longer, or fails, or the receiver is down; the lease is untouched otherwise", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    receiver.onCall = () => ca.advance(FIX.ackS + 1);
    expect(await code(a.mgr.guardDestructive())).toBe("ack_late");
    expect(() => a.mgr.guardAct()).not.toThrow(); // an ordinary act is still allowed inside the lease
    receiver.onCall = null;
    receiver.tamper = () => ({ ok: false, reason: "seq_not_above" });
    expect(await code(a.mgr.guardDestructive())).toBe("no_ack");
    receiver.tamper = null; receiver.down = true;
    expect(await code(a.mgr.guardDestructive())).toBe("no_ack");
  });
  it("is not made when the lease has lapsed even if acknowledgement would be quick", async () => {
    const { receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    ca.advance(FIX.leaseS + 1);
    receiver.down = true;
    expect(await code(a.mgr.guardDestructive())).toBe("no_ack");
    expect(await code(() => a.mgr.guardAct())).toBe("lease_expired");
  });
});

describe("reference receiver rules (test reference, not the Console)", () => {
  it("refuses a lower epoch, a sequence not above the last, a jump in epoch, and a claim before expiry + margin", async () => {
    const rc = new ManualClock(0);
    const r = new ReferenceReceiver(rc, { leaseS: FIX.leaseS, marginS: FIX.marginS });
    expect((await r.claim(1, 5)).ok).toBe(true);
    expect(await r.renew(1, 5)).toEqual({ ok: false, reason: "seq_not_above" });
    expect(await r.renew(1, 4)).toEqual({ ok: false, reason: "seq_not_above" });
    expect((await r.renew(1, 6)).ok).toBe(true);
    expect(await r.renew(0, 9)).toEqual({ ok: false, reason: "lower_epoch" });
    expect(await r.renew(3, 9)).toEqual({ ok: false, reason: "bad_epoch" });
    expect(await r.claim(3, 9)).toEqual({ ok: false, reason: "bad_epoch" });
    expect(await r.claim(1, 9)).toEqual({ ok: false, reason: "lower_epoch" });
    expect(await r.claim(2, 9)).toEqual({ ok: false, reason: "not_expired" });
    rc.advance(FIX.leaseS + FIX.marginS);
    expect(await r.claim(2, 9)).toEqual({ ok: false, reason: "not_expired" });
    rc.advance(1);
    expect(await r.claim(2, 1)).toEqual({ ok: true, epoch: 2, lease_granted_s: FIX.leaseS });
    expect(await r.renew(1, 99)).toEqual({ ok: false, reason: "lower_epoch" });
  });
});

describe("backup target read and list (D5c: read and list allowed, no delete)", () => {
  it("exists and list see what was put, by prefix; put is create-only; there is no delete", () => {
    const target = localTarget(t.dir);
    expect(target.exists("epochs/1")).toBe(false);
    expect(target.list("epochs/")).toEqual([]);
    target.put("epochs/1", Buffer.from("{}"));
    target.put("epochs/2", Buffer.from("{}"));
    target.put(backupKey(2, 7), Buffer.from("x"));
    expect(target.exists("epochs/1")).toBe(true);
    expect(target.list("epochs/").sort()).toEqual(["epochs/1", "epochs/2"]);
    expect(target.list("backups/")).toEqual([backupKey(2, 7)]);
    expect(() => target.put("epochs/1", Buffer.from("{}"))).toThrow();
    expect("delete" in target).toBe(false);
  });
});

describe("D5 (f) re-seed refuses a stale line by (epoch, sequence), not by sequence alone", () => {
  function lostWithBackups() {
    const r = rig();
    for (const n of [1, 2]) r.target.put(`epochs/${n}`, Buffer.from("{}"));
    r.target.put(backupKey(2, 4), Buffer.from("x"));
    r.inner.lose();
    return r;
  }
  it("an older epoch with a higher sequence refuses (the reviewer's probe), and nothing is claimed", async () => {
    const { receiver, target } = lostWithBackups();
    const w = worker(t.dir, "old", receiver, target, new ManualClock(0), undefined, { epoch: 1, seq: 50 });
    expect(await code(w.mgr.reseed())).toBe("stale_epoch");
    expect(w.alerts.map((x) => x.code)).toContain("stale_epoch");
    expect(target.exists("epochs/3")).toBe(false);
  });
  it("an epoch above the backup store's highest refuses; the same epoch with a lower sequence refuses; equal or above proceeds", async () => {
    const { receiver, target } = lostWithBackups();
    expect(await code(worker(t.dir, "ahead", receiver, target, new ManualClock(0), undefined, { epoch: 3, seq: 99 }).mgr.reseed())).toBe("epoch_ahead");
    expect(await code(worker(t.dir, "low", receiver, target, new ManualClock(0), undefined, { epoch: 2, seq: 3 }).mgr.reseed())).toBe("stale_store");
    // equal epoch and sequence passes the check and reaches the receiver (which makes it wait for the unknown lease)
    expect(await code(worker(t.dir, "even", receiver, target, new ManualClock(0), undefined, { epoch: 2, seq: 4 }).mgr.reseed())).toBe("claim_refused");
  });
  it("a stopped manager refuses to re-seed", async () => {
    const { receiver, inner, target } = rig();
    const a = worker(t.dir, "a", receiver, target, new ManualClock(0));
    await a.mgr.start();
    target.put("epochs/2", Buffer.from("{}"));
    expect(await code(a.mgr.renew())).toBe("epoch_superseded_by_fence");
    inner.lose();
    expect(await code(a.mgr.reseed())).toBe("stopped");
  });
  it("sequences are compared only within one epoch: failed renewals raise the local sequence and change nothing", async () => {
    const { rc, receiver, target } = rig();
    const ca = new ManualClock(0);
    const a = worker(t.dir, "a", receiver, target, ca);
    await a.mgr.start();
    receiver.down = true;
    const before = storeSeq(a.db);
    for (let i = 0; i < 5; i++) await a.mgr.renew(); // each appends a lease_renew row, none is acknowledged
    expect(storeSeq(a.db)).toBe(before + 5);
    receiver.down = false;
    tick(1, rc, ca);
    expect((await a.mgr.renew()).ok).toBe(true); // the receiver's rule is strictly above its last, which still holds
  });
});

describe("a manager that has not claimed in this process cannot renew", () => {
  it("renew and guardDestructive refuse before start, with an alert; a copy of the holder's volume cannot join its epoch", async () => {
    const { receiver, target } = rig();
    const holder = worker(t.dir, "holder", receiver, target, new ManualClock(0));
    await holder.mgr.start();
    const copy = worker(t.dir, "copy", receiver, target, new ManualClock(0), undefined, { epoch: 1, seq: storeSeq(holder.db) + 5 });
    expect(await code(copy.mgr.renew())).toBe("not_started");
    expect(await code(copy.mgr.guardDestructive())).toBe("not_started");
    expect(copy.alerts.map((x) => x.code)).toContain("not_started");
    expect(await code(() => copy.mgr.guardAct())).toBe("lease_expired");
  });
});

describe("alerts on a missing receiver record and an unreadable fence (D5 (f), (m))", () => {
  it("a no_record answer to a renewal raises an alert and extends nothing", async () => {
    const { receiver, target } = rig();
    const a = worker(t.dir, "a", receiver, target, new ManualClock(0));
    await a.mgr.start();
    receiver.tamper = () => ({ ok: false, reason: "no_record" });
    expect((await a.mgr.renew()).ok).toBe(false);
    expect(a.alerts.map((x) => x.code)).toContain("receiver_record_missing");
  });
  it("an unreadable fence raises an alert", async () => {
    const { receiver, target } = rig();
    const a = worker(t.dir, "a", receiver, target, new ManualClock(0));
    await a.mgr.start();
    target.exists = () => { throw new Error("storage down"); };
    await a.mgr.renew();
    expect(a.alerts.map((x) => x.code)).toContain("epoch_fence_unreadable");
  });
});

describe("a claim writes its epoch and audit row in one transaction", () => {
  it("when the audit row cannot be written, the stored epoch is not set either", async () => {
    const { receiver, target } = rig();
    const a = worker(t.dir, "a", receiver, target, new ManualClock(0));
    a.db.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON audit_log WHEN NEW.kind = 'epoch_claim' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(await code(a.mgr.start())).toBe("other");
    expect(a.db.prepare("SELECT count(*) AS n FROM meta WHERE k = 'lease_epoch'").get()!.n).toBe(0);
    expect(a.mgr.currentEpoch).toBe(0);
    expect(await code(a.mgr.renew())).toBe("not_started");
  });
});

describe("test-only reference receiver stays out of the worker's source", () => {
  it("no file under worker-service/src imports receiver-ref", () => {
    for (const f of readdirSync("worker-service/src", { recursive: true }).map(String).filter((n) => n.endsWith(".ts"))) {
      expect(readFileSync(join("worker-service/src", f), "utf8")).not.toMatch(/receiver-ref/);
    }
  });
});

describe("a stored epoch that is not a number refuses (PR 69 review, finding 1; Delta 2026-12-19 (b) S3)", () => {
  it("storedEpoch reads 0 when unset and the integer when set", () => {
    const db = openStore(join(t.dir, "e.sqlite"));
    expect(storedEpoch(db)).toBe(0);
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('lease_epoch', ?)").run("7");
    expect(storedEpoch(db)).toBe(7);
  });

  for (const bad of ["x", "", "-1", "1.5", "01", " 3", "3 ", "1e3", "NaN", "Infinity", "9007199254740993"]) {
    it(`refuses ${JSON.stringify(bad)}, so no manager is built and no epoch compare is skipped`, () => {
      const db = openStore(join(t.dir, "e.sqlite"));
      db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('lease_epoch', ?)").run(bad);
      expect(() => storedEpoch(db)).toThrow(LeaseError);
      try { storedEpoch(db); } catch (e) { expect((e as LeaseError).code).toBe("epoch_unreadable"); }
      const receiver = new ReferenceReceiver(new ManualClock(), { leaseS: FIX.leaseS, marginS: FIX.marginS });
      expect(() => new LeaseManager({ db, receiver, target: localTarget(t.dir), clock: new ManualClock(),
        constants: { leaseS: FIX.leaseS, ackS: FIX.ackS }, alert: () => {} })).toThrow(/not a non-negative integer/);
    });
  }
});

describe("every failed renewal alerts and does not stop (PR 69 review, finding 3; failure (j))", () => {
  const cases: [string, (r: WrappedReceiver) => void, string, string][] = [
    ["the receiver is down", (r) => { r.down = true; }, "receiver_unreachable", "receiver_unreachable"],
    ["the receiver is behind this epoch", (r) => { r.tamper = () => ({ ok: false, reason: "bad_epoch" }); }, "bad_epoch", "receiver_epoch_behind"],
    ["the receiver refuses for another reason", (r) => { r.tamper = () => ({ ok: false, reason: "seq_not_above" }); }, "seq_not_above", "receiver_renew_refused"],
    ["the answer names another epoch", (r) => { r.tamper = (a) => ({ ...a, epoch: 99 }); }, "bad_answer", "receiver_bad_answer"],
    ["the answer has no valid grant", (r) => { r.tamper = (a) => ({ ...a, lease_granted_s: 0 }); }, "bad_answer", "receiver_bad_answer"],
  ];
  for (const [name, breakIt, reason, alert] of cases) {
    it(`${name}: reason ${reason}, alert ${alert}, lease not extended`, async () => {
      const { receiver, target } = rig();
      const ca = new ManualClock(0);
      const a = worker(t.dir, "a", receiver, target, ca);
      await a.mgr.start();
      const before = a.alerts.length;
      breakIt(receiver);
      ca.advance(5);
      expect(await a.mgr.renew()).toEqual({ ok: false, reason });
      expect(a.alerts.slice(before).map((x) => x.code)).toEqual([alert]);
      expect(a.mgr.stopped).toBeNull();
      ca.advance(FIX.leaseS);
      expect(await code(() => a.mgr.guardAct())).toBe("lease_expired"); // fails closed: the lease ran down
    });
  }
});
