import { describe, expect, it } from "vitest";
import {
  ROWS, STATES, apply, decide, decideEvent, gatewayAnswer, type EstateRecord, type EstateState, type Input,
} from "../../../worker-service/src/lifetime/index.ts";
import { NOW, base, fakePorts, fixture, fromFixture, rec, recordedStopNotice } from "./helpers";

const stoppedBase = (state: EstateState): EstateRecord => base({
  state, stop_reason: state === "running" || state === "provisioning" ? null : "failed_renewal",
  stopped_at: 1_800_500_000, destroy_after: 1_800_500_000 + 7_776_000, notice_stop_sent_at: 1_800_500_000, ...recordedStopNotice(),
  window_record_sequence: state === "export-only" ? 5 : null,
  record: { sequence: 10, issued_at: 1_800_000_000, status: "past_due", expires_at: null },
});

const SCENARIOS: Record<string, Input> = {
  grant: rec("active"), past_due: rec("past_due"), hold: rec("hold"), other: rec("paused"), canceled: rec("canceled"),
  unverified: rec("past_due", { verified: false }), stale: rec("past_due", { sequence: 10 }),
  older: rec("past_due", { issued_at: 1 }), expiredGrant: rec("active", { expires_at: NOW }),
  timer: { type: "timer" }, none: { type: "none" }, provisioned: { type: "provisioned" },
};
const PRE_DESTROY: EstateState[] = ["running", "stopped", "export-only", "resuming", "destroy-eligible", "awaiting-protected-act"];
// Independent hand-written expectation of T3 (rows in scope); null = refuse, no change.
function expected(state: EstateState, s: string): string | null {
  if (state === "export-only" && !["none", "past_due", "canceled", "hold"].includes(s)) return "12a"; // no record row: the window moves on (12a)
  if (s === "none") s = "past_due"; // level-triggered replay of the stored past_due record
  if (s === "canceled") s = "past_due"; // owner ruling on C4 OPEN-2: known non-pay stops like a failed renewal
  if (s === "past_due") return ({ running: "8", "export-only": "8a", resuming: "8b", provisioning: "2b" } as Record<string, string>)[state] ?? null;
  if (s === "hold") return state === "provisioning" ? "2b" : PRE_DESTROY.includes(state) ? "10" : null;
  if (s === "grant") return ["stopped", "destroy-eligible", "awaiting-protected-act"].includes(state) ? "13" : null;
  return null;
}

describe("T15 exhaustive (state x event)", () => {
  for (const state of STATES) for (const [s, input] of Object.entries(SCENARIOS)) {
    it(`${state} x ${s}`, () => {
      const e = stoppedBase(state);
      const d = decide(e, input, NOW);
      expect(d.row).toBe(expected(state, s));
      if (d.row === null) {
        expect({ ...d.next, record: null }).toEqual({ ...e, record: null }); // only the watermark may move
        expect(d.effects).toEqual([]);
        if (["unverified", "stale", "older", "timer", "provisioned"].includes(s)) expect(d.next).toBe(e);
      }
    });
  }
});

