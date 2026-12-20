// Writer fencing, worker side (ADR-0165 D5d, failures (d)-(f), (h), (l), (m)). The manager holds the lease, counts it on
// the suspend-counting clock from the moment a successful renewal was SENT, and refuses outside-effect acts without
// it. The Receiver interface is what slice 2b implements over HTTP (JWS-signed); here it is only the shape.
// A renewal carries (epoch, sequence) and the store sequence is the audit head, so each renewal first appends a
// `lease_renew` audit row: that is how a renewal's sequence rises above the last (choice, flagged in the README).

import type { DatabaseSync } from "./db";
import { appendAudit } from "./audit";
import { backupKey, backupPrefix, type BackupTarget } from "./backup";
import type { Clock } from "./clock";
import type { FencingConstants } from "./constants";
import { storeSeq } from "./store";

export type Refusal = "superseded" | "lower_epoch" | "seq_not_above" | "not_expired" | "no_record" | "bad_epoch" | "unavailable";
export type Answer = { ok: true; epoch: number; lease_granted_s?: unknown } | { ok: false; reason: Refusal };
export interface ReceiverRecord { epoch: number; seq: number }

export interface Receiver {
  /** The record, or null when the receiver has lost it. Rejects when the receiver cannot be reached. */
  read(): Promise<ReceiverRecord | null>;
  claim(epoch: number, seq: number): Promise<Answer>;
  renew(epoch: number, seq: number): Promise<Answer>;
}

export interface Alert { code: string; message: string }
export type AlertSink = (alert: Alert) => void;

export interface RestoreJob { objectKey: string; epoch: number; seq: number; jobId: string }

export class LeaseError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface RenewResult { ok: boolean; sentAtS?: number; ackedAtS?: number; reason?: string }

const EPOCH_META = "lease_epoch";

/** The epoch this store last claimed; 0 when it never claimed one. A stored value that is not a canonical
 *  non-negative safe integer refuses (`epoch_unreadable`): every epoch compare (S2, S3) must see a number, and a
 *  NaN would make both of re-seed's checks false and let it through (PR 69 review, finding 1). */
export function storedEpoch(db: DatabaseSync): number {
  const row = db.prepare("SELECT v FROM meta WHERE k = ?").get(EPOCH_META);
  if (!row) return 0;
  const v = String(row.v);
  const n = Number(v);
  if (!/^(0|[1-9][0-9]*)$/.test(v) || !Number.isSafeInteger(n)) {
    throw new LeaseError("epoch_unreadable", `stored lease epoch is not a non-negative integer: ${JSON.stringify(v)}`);
  }
  return n;
}

function grantedS(a: { lease_granted_s?: unknown }): number | null {
  const g = a.lease_granted_s;
  return typeof g === "number" && Number.isSafeInteger(g) && g > 0 ? g : null;
}

export class LeaseManager {
  private epoch: number;
  private expiresAtS: number | null = null;
  private stopReason: string | null = null;
  private claimedHere = false; // true once this manager has claimed an epoch in this process

  constructor(private readonly o: {
    db: DatabaseSync; receiver: Receiver; target: BackupTarget; clock: Clock; constants: FencingConstants; alert: AlertSink;
  }) {
    this.epoch = storedEpoch(o.db);
  }

  get stopped(): string | null { return this.stopReason; }
  get currentEpoch(): number { return this.epoch; }

  private raise(code: string, message: string): void { this.o.alert({ code, message }); }
  private stop(code: string, message: string): LeaseError {
    this.stopReason = code;
    this.expiresAtS = null;
    this.raise(code, message);
    return new LeaseError(code, message);
  }
  private refuse(code: string, message: string): LeaseError {
    this.raise(code, message);
    return new LeaseError(code, message);
  }

  /** The lease ends at the send time of the successful request plus min(WORKER_LEASE_S, lease_granted_s). */
  private setLease(sentAtS: number, granted: number): void {
    this.expiresAtS = sentAtS + Math.min(this.o.constants.leaseS, granted);
  }

  /** Before any act with an outside effect (Fly call, mint, rotation, credential delivery, destruction, backup write). */
  guardAct(): void {
    if (this.stopReason) throw new LeaseError("stopped", `acting is stopped: ${this.stopReason}`);
    if (this.expiresAtS === null || this.o.clock.nowS() >= this.expiresAtS) throw new LeaseError("lease_expired", "the lease is not live");
  }

