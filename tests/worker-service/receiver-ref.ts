// TEST REFERENCE ONLY (lives under tests/, never imported by worker-service/src). This in-memory receiver implements the receiver rules of ADR-0165 D5d so the worker's lease
// manager can be tested against them. It is NOT the Console implementation (slice 2b: durable store with atomic
// compare-and-set across Netlify instances, signed requests). It has its own clock and compares no wall clocks.

import type { Clock } from "../../worker-service/src/clock";
import type { Answer, Receiver, ReceiverRecord } from "../../worker-service/src/lease";

export class ReferenceReceiver implements Receiver {
  private rec: { epoch: number; seq: number; expiresAtS: number } | null = { epoch: 0, seq: 0, expiresAtS: -Infinity };
  private lostAtS = 0;

  constructor(private readonly clock: Clock, private readonly k: { leaseS: number; marginS: number }) {}

  /** Simulate losing the durable record (D5 failure (f)). */
  lose(): void { this.rec = null; this.lostAtS = this.clock.nowS(); }

  async read(): Promise<ReceiverRecord | null> {
    if (!this.rec) return null;
    return { epoch: this.rec.epoch, seq: this.rec.seq };
  }

  async renew(epoch: number, seq: number): Promise<Answer> {
    if (!this.rec) return { ok: false, reason: "no_record" };
    if (epoch < this.rec.epoch) return { ok: false, reason: "lower_epoch" };
    if (epoch > this.rec.epoch) return { ok: false, reason: "bad_epoch" };
    if (seq <= this.rec.seq) return { ok: false, reason: "seq_not_above" };
    this.rec = { epoch, seq, expiresAtS: this.clock.nowS() + this.k.leaseS }; // receive time + granted
    return { ok: true, epoch, lease_granted_s: this.k.leaseS };
  }

  async claim(epoch: number, seq: number): Promise<Answer> {
    const now = this.clock.nowS();
    if (!this.rec) {
      // Lost record: the old holder's expiry is unknown, so assume a renewal landed just before the loss.
      if (epoch < 1 || now <= this.lostAtS + this.k.leaseS + this.k.marginS) return { ok: false, reason: "not_expired" };
    } else {
      if (epoch !== this.rec.epoch + 1) return { ok: false, reason: epoch <= this.rec.epoch ? "lower_epoch" : "bad_epoch" };
      if (now <= this.rec.expiresAtS + this.k.marginS) return { ok: false, reason: "not_expired" };
    }
    this.rec = { epoch, seq, expiresAtS: now + this.k.leaseS };
    return { ok: true, epoch, lease_granted_s: this.k.leaseS };
  }
}