describe("rules", () => {
  it("row 9 (reversed payment) is in the table but unreachable from any record status (OPEN-6)", () => {
    const d = decideEvent(base(), "reversed_payment", null, false, NOW);
    expect(d.row).toBe("9"); expect(d.next.stop_reason).toBe("reversed_payment");
    for (const st of ["active", "past_due", "hold", "unpaid", "canceled", "refunded", "x"]) {
      expect(decide(base(), rec(st), NOW).next.stop_reason).not.toBe("reversed_payment");
    }
  });
  it("known non-pay statuses stop like a failed renewal, with the 90-day window (C4 OPEN-2 ruling)", () => {
    for (const st of ["unpaid", "canceled", "incomplete_expired"]) {
      const d = decide(base(), rec(st), NOW);
      expect(d.row).toBe("8");
      expect(d.next).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW, destroy_after: NOW + 7_776_000 });
    }
  });
  it("other statuses: no change, alert naming OPEN-2/OPEN-6, never an out-of-enum reason", () => {
    for (const st of ["incomplete", "paused", "bogus"]) {
      const d = decide(base(), rec(st), NOW);
      expect(d.next.state).toBe("running"); expect(d.next.stop_reason).toBeNull();
      expect(d.alerts[0]).toMatch(/OPEN-2\/OPEN-6/);
    }
  });
  it("unknown or defence-shield profile refuses everything", () => {
    for (const p of ["defence-shield", "", "mystery"]) expect(decide(base({ profile: p }), rec("past_due"), NOW).row).toBeNull();
  });
  it("out of order: lower sequence or older issued_at is no change; late verified removing record still stops", () => {
    expect(decide(base(), rec("past_due", { sequence: 10 }), NOW).next).toEqual(base());
    expect(decide(base(), rec("past_due", { issued_at: 1_799_999_999 }), NOW).next).toEqual(base());
    const late = decide(base(), rec("past_due", { sequence: 99, issued_at: 1_800_000_000, expires_at: 1 }), NOW);
    expect(late.next.state).toBe("stopped"); // removing record never expires
  });
  it("organisation mismatch is refused", () => {
    expect(decide(base(), rec("past_due", { organisation_id: "org-other" }), NOW).row).toBeNull();
  });
  it("failed renewal stops at the first past_due; stop writes (T4, T7)", () => {
    const d = decide(base(), rec("past_due"), NOW);
    expect(d.next).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW, destroy_after: NOW + 7_776_000,
      notice_t14_sent_at: null, notice_t1_sent_at: null, notice_stop_sent_at: null });
    expect(d.effects.map((x) => x.kind)).toEqual(["stopMachine", "addonsDormant", "gatewayAnswer", "requestNotice"]);
  });
  it("past_due never resumes a stopped estate; expired/null-expiry grants never resume", () => {
    expect(decide(stoppedBase("stopped"), rec("past_due"), NOW).next.state).toBe("stopped");
    expect(decide(stoppedBase("stopped"), rec("active", { expires_at: NOW }), NOW).next.state).toBe("stopped");
    expect(decide(stoppedBase("stopped"), rec("active", { expires_at: null }), NOW).next.state).toBe("stopped");
  });
  it("a disputed estate stops within one sweep and clears destroy clock and stamps", async () => {
    const d = decide(base(), rec("hold"), NOW);
    expect(d.next).toMatchObject({ state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null });
    const ports = fakePorts(); const r = await apply(d, ports, NOW);
    expect(r.record.notice_stop_sent_at).toBe(NOW);
  });
  it("row 2b: removing record during provisioning marks it; completion stops, never running", async () => {
    const e = base({ state: "provisioning" });
    const d = decide(e, rec("past_due"), NOW);
    expect(d.next).toMatchObject({ state: "provisioning", pending_stop_reason: "failed_renewal" }); expect(d.effects).toEqual([]);
    const done = decide(d.next, { type: "provisioned" }, NOW + 5);
    expect(done.next).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: NOW + 5, pending_stop_reason: null });
    expect(decide(e, { type: "provisioned" }, NOW).row).toBeNull(); // no pending stop: C-W4-27's ready path, not ours
  });
  it("row 8a: window ends, hold clock and stamps untouched, no new stop notice", async () => {
    const e = stoppedBase("export-only");
    const d = decide(e, rec("past_due", { sequence: 11 }), NOW);
    expect(d.row).toBe("8a");
    expect(d.next).toMatchObject({ state: "stopped", destroy_after: e.destroy_after, stopped_at: e.stopped_at, notice_stop_sent_at: e.notice_stop_sent_at });
    expect(d.effects.some((x) => x.kind === "requestNotice")).toBe(false);
    expect(decide({ ...e, window_record_sequence: null }, rec("past_due"), NOW).row).toBe("12b"); // unknown window: fail closed, ended not started
    expect(decide({ ...e, window_record_sequence: 11 }, rec("past_due"), NOW).row).toBe("12a"); // the stopping record never ends a window
  });
  it("row 8b: resume aborted by removing record, new clock", () => {
    const d = decide(stoppedBase("resuming"), rec("past_due"), NOW);
    expect(d.next).toMatchObject({ state: "stopped", stopped_at: NOW, destroy_after: NOW + 7_776_000, notice_stop_sent_at: null });
  });
  it("restored store refuses until fresh pull", () => {
    const e = stoppedBase("stopped");
    expect(decide(e, rec("active"), NOW, { storeRestored: true }).next).toBe(e);
    expect(decide(base(), rec("past_due"), NOW, { storeRestored: true }).next.state).toBe("running");
    expect(decide(base(), rec("past_due"), NOW, { storeRestored: true, freshPullDone: true }).next.state).toBe("stopped");
  });
  it("gateway text", () => {
    expect(gatewayAnswer(stoppedBase("stopped"))).toBe("stopped, failed_renewal");
    expect(gatewayAnswer(stoppedBase("export-only"))).toBe("stopped, failed_renewal");
    expect(gatewayAnswer(stoppedBase("resuming"))).toBe("stopped, failed_renewal");
    expect(gatewayAnswer(base())).toBeNull();
  });
});

