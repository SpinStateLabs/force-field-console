// The worker's image-eligibility gate (C-W4-17). Applied before `provision` and `upgrade` (ADR-0166 D2): every image
// is refused unless the highest verified, fresh release index lists its digest as eligible and every rule below holds.
// Order, each step refusing with its ADR test name:
//   no verifier source (elig-no-w7b); clock check (elig-clock-unset, ADR-0182 R6); digest, not tag (elig-tag);
//   store read (elig-pin-store-unreadable); policy (elig-policy-absent); image floor_ceiling (elig-floor-ceiling-unset);
//   verify each envelope, decide on the highest (key epoch, seq) only (D1, D2); K4 floor tests on that verified index;
//   pin tests (elig-seq-replay, elig-seq-fork, elig-floor-rollback; elig-pin-restore-below-audit while the pin is lost);
//   freshness (elig-ttl-unset, elig-future-issued, elig-ttl-too-long, elig-expired); then, durably, the withdrawn set
//   grows and only after it the pin advances (ADR-0184 Amendment 1 (v)); then the entry (D4, ADR-0166 D2), the estate's
//   private addresses (elig-flycast) and, for an upgrade, the D6 rollback rule.
// Not wired into main.ts: nothing in the worker deploys images yet (README "Eligibility").
import { appendAudit, verifyAudit } from "../audit";
import type { DatabaseSync } from "../db";
import { isObject, parseStrict, type Json } from "./json";
import { PinUnreadable } from "./pin";
import { parsePolicy, type TrustPolicy } from "./policy";
import { checkBound, rollbackRule } from "./rollback";
import {
  EligibilityError, pass, refuse,
  type Alert, type Code, type Decision, type DeploySuppliedPin, type EstateFacts, type ImageFacts, type ImageRequest,
  type ImageTrust, type IndexEntry, type IndexSource, type Pair, type PinRecord, type PinStore, type ReleaseIndex,
  type Result, type VerifiedIndex,
} from "./types";
import { DIGEST_RE, verifyIndex } from "./verify";

export interface GateOptions {
  db: DatabaseSync;
  pinStore: PinStore;
  /** The release-index store. Absent: ADR-W7-b's verifier has nothing to read, every image is refused (elig-no-w7b). */
  source?: IndexSource;
  trust: ImageTrust;
  clock: { now(): Date };
  /** The R6 clock check. Absent or false: every image is refused (elig-clock-unset). Its form is an open value. */
  clockCheck?: () => boolean;
  images?: ImageFacts;
  estates?: EstateFacts;
  alert: (a: Alert) => void;
  deploySupplied?: DeploySuppliedPin;
}

interface AuditPins { floor: number | null; pair: Pair | null; hash: string | null; withdrawn: Set<string> }

export const cmpPair = (a: Pair, b: Pair): number => a.epoch - b.epoch || a.seq - b.seq;
const REF_RE = /^(?:[a-z0-9][a-z0-9._/:-]*@)?(sha256:[0-9a-f]{64})$/;

/** Every digest a verified index shows withdrawn: `withdrawn` entries and `withdrawn_digests`. */
export const withdrawnOf = (ix: ReleaseIndex): string[] =>
  [...new Set([...ix.entries.filter((e) => e.state === "withdrawn").map((e) => e.digest), ...ix.withdrawn_digests])].sort();

/** Read the pin values the audit log holds (ADR-0182 D2: the audit records each index's pair, hash and floor). */
function readAuditPins(db: DatabaseSync): AuditPins {
  const out: AuditPins = { floor: null, pair: null, hash: null, withdrawn: new Set() };
  try {
    verifyAudit(db);
    const rows = db.prepare("SELECT kind, body FROM audit_log WHERE kind IN ('elig_pin', 'elig_withdrawn_seen') ORDER BY seq").all();
    for (const r of rows) {
      const b = parseStrict(String(r.body));
      if (!isObject(b)) throw new Error("audit body");
      if (r.kind === "elig_pin") {
        const { floor, epoch, seq, payload_hash: h } = b as Record<string, Json>;
        if (typeof floor !== "number" || typeof epoch !== "number" || typeof seq !== "number" || typeof h !== "string") throw new Error("audit pin");
        out.floor = Math.max(out.floor ?? 0, floor);
        if (!out.pair || cmpPair({ epoch, seq }, out.pair) > 0) { out.pair = { epoch, seq }; out.hash = h; }
      } else {
        const ds = b.digests;
        if (!Array.isArray(ds) || !ds.every((x) => typeof x === "string" && DIGEST_RE.test(x))) throw new Error("audit withdrawn");
        for (const x of ds) out.withdrawn.add(x as string);
      }
    }
  } catch (e) {
    throw new EligibilityError("elig-pin-audit-unreadable", `audit log cannot be read: ${e instanceof Error ? e.message : "error"}`);
  }
  return out;
}