  /** Before an act that deletes or irreversibly replaces state outside the worker: a renewal sent now and acknowledged
   *  within DESTRUCTIVE_ACK_S of sending, else the act is not made (retried at the next renewal). */
  async guardDestructive(): Promise<void> {
    const r = await this.renew();
    if (!r.ok || r.sentAtS === undefined || r.ackedAtS === undefined) throw new LeaseError("no_ack", "no acknowledged renewal: act not made");
    if (r.ackedAtS - r.sentAtS > this.o.constants.ackS) throw new LeaseError("ack_late", "renewal acknowledged too late: act not made");
    this.guardAct();
  }

  /** A renewal is only ever sent by a manager that claimed its epoch here: a volume copy that skips start() cannot
   *  renew the holder's epoch. */
  private needClaimed(): void {
    if (!this.claimedHere) throw this.refuse("not_started", "no epoch has been claimed by this process: refusing to renew");
  }

  /** One renewal. Never extends the lease on any failure; stops (and throws) when superseded. */
  async renew(): Promise<RenewResult> {
    this.needClaimed();
    if (this.stopReason) throw new LeaseError("stopped", `acting is stopped: ${this.stopReason}`);
    // (m) another worker has claimed past this epoch: send nothing, stop, alert.
    let claimedPast: boolean;
    try {
      claimedPast = this.o.target.exists(`epochs/${this.epoch + 1}`);
    } catch {
      this.raise("epoch_fence_unreadable", "the backup location's epoch fence cannot be read: no renewal sent");
      return { ok: false, reason: "epoch_fence_unreadable" }; // cannot prove the fence: no renewal, the lease runs down
    }
    if (claimedPast) throw this.stop("epoch_superseded_by_fence", `epochs/${this.epoch + 1} exists in the backup location`);
    const seq = appendAudit(this.o.db, "lease_renew", { epoch: this.epoch }).seq;
    const sentAtS = this.o.clock.nowS(); // counted from the send, not the answer
    let ans: Answer;
    try {
      ans = await this.o.receiver.renew(this.epoch, seq);
    } catch {
      // Failure (j): worker and receiver health are fleet alerts. Every failed renewal below fails closed (the
      // lease runs down) and alerts (PR 69 review, finding 3).
      this.raise("receiver_unreachable", "the receiver did not answer a renewal: the lease is not renewed");
      return { ok: false, reason: "receiver_unreachable" };
    }
    const ackedAtS = this.o.clock.nowS();
    if (!ans.ok) {
      if (ans.reason === "superseded" || ans.reason === "lower_epoch") throw this.stop("epoch_superseded", `renewal refused: ${ans.reason}`);
      if (ans.reason === "no_record") this.raise("receiver_record_missing", "the receiver has no record: the lease is not renewed");
      else if (ans.reason === "bad_epoch") this.raise("receiver_epoch_behind", "the receiver is behind this worker's epoch (rolled back or replaced?): the lease is not renewed");
      else this.raise("receiver_renew_refused", `the receiver refused a renewal (${String(ans.reason)}): the lease is not renewed`);
      return { ok: false, reason: ans.reason };
    }
    const g = grantedS(ans);
    if (ans.epoch !== this.epoch || g === null) {
      this.raise("receiver_bad_answer", "the receiver's renewal answer names another epoch or no valid grant: the lease is not renewed");
      return { ok: false, reason: "bad_answer" };
    }
    this.setLease(sentAtS, g);
    return { ok: true, sentAtS, ackedAtS };
  }

  /** Start: read the receiver record, refuse when behind, and take the lease. `restore` only from an explicit
   *  restore job; a lower sequence is never inferred to be a restore. */
  async start(restore?: RestoreJob): Promise<void> {
    let rec: ReceiverRecord | null;
    try {
      rec = await this.o.receiver.read();
    } catch {
      throw this.refuse("receiver_unreachable", "the receiver record cannot be read: refusing to act");
    }
    if (!rec) throw this.refuse("receiver_record_missing", "the receiver record is lost: refusing to act (re-seed is a machine job)");
    if (restore) {
      this.checkRestore(restore);
      if (storeSeq(this.o.db) === restore.seq) { // a retried job (head already seq + 1, our own row) writes no second row
        appendAudit(this.o.db, "restore", { backup_epoch: restore.epoch, backup_seq: restore.seq, backup_key: restore.objectKey, job_id: restore.jobId });
      }
      await this.claim(rec.epoch + 1);
      return;
    }
    // Sequences are compared only within one epoch: the epoch first, then the sequence.
    if (this.epoch !== rec.epoch) throw this.refuse("stale_epoch", "the store's epoch is not the receiver's current epoch");
    if (storeSeq(this.o.db) < rec.seq) throw this.refuse("stale_store", "the store is behind the receiver for the current epoch");
    // Every start claims epoch + 1; the receiver grants it only once the previous lease is past expiry + margin. A start
    // never joins the current epoch, so a copy of the volume cannot share a holder's epoch.
    await this.claim(rec.epoch + 1);
  }