describe("apply (executor)", () => {
  it("level-triggered: same input twice, and a sweep with no new record, send one stop notice", async () => {
    const ports = fakePorts();
    const r1 = await apply(decide(base(), rec("past_due"), NOW), ports, NOW);
    expect(r1.record.notice_stop_sent_at).toBe(NOW);
    const calls = ports.calls.length;
    const r2 = await apply(decide(r1.record, rec("past_due"), NOW + 60), ports, NOW + 60); // stale now
    const r3 = await apply(decide(r2.record, { type: "none" }, NOW + 120), ports, NOW + 120);
    expect(ports.notices).toBe(1);
    expect(ports.calls.slice(calls).filter((c) => c !== "leaseHeld")).toEqual([]);
    expect(r3.record).toEqual(r1.record);
  });
  it("unaccepted notice does not block the stop and is requested again next sweep", async () => {
    const p = fakePorts({ noticeOk: false });
    const r1 = await apply(decide(base(), rec("past_due"), NOW), p, NOW);
    expect(r1.record.state).toBe("stopped"); expect(r1.record.notice_stop_sent_at).toBeNull();
    await apply(decide(r1.record, { type: "none" }, NOW + 60), p, NOW + 60);
    expect(p.notices).toBe(2);
  });
  it("level-triggered: a stop that failed is retried by the stored record on the next sweep", async () => {
    const p = fakePorts({ stopFails: true });
    const e = { ...base(), record: { sequence: 11, issued_at: NOW, status: "past_due", expires_at: null } };
    const r1 = await apply(decide(e, { type: "none" }, NOW), p, NOW);
    expect(r1.applied).toBe(false); expect(r1.record.state).toBe("running"); expect(p.calls).toContain("alert");
    const r2 = await apply(decide(r1.record, { type: "none" }, NOW + 60), fakePorts(), NOW + 60);
    expect(r2.record.state).toBe("stopped");
  });
  it("failed stop call is not persisted as stopped and alerts", async () => {
    const p = fakePorts({ stopFails: true });
    const r = await apply(decide(base(), rec("past_due"), NOW), p, NOW);
    expect(r).toMatchObject({ applied: false }); expect({ ...r.record, record: null }).toEqual({ ...base(), record: null });
    expect(p.calls).toContain("alert");
  });
  it("lease not held: zero port calls beyond the lease check (row 22)", async () => {
    for (const input of [rec("past_due"), rec("hold"), rec("active")]) {
      const p = fakePorts({ lease: false });
      const e = input.type === "record" && input.status === "active" ? stoppedBase("stopped") : base();
      const r = await apply(decide(e, input, NOW), p, NOW);
      expect(p.calls).toEqual(["leaseHeld"]); expect(r).toEqual({ record: e, applied: false });
    }
  });
  it("payment inside the hold restarts the SAME estate, re-mints before ready, no create/destroy port", async () => {
    const e = fromFixture("r-individual-stopped-failed-renewal");
    const d = decide(e, rec("active", { expires_at: 1_804_000_000 }), 1_803_000_000);
    expect(d.next).toMatchObject({ state: "resuming", stopped_at: null, destroy_after: null, notice_t14_sent_at: null, notice_t1_sent_at: null });
    const p = fakePorts(); const r = await apply(d, p, 1_803_000_000);
    expect(p.calls).toEqual(["leaseHeld", "startMachine:normal", "remint", "waitHealthy", "gateway:open:null"]);
    expect(r.record).toMatchObject({ state: "running", estate_id: e.estate_id, host: e.host, stop_reason: null });
    expect(p.calls.join()).not.toMatch(/create|destroy/);
  });
  it("unhealthy resume: back to stopped, same reason and clock, hold set, alert, machine stopped", async () => {
    const e = fromFixture("r-individual-stopped-failed-renewal");
    const p = fakePorts({ healthy: false });
    const r = await apply(decide(e, rec("active", { expires_at: 1_804_000_000 }), 1_803_000_000), p, 1_803_000_000);
    expect(r.record).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: e.stopped_at, destroy_after: e.destroy_after,
      destroy_hold: { reason: "resume failed", set_by: "worker", until: null } });
    expect(p.calls).toEqual(expect.arrayContaining(["stopMachine", "alert"]));
  });
  it("dispute blocks resume; a standing grant does not undo an `expired` stop", () => {
    const disputed = { ...stoppedBase("stopped"), stop_reason: "dispute" as const, dispute_open: true };
    expect(decide(disputed, rec("active"), NOW).next.state).toBe("stopped");
    const expiredStop = { ...stoppedBase("stopped"), stop_reason: "expired" as const, record: { sequence: 10, issued_at: 1, status: "active", expires_at: NOW + 99 } };
    expect(decide(expiredStop, { type: "none" }, NOW).next.state).toBe("stopped");
    expect(decide(expiredStop, rec("active"), NOW).next.state).toBe("resuming"); // a NEW higher record may resume
  });
});