/** Any exception inside a decision (store, audit or alert sink) is a refusal (fail closed). */
const internal = (e: unknown): Result<VerifiedIndex> =>
  refuse("elig-internal-error", `decision failed: ${e instanceof Error ? e.message : "error"}`);

/**
 * Verify every envelope; the highest verified pair; a fork if any two verified payloads share a pair with different
 * hashes (independent of the order the store lists them in); the first refusal for an all-invalid store.
 */
function scan(items: Uint8Array[], policy: TrustPolicy):
  { top: VerifiedIndex | null; firstRefusal: Result<VerifiedIndex> | null; fork: VerifiedIndex | null } {
  let top: VerifiedIndex | null = null;
  let firstRefusal: Result<VerifiedIndex> | null = null;
  let fork: VerifiedIndex | null = null;
  const byPair = new Map<string, string>();
  for (const it of items) {
    const v = verifyIndex(it, policy);
    if (!v.ok) { firstRefusal ??= v; continue; }
    const key = `${v.value.pair.epoch}:${v.value.pair.seq}`;
    const seen = byPair.get(key);
    if (seen !== undefined && seen !== v.value.payloadHash) fork ??= v.value;
    byPair.set(key, v.value.payloadHash);
    if (!top || cmpPair(v.value.pair, top.pair) > 0) top = v.value;
  }
  return { top, firstRefusal, fork };
}

export class EligibilityGate {
  private readonly pinStore: PinStore;
  private opened = false;
  private file: PinRecord | null = null;
  private audit: AuditPins = { floor: null, pair: null, hash: null, withdrawn: new Set() };
  /** The pin record is absent while the audit log holds a value: the next accepted index is a restore (A8). */
  private lost = false;

  constructor(private readonly o: GateOptions) { this.pinStore = o.pinStore; }

  /** The effective A8 values: the higher of the pin record and the audit log, and the union of their withdrawn sets. */
  pinned(): PinRecord {
    const f = this.file, a = this.audit;
    const filePair = f && f.epoch !== null && f.seq !== null ? { epoch: f.epoch, seq: f.seq } : null;
    let pair = filePair, hash = f?.payload_hash ?? null;
    if (a.pair && (!pair || cmpPair(a.pair, pair) >= 0)) { pair = a.pair; hash = a.hash; }
    const floors = [f?.floor ?? null, a.floor].filter((x): x is number => x !== null);
    return {
      floor: floors.length ? Math.max(...floors) : null,
      epoch: pair?.epoch ?? null, seq: pair?.seq ?? null, payload_hash: pair ? hash : null,
      withdrawn: [...new Set([...(f?.withdrawn ?? []), ...a.withdrawn])].sort(),
    };
  }

  /** Start checks (ADR-0166 A8): unreadable audit, pin record or store refuses start; a supplied pin must match. */
  async open(): Promise<void> {
    this.audit = readAuditPins(this.o.db);
    try { this.file = this.pinStore.read(); } catch (e) {
      throw new EligibilityError("elig-pin-record-unreadable", e instanceof PinUnreadable ? e.message : "pin record cannot be read");
    }
    this.lost = this.file === null && (this.audit.pair !== null || this.audit.floor !== null || this.audit.withdrawn.size > 0);
    const items = this.o.source ? await this.readStore() : [];
    if (items === null) throw new EligibilityError("elig-pin-store-unreadable", "release-index store cannot be read");
    const dep = this.o.deploySupplied;
    if (dep && (dep.floor !== undefined || dep.epoch !== undefined || dep.seq !== undefined || dep.withdrawn !== undefined)) {
      const top = this.highest(items); // a fork in the store refuses start here (elig-seq-fork)
      if (!top) throw new EligibilityError("elig-pin-empty-store", "a deployment-supplied pin value with an empty store");
      const w = withdrawnOf(top.index);
      const differs =
        (dep.floor !== undefined && dep.floor !== top.index.floor) ||
        ((dep.epoch !== undefined || dep.seq !== undefined) && (dep.epoch !== top.pair.epoch || dep.seq !== top.pair.seq)) ||
        (dep.withdrawn !== undefined && [...new Set(dep.withdrawn)].sort().join() !== w.join());
      if (differs) throw new EligibilityError("elig-pin-deploy-lowered", "the deployment-supplied pin differs from the store's maximum");
    }
    this.opened = true;
    if (this.o.source) await this.refresh(items); // a refused index leaves the worker unpinned or where it was
  }