  private checkRestore(r: RestoreJob): void {
    if (!r.jobId || r.objectKey !== backupKey(r.epoch, r.seq)) throw this.refuse("bad_restore_job", "the restore job's key does not match its (epoch, seq)");
    if (!this.o.target.exists(r.objectKey)) throw this.refuse("bad_restore_job", "the restore job's backup object does not exist");
    const head = storeSeq(this.o.db);
    const last = this.o.db.prepare("SELECT kind, body FROM audit_log ORDER BY seq DESC LIMIT 1").get();
    const retried = head === r.seq + 1 && last?.kind === "restore" && (JSON.parse(String(last.body)) as { job_id?: string }).job_id === r.jobId;
    if (head !== r.seq && !retried) throw this.refuse("bad_restore_job", "the store is not at the restore job's sequence");
  }

  /** Re-seed after the receiver lost its record (D5 failure (f)): epoch and sequence come from the backup store, never
   *  from this worker's head. A worker whose own store is below that refuses. Then claims epoch + 1. */
  async reseed(): Promise<void> {
    if (this.stopReason) throw this.refuse("stopped", `acting is stopped: ${this.stopReason}`);
    let rec: ReceiverRecord | null;
    try {
      rec = await this.o.receiver.read();
    } catch {
      throw this.refuse("receiver_unreachable", "the receiver record cannot be read: refusing to act");
    }
    if (rec) throw this.refuse("reseed_not_needed", "the receiver still has its record");
    let n = 0;
    for (const k of this.o.target.list("epochs/")) {
      const m = /^epochs\/([0-9]+)$/.exec(k);
      if (m) n = Math.max(n, Number(m[1]));
    }
    let top = 0;
    const prefix = backupPrefix(n);
    for (const k of this.o.target.list(prefix)) {
      const m = /^([0-9]+)\.sqlite\.enc$/.exec(k.slice(prefix.length));
      if (m) top = Math.max(top, Number(m[1]));
    }
    // The store must be at or past the backup store's (epoch, sequence): a lower epoch is stale whatever its sequence, and
    // the sequence is compared only when the epochs are equal.
    if (this.epoch < n) throw this.refuse("stale_epoch", "the store's epoch is below the backup store's highest epoch");
    if (this.epoch > n) throw this.refuse("epoch_ahead", "the store's epoch is above the backup store's highest epoch");
    if (storeSeq(this.o.db) < top) throw this.refuse("stale_store", "the store is below the backup store's highest sequence");
    await this.claim(n + 1);
  }

  /** Claim epoch `n`: the receiver first (so a refused claim does not burn the epoch object), then the create-only
   *  `epochs/<n>` object. If the object exists another worker holds this epoch: stop. */
  private async claim(n: number): Promise<void> {
    const seq = storeSeq(this.o.db);
    const sentAtS = this.o.clock.nowS();
    let ans: Answer;
    try {
      ans = await this.o.receiver.claim(n, seq);
    } catch {
      throw this.refuse("receiver_unreachable", "the claim could not be sent");
    }
    if (!ans.ok) throw this.refuse("claim_refused", `claim of epoch ${n} refused: ${ans.reason}`);
    const g = grantedS(ans);
    if (ans.epoch !== n || g === null) throw this.refuse("bad_answer", "the claim answer is not valid");
    try {
      this.o.target.put(`epochs/${n}`, Buffer.from(JSON.stringify({ epoch: n })));
    } catch {
      throw this.stop("epoch_fence_taken", `epochs/${n} already exists or cannot be written`);
    }
    // One transaction: the epoch and its audit row are both written or neither.
    this.o.db.exec("BEGIN");
    try {
      this.o.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(EPOCH_META, String(n));
      appendAudit(this.o.db, "epoch_claim", { epoch: n });
      this.o.db.exec("COMMIT");
    } catch (err) {
      this.o.db.exec("ROLLBACK");
      throw err;
    }
    this.epoch = n;
    this.claimedHere = true;
    this.stopReason = null;
    this.setLease(sentAtS, g);
  }
}