describe("review fixes (PR 70 review at aaf8a40)", () => {
  it("unhealthy resume from destroy-eligible or awaiting-protected-act goes to `stopped` (row 13 failure, T6)", async () => {
    for (const st of ["destroy-eligible", "awaiting-protected-act"] as const) {
      const e = stoppedBase(st);
      const d = decide(e, rec("active"), NOW); expect(d.row).toBe("13");
      const r = await apply(d, fakePorts({ healthy: false }), NOW);
      expect(r.record).toMatchObject({ state: "stopped", stop_reason: "failed_renewal", stopped_at: e.stopped_at,
        destroy_after: e.destroy_after, destroy_hold: { reason: "resume failed", set_by: "worker", until: null } });
    }
  });
  it("a gateway-open failure fails the resume: back to stopped, machine stopped, alert", async () => {
    const e = stoppedBase("stopped"); const p = fakePorts();
    p.setGatewayAnswer = async () => { p.calls.push("gateway"); throw new Error("gw down"); };
    const r = await apply(decide(e, rec("active"), NOW), p, NOW);
    expect(r.record.state).toBe("stopped"); expect(p.calls).toEqual(expect.arrayContaining(["stopMachine", "alert"]));
  });
  it("provisioning: a later non-dispute record never replaces a pending dispute (T12)", () => {
    const e = base({ state: "provisioning", stop_reason: null });
    const d1 = decide(e, rec("hold", { sequence: 11 }), NOW);
    expect(d1.next.pending_stop_reason).toBe("dispute");
    const d2 = decide(d1.next, rec("past_due", { sequence: 12 }), NOW + 1);
    expect(d2.next.pending_stop_reason).toBe("dispute");
    const done = decide(d2.next, { type: "provisioned" }, NOW + 2);
    expect(done.next).toMatchObject({ state: "stopped", stop_reason: "dispute", dispute_open: true, destroy_after: null });
  });
  it("a failed stop keeps the verified removing record, so a sweep with no new record retries it (row 8)", async () => {
    const r1 = await apply(decide(base(), rec("past_due"), NOW), fakePorts({ stopFails: true }), NOW);
    expect(r1.applied).toBe(false); expect(r1.record.state).toBe("running"); expect(r1.record.record?.status).toBe("past_due");
    const r2 = await apply(decide(r1.record, { type: "none" }, NOW + 60), fakePorts(), NOW + 60);
    expect(r2.record).toMatchObject({ state: "stopped", stop_reason: "failed_renewal" });
  });
  it("no export-only start path is exported outside the table (T15)", async () => {
    const mod: Record<string, unknown> = await import("../../../worker-service/src/lifetime/index.ts");
    expect(mod.startExportOnly).toBeUndefined();
  });
});