  /** Decide one provision or upgrade. Every decision, pass or refusal, is audited. */
  async decide(req: ImageRequest): Promise<Decision> {
    let r: Result<VerifiedIndex>;
    try { r = await this.evaluate(req); } catch (e) { r = internal(e); }
    return this.record(req.action, req.estate, req.image, r);
  }

  /** ADR-0182 D6: the highest eligible target the estate may move to, or `elig-no-safe-target` (the estate stays on L). */
  async selectTarget(estate: string): Promise<Decision> {
    try { return await this.selectTargetInner(estate); } catch (e) { return this.record("upgrade", estate, "", internal(e)); }
  }

  private async selectTargetInner(estate: string): Promise<Decision> {
    const pre = await this.prepare();
    if (!pre.ok) return this.record("upgrade", estate, "", pre);
    let live: string | null = null;
    try { live = (await this.o.estates?.liveImage(estate)) ?? null; } catch { live = null; }
    const candidates = pre.value.index.entries.filter((e) => e.state === "eligible" && e.digest !== live)
      .sort((a, b) => b.release_seq - a.release_seq);
    for (const c of candidates) {
      const r = await this.evaluate({ action: "upgrade", estate, image: c.digest });
      if (r.ok) return this.record("upgrade", estate, c.digest, r);
    }
    return this.record("upgrade", estate, "", refuse("elig-no-safe-target", "no eligible target passes the D6 rules"));
  }

  private record(action: string, estate: string, image: string, r: Result<VerifiedIndex>): Decision {
    const pair = r.ok ? r.value.pair : undefined;
    const code: Code = r.ok ? "elig-pass" : r.code;
    const detail = r.ok ? "eligible" : r.detail;
    const digest = REF_RE.exec(image)?.[1];
    const row = { action, estate, image: digest ?? "(not a digest)", code, epoch: pair?.epoch ?? null, seq: pair?.seq ?? null };
    try {
      appendAudit(this.o.db, "elig_decision", row);
    } catch {
      // Best effort: a pass that cannot be audited is refused; a refusal stands whether or not its row was written.
      if (r.ok) return { ok: false, code: "elig-internal-error", detail: "the decision could not be audited", digest };
    }
    return { ok: r.ok, code, detail, digest, pair };
  }

  private async readStore(): Promise<Uint8Array[] | null> {
    try { return await this.o.source!.read(); } catch { return null; }
  }

  /** The highest-pair verified index in `items`, or null. Unverified envelopes are ignored (elig-floor-unsigned-ignored). */
  private highest(items: Uint8Array[]): VerifiedIndex | null {
    const pol = parsePolicy(this.o.trust.policy);
    if (!pol.ok) return null;
    const s = scan(items, pol.value);
    if (s.fork) throw new EligibilityError("elig-seq-fork", "two verified indexes in the store share a pair with different payloads");
    return s.top;
  }

  /** Preconditions shared by every decision, then a fresh read of the store and the pin step. */
  private async prepare(): Promise<Result<VerifiedIndex>> {
    if (!this.opened) return refuse("elig-not-open", "the gate has not passed its start checks");
    if (!this.o.source) return refuse("elig-no-w7b", "no release-index verifier source is configured");
    const items = await this.readStore();
    if (items === null) return refuse("elig-pin-store-unreadable", "release-index store cannot be read");
    return this.refresh(items);
  }

