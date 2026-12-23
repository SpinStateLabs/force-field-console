import fc from "fast-check";
import { expect, it } from "vitest";
import { STOP_REASONS, apply, decide, type EstateRecord, type Input } from "../../../worker-service/src/lifetime/index.ts";
import { base, fakePorts } from "./helpers";

const statuses = ["active", "trialing", "comp", "past_due", "hold", "unpaid", "canceled", "paused", "bogus"];
const inputArb: fc.Arbitrary<Input> = fc.oneof(
  fc.record({ type: fc.constant("record" as const), verified: fc.boolean(), sequence: fc.integer({ min: 0, max: 40 }),
    issued_at: fc.integer({ min: 0, max: 40 }), status: fc.constantFrom(...statuses), organisation_id: fc.constant("org-test0003"),
    expires_at: fc.option(fc.integer({ min: 0, max: 400 }), { nil: null }) }),
  fc.constant({ type: "timer" as const }), fc.constant({ type: "none" as const }), fc.constant({ type: "provisioned" as const }),
);

function invariants(e: EstateRecord): void {
  expect(e.stop_reason === "dispute").toBe(e.dispute_open);
  expect(e.stop_reason === null || (STOP_REASONS as readonly string[]).includes(e.stop_reason)).toBe(true);
  if (e.destroy_after !== null) expect(e.destroy_after).toBe(e.stopped_at! + 7_776_000);
}

it("random record sequences keep the lifetime invariants", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(inputArb, fc.integer({ min: 0, max: 50 }), fc.boolean(), fc.boolean()), { maxLength: 25 }),
    fc.constantFrom("running", "provisioning"), async (steps, start) => {
      let e = base({ state: start as EstateRecord["state"], record: null, ready_at: 1 });
      let now = 0;
      for (const [input, dt, healthy, ok] of steps) {
        now += dt;
        const r = await apply(decide(e, input, now), fakePorts({ healthy, stopFails: !ok }), now);
        e = r.record; invariants(e);
      }
    }), { numRuns: 400 });
});