describe("Sandbox resume (T6, TR2b)", () => {
  it("a granting record never resumes a stopped Sandbox: no change, alert, no port call", async () => {
    const e = fromFixture("r-sandbox-running", { state: "stopped", stop_reason: "expired", stopped_at: NOW - 10, destroy_after: NOW - 10 + 7_776_000, notice_stop_sent_at: NOW - 10 });
    const d = decide(e, rec("active", { organisation_id: e.organisation_id }), NOW);
    expect(d.next.state).toBe("stopped");
    expect(d.next.stopped_at).toBe(e.stopped_at);
    expect(d.effects).toEqual([]);
    expect(d.alerts.join(" ")).toMatch(/sandbox resume refused/);
  });
});

describe("vendored C4 fixture cases", () => {
  const SKIPPED: Record<string, string> = {
    "c1-row7-sandbox-expiry": "row 7 -> C-W4-27", "c2-row7-one-second-before": "row 7 -> C-W4-27",
    "c7-row16-protected-with-hold": "row 16 -> C-W4-29", "c8-row16-protected-hold-released": "row 16 -> C-W4-29",
  };
  const asInput = (ev: { status: string; verified: boolean; higher_sequence: boolean }, e: EstateRecord, now: number): Input =>
    rec(ev.status, { verified: ev.verified, sequence: e.record!.sequence + (ev.higher_sequence ? 1 : 0), issued_at: now, organisation_id: e.organisation_id, expires_at: now + 86_400 });
  for (const c of fixture.cases) {
    if (SKIPPED[c.case]) { it.skip(`${c.case} (skipped: ${SKIPPED[c.case]})`, () => {}); continue; }
    it(c.case, async () => {
      const e = fromFixture(c.record, c.record_override);
      const d = decide(e, asInput(c.event, e, c.now), c.now);
      const x = c.expect;
      expect(d.next.state).toBe(x.state);
      if (x.change === false) { expect({ ...d.next, record: null }).toEqual({ ...e, record: null }); return; }
      for (const k of ["stop_reason", "stopped_at", "destroy_after", "dispute_open"]) if (k in x) expect((d.next as never)[k]).toBe(x[k]);
      if (x.notices_cleared) { expect(d.next.notice_t14_sent_at).toBeNull(); expect(d.next.notice_t1_sent_at).toBeNull(); }
      if (x.then) expect((await apply(d, fakePorts(), c.now)).record.state).toBe(x.then);
    });
  }
});

describe("trialing is not a grant (ADR-0161 GR1)", () => {
  const grantStates = [...new Set(ROWS.filter((r) => r.events.includes("grant")).flatMap((r) => r.from))];
  it("the table has at least one grant row", () => { expect(grantStates.length).toBeGreaterThan(0); });
  for (const state of grantStates) {
    it(`${state} x trialing: no change, no machine start or resume, plus an alert`, async () => {
      const e = stoppedBase(state);
      const d = decide(e, rec("trialing"), NOW);
      expect(d.row).toBeNull();
      expect({ ...d.next, record: null }).toEqual({ ...e, record: null });
      expect(d.effects.filter((x) => x.kind !== "requestNotice")).toEqual([]);
      expect(d.alerts.length).toBeGreaterThan(0);
      const ports = fakePorts();
      await apply(d, ports, NOW);
      expect(ports.calls.filter((c) => c.startsWith("startMachine") || c === "remint")).toEqual([]);
    });
  }
});