  /**
   * Verify, apply K4 and the pin rules to the highest verified index, grow the withdrawn set and advance the pin, then
   * apply the clock and freshness rules. ADR-0182 D2: the pin advances to every verified index read ("an expired or
   * absent index is an empty store for eligibility only, never for pinning"); only K4 and the pair and floor rules
   * stop a verified index from pinning. The clock and freshness gate eligibility only.
   */
  private async refresh(items: Uint8Array[]): Promise<Result<VerifiedIndex>> {
    const pol = parsePolicy(this.o.trust.policy);
    if (!pol.ok) return pol;
    const policy = pol.value;
    const ceiling = this.o.trust.floorCeiling;
    if (ceiling === null || !Number.isSafeInteger(ceiling)) {
      return refuse("elig-floor-ceiling-unset", "the worker image carries no floor_ceiling");
    }
    const { top, firstRefusal, fork } = scan(items, policy);
    if (fork) {
      const at = { payload_hash: fork.payloadHash, epoch: fork.pair.epoch, seq: fork.pair.seq };
      this.o.alert({ code: "elig-seq-fork", ...at, detail: "two verified indexes in the store share a pair with different payloads" });
      return refuse("elig-seq-fork", "two verified indexes in the store share a pair with different payloads");
    }
    if (!top) return firstRefusal ?? refuse("elig-no-record", "the release-index store is empty");
    const ix = top.index;
    const at = { payload_hash: top.payloadHash, epoch: top.pair.epoch, seq: top.pair.seq };

    // ADR-0184 K4, on the verified index only, before any pin moves.
    if (ix.floor > ceiling) {
      this.o.alert({ code: "elig-floor-above-image", ...at, detail: `floor ${ix.floor} above ceiling ${ceiling}` });
      return refuse("elig-floor-above-image", `index floor ${ix.floor} is above this image's floor_ceiling ${ceiling}`);
    }
    const eff = this.pinned();
    if (eff.floor === null || ix.floor > eff.floor) {
      const targets = ix.entries.filter((e) => e.state === "canary" || e.state === "eligible").map((e) => e.floor_version);
      if (targets.length === 0 || ix.floor > Math.max(...targets)) {
        this.o.alert({ code: "elig-floor-no-target", ...at, detail: `floor ${ix.floor} has no canary or eligible entry` });
        return refuse("elig-floor-no-target", `index floor ${ix.floor} is above the pin and every canary or eligible entry`);
      }
    }

    // ADR-0182 D2 pin; while the pin record is lost, the audit maximum is the bound (A8 restore).
    const below = (c: Code, why: string) => refuse(this.lost ? "elig-pin-restore-below-audit" : c, why);
    if (eff.epoch !== null && eff.seq !== null) {
      const c = cmpPair(top.pair, { epoch: eff.epoch, seq: eff.seq });
      if (c < 0) return below("elig-seq-replay", `index pair (${top.pair.epoch}, ${top.pair.seq}) is below the pin`);
      if (c === 0 && top.payloadHash !== eff.payload_hash) {
        this.o.alert({ code: "elig-seq-fork", ...at, detail: "pinned pair with a different payload hash" });
        return refuse("elig-seq-fork", "the pinned pair carries a different payload");
      }
    }
    if (eff.floor !== null && ix.floor < eff.floor) return below("elig-floor-rollback", `index floor ${ix.floor} is below the pinned floor`);

    // Durable advance: the withdrawn set first (Amendment 1 (v)), then the pin. Each audited before its file write.
    const w = withdrawnOf(ix);
    const fresh = w.filter((x) => !eff.withdrawn.includes(x));
    const base: PinRecord = this.file ?? { floor: null, epoch: null, seq: null, payload_hash: null, withdrawn: [] };
    let withdrawn = [...new Set([...eff.withdrawn, ...w])].sort();
    if (fresh.length) {
      appendAudit(this.o.db, "elig_withdrawn_seen", { digests: fresh, ...at });
      fresh.forEach((x) => this.audit.withdrawn.add(x));
      this.pinStore.write({ ...base, withdrawn });
      this.file = { ...base, withdrawn };
    }
    withdrawn = this.pinned().withdrawn;
    const next: PinRecord = { floor: Math.max(ix.floor, eff.floor ?? 0), epoch: top.pair.epoch, seq: top.pair.seq, payload_hash: top.payloadHash, withdrawn };
    if (!this.audit.pair || cmpPair(top.pair, this.audit.pair) > 0 || ix.floor > (this.audit.floor ?? -1)) {
      appendAudit(this.o.db, "elig_pin", { floor: next.floor, ...at });
      this.audit.floor = Math.max(this.audit.floor ?? 0, next.floor!);
      if (!this.audit.pair || cmpPair(top.pair, this.audit.pair) > 0) { this.audit.pair = top.pair; this.audit.hash = top.payloadHash; }
    }
    if (JSON.stringify(this.file) !== JSON.stringify(next)) {
      this.pinStore.write(next);
      this.file = next;
    }
    if (this.lost) {
      this.lost = false;
      this.o.alert({ code: "elig-pin-restored", ...at, detail: "pin restored from the store at or above the audit maximum" });
    }

    // Eligibility only, after the durable advance. R6: no decision on an unchecked clock (elig-clock-unset).
    if (!this.o.clockCheck || this.o.clockCheck() !== true) return refuse("elig-clock-unset", "the worker clock check is unset or failing");
    // ADR-0182 D2 freshness (:71). An expired highest index is an empty store for eligibility; the refusal keeps the
    // test name `elig-expired` (ADR-0182 :71 first sentence; ADR-0166 :375), and no lower seq is used instead.
    if (policy.skewS === null) return refuse("elig-clock-unset", "the policy sets no skew");
    if (policy.maxTtlS === null || policy.reissueIntervalS === null) return refuse("elig-ttl-unset", "max_ttl or the re-issue interval is unset");
    const now = this.o.clock.now().getTime();
    const issued = Date.parse(ix.issued_at), expires = Date.parse(ix.expires);
    if (issued > now + policy.skewS * 1000) return refuse("elig-future-issued", "issued_at is beyond the clock plus skew");
    if (expires - issued > policy.maxTtlS * 1000) return refuse("elig-ttl-too-long", "expires - issued_at is above max_ttl");
    if (expires <= issued || now >= expires) return refuse("elig-expired", "the highest verified index has expired");
    return pass(top);
  }

