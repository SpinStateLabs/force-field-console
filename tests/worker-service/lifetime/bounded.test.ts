// Per-port bounds (bounded.ts): a declared bound is honoured for the start side of a resume only, and stays finite.
import { describe, expect, it } from "vitest";
import { boundOf, boundPorts, MAX_DECLARED_BOUND_MS } from "../../../worker-service/src/lifetime/bounded.ts";
import { fakePorts } from "./helpers.ts";

const later = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

describe("boundPorts with declared bounds", () => {
  it("honours a declared bound on a start-side call and keeps the sweep's bound on every other", async () => {
    const f = fakePorts();
    const slow = { ...f, boundsMs: { waitHealthy: 200 }, waitHealthy: async () => { await later(40); return true; },
      stopMachine: async () => { await later(40); } };
    const p = boundPorts(slow, 10);
    await expect(p.waitHealthy()).resolves.toBe(true);
    await expect(p.stopMachine()).rejects.toThrow(/stopMachine timed out after 10 ms/);
  });

  it("a call that never answers is still given up on at the declared bound", async () => {
    const p = boundPorts({ ...fakePorts(), boundsMs: { startMachine: 30 }, startMachine: () => new Promise<void>(() => {}) }, 10);
    await expect(p.startMachine({ mode: "normal" })).rejects.toThrow(/startMachine timed out after 30 ms/);
  });

  it.each([[0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [MAX_DECLARED_BOUND_MS + 1], ["9" as unknown as number]])(
    "a declared bound of %s is not honoured: the sweep's applies", (v) => {
      expect(boundOf({ boundsMs: { remintSelfAgentTokens: v } }, "remintSelfAgentTokens", 10)).toBe(10);
    });

  it("a declared bound below the sweep's does not shorten it", () => {
    expect(boundOf({ boundsMs: { waitHealthy: 5 } }, "waitHealthy", 10)).toBe(10);
    expect(boundOf({ boundsMs: { waitHealthy: MAX_DECLARED_BOUND_MS } }, "waitHealthy", 10)).toBe(MAX_DECLARED_BOUND_MS);
  });
});
