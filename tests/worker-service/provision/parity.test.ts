// Drift guard between the Console's copy of the machine (deleted by C-W4-21) and the worker's.
import { afterEach, describe, expect, it } from "vitest";
import * as console_ from "../../../src/lib/estates";
import * as consoleFly from "../../../src/lib/fly";
import * as consoleWorker from "../../../src/lib/worker";
import * as worker from "../../../worker-service/src/provision/steps.ts";
import { createUser } from "../../../src/lib/users";
import { freshStore } from "../../helpers";
import { FakeFly, World, world } from "./helpers.ts";

describe("parity with the Console source", () => {
  it("the step list: names and order", () => {
    expect([...worker.STEPS]).toEqual([...console_.STEPS]);
    expect(worker.STEPS).toHaveLength(13);
  });

  it("limits, self-agents, roster and in-machine scripts", () => {
    for (const k of ["MAX_ATTEMPTS", "MAX_AUTO_PROVISION_RETRIES", "PROVISION_RETRY_BASE_MS", "MAX_POLLS", "LEASE_MS",
      "MAX_LOG", "DEFAULT_ROSTER", "SELF_AGENTS", "SELF_OWNER", "SELF_GRANTOR", "BOOTSTRAP_PY", "PROVISION_SH"] as const) {
      expect(worker[k], k).toEqual(console_[k]);
    }
    expect(worker.WORKER_BUDGET_MS).toBe(consoleWorker.WORKER_BUDGET_MS);
    expect(worker.attestSigner("g")).toBe(console_.attestSigner("g"));
  });

  it("the machine config differs only by the two new metadata tags", () => {
    const cfg = { token: "", org: "o", image: "i", region: "yyz", memory_mb: 2048 };
    for (const posture of ["boot", "armed"] as const) {
      const theirs = consoleFly.estateMachineConfig(cfg, "v", posture, "s");
      const ours = worker.estateMachineConfig(cfg, "v", posture, "s", { profile: "sandbox", organisationId: "org-1" });
      expect(ours).toEqual({ ...theirs, metadata: { ...theirs.metadata, profile: "sandbox", org: "org-1" } });
    }
  });

  const ENV = { FLY_API_TOKEN: "t", FLY_ORG_SLUG: "o", FLY_ESTATE_IMAGE: "i", ESTATE_SECRET_MASTER: "m-0123456789" };
  afterEach(() => { for (const k of Object.keys(ENV)) delete process.env[k]; });

  it("the same Fly calls in the same order for one provision", async () => {
    freshStore();
    Object.assign(process.env, ENV);
    const theirs = new FakeFly();
    const w = new World();
    w.fly = theirs;
    let e = await console_.queueEstate(await createUser("parity@example.com", "sufficiently-long-pass"));
    for (let i = 0; i < 40 && e.status === "provisioning"; i++) {
      e = (await console_.advanceEstate(e, theirs as any, { fetchImpl: w.fetch })).estate;
    }
    expect(e.status).toBe("ready");

    const ours = world();
    await ours.send("provision");
    expect(ours.estate()!.status).toBe("ready");
    expect(ours.w.fly.names()).toEqual(theirs.names());
  });
});