  private async evaluate(req: ImageRequest): Promise<Result<VerifiedIndex>> {
    const pre = await this.prepare();
    if (!pre.ok) return pre;
    const m = REF_RE.exec(req.image);
    if (!m) return refuse("elig-tag", "the image is not given by digest");
    const digest = m[1]!;
    const ix = pre.value.index;
    const eff = this.pinned();
    const e = ix.entries.find((x) => x.digest === digest);
    if (e?.state === "withdrawn") return refuse("elig-withdrawn", "the entry is withdrawn");
    if (eff.withdrawn.includes(digest)) return refuse("elig-withdrawn-pinned", "the digest is in the worker's withdrawn set");
    if (!e) return refuse("elig-no-record", "the digest is not in the verified index");
    const d4 = await this.checkEntry(e, ix.entries, eff);
    if (!d4.ok) return d4;
    const flycast = await this.checkFlycast(req.estate);
    if (!flycast.ok) return flycast;
    if (req.action === "upgrade") {
      let live: string | null | "unreadable";
      try { live = this.o.estates ? await this.o.estates.liveImage(req.estate) : "unreadable"; } catch { live = "unreadable"; }
      const d6 = rollbackRule(e, live, ix.entries);
      if (!d6.ok) return d6;
    }
    return pre;
  }

  /** ADR-0182 D4 / ADR-0166 D2 entry rules. */
  private async checkEntry(e: IndexEntry, entries: IndexEntry[], eff: PinRecord): Promise<Result<null>> {
    if (e.stage !== "F") return refuse("elig-stage", `stage ${e.stage} is not F`);
    if (e.case !== "A" && e.case !== "B") return refuse("elig-case-unknown", `case ${e.case} is not A or B`);
    let label: { stage: string; case: string } | null = null;
    try { label = (await this.o.images?.label(e.digest)) ?? null; } catch { label = null; }
    if (!label || label.stage !== e.stage || label.case !== e.case) return refuse("elig-label-mismatch", "the label read by digest does not match the entry");
    if (e.state !== "eligible") return refuse("elig-state-not-eligible", `state is ${e.state}`);
    if (eff.floor === null || e.floor_version < eff.floor) return refuse("elig-floor-rollback", "floor_version is below the pinned floor");
    const b = checkBound(e, entries);
    if (!b.ok) return b;
    return pass(null);
  }

  /** ADR-0166 D6 `elig-flycast`: no private address may be allocated to the estate; unreadable refuses. */
  private async checkFlycast(estate: string): Promise<Result<null>> {
    let n: number;
    try { n = this.o.estates ? await this.o.estates.privateAddressCount(estate) : NaN; } catch { n = NaN; }
    if (!(n === 0)) return refuse("elig-flycast", "a private address is allocated, or the count cannot be read");
    return pass(null);
  }
}
