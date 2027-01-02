// Drift guard between the Console's copy of the machine (deleted by C-W4-21) and the worker's.
import { afterEach, describe, expect, it } from "vitest";
import * as console_ from "../../../src/lib/estates";
import * as consoleFly from "../../../src/lib/fly";
import * as consoleWorker from "../../../src/lib/worker";
import * as consoleRenewal from "../../../src/lib/renewal";
import * as signer from "../../../src/lib/signer";
import * as worker from "../../../worker-service/src/provision/steps.ts";
import * as quiesce from "../../../worker-service/src/provision/quiesce.ts";
import { createUser } from "../../../src/lib/users";
import { freshStore } from "../../helpers";
import { FakeFly, ORG2, SECRET, World, world } from "./helpers.ts";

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
  });

  it("the signer statement and the identity-text rule, byte for byte", () => {
    const id = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    const grantors = ["g", "parity@example.com", "a".repeat(117) + "@x", "b".repeat(116) + "@x", "c".repeat(254),
      "c".repeat(255), "", "a\nb", "a\u2028b", "a\u200bb", "a\ud800b", "zoë@example.com", "\u{1f600}@example.com"];
    for (const g of grantors) {
      expect(worker.attestSigner(g, id), JSON.stringify(g)).toBe(console_.attestSigner(g, id));
      expect(worker.attestSigner(g, id).length).toBeLessThanOrEqual(signer.SIGNER_MAX);
      expect(worker.isSafeIdentityText(g), JSON.stringify(g)).toBe(signer.isSafeIdentityText(g));
    }
    for (const v of [null, 7, undefined, {}]) expect(worker.isSafeIdentityText(v)).toBe(signer.isSafeIdentityText(v));
    expect(worker.attestSigner("a".repeat(200), id)).toBe(console_.attestSigner("a".repeat(200), id));
    expect(worker.attestSigner("a".repeat(200), id)).toContain("account 0f1e2d3c4b5a");
    expect(() => worker.attestSigner("a\nb", "short")).toThrow();
    expect(() => console_.attestSigner("a\nb", "short")).toThrow();
    for (const k of ["SIGNER_MAX", "IDENTITY_MAX", "SIGNER_EMAIL_MAX"] as const) expect(worker[k], k).toBe(signer[k]);
    for (const x of ["an-id", "0123456789abcdef0123", "X-Y-Z-0123-4567-89AB"]) {
      try { expect(worker.accountRef(x)).toBe(signer.accountRef(x)); } catch { expect(() => signer.accountRef(x)).toThrow(); }
    }
  });

  it("the token renewal script and lifetime", () => {
    expect(worker.RENEW_PY).toBe(consoleRenewal.RENEW_PY);
    expect(worker.TOKEN_TTL_S).toBe(consoleRenewal.TOKEN_TTL_S);
  });

  it("the durable stop: autostart off, the wait and the read-back", () => {
    const c = worker.estateMachineConfig({ org: "o", image: "i", region: "yyz", memory_mb: 2048 }, "v", "armed", "s",
      { profile: "sandbox", organisationId: "org-1" });
    expect(quiesce.withAutostart(c, false)).toEqual(consoleFly.withAutostart(c, false));
    expect(quiesce.WAIT_S).toBe(console_.WAIT_S);
    expect(quiesce.READBACK).toEqual(console_.readback);
  });

  it("the app name is derived the same way", () => {
    expect(worker.newAppName("an-id")).toBe(console_.newAppName("an-id"));
  });

  it("the machine config differs only by the two new metadata tags", () => {
    const cfg = { token: "", org: "o", image: "i", region: "yyz", memory_mb: 2048 };
    for (const posture of ["boot", "armed"] as const) {
      const theirs = consoleFly.estateMachineConfig(cfg, "v", posture, "s");
      const ours = worker.estateMachineConfig(cfg, "v", posture, "s", { profile: "sandbox", organisationId: "org-1" });
      expect(ours).toEqual({ ...theirs, metadata: { ...theirs.metadata, profile: "sandbox", org: "org-1" } });
    }
  });

  const ENV = { FLY_API_TOKEN: "t", FLY_ORG_SLUG: "o", FLY_ESTATE_IMAGE: "i", ESTATE_SECRET_MASTER: "m" };
  afterEach(() => { for (const k of Object.keys(ENV)) delete process.env[k]; });

  it("the same Fly calls, in order and with the same arguments, for one provision", async () => {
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

    const region = consoleFly.flyConfig()!.region;
    const ours = world({}, (x) => { x.grantor = e.grantor; });
    await ours.send("provision");
    expect(ours.estate()!.status).toBe("ready");
    expect(ours.w.fly.names()).toEqual(theirs.names());

    // Inputs that differ by construction (app name, image, secret value) are replaced; the two new tags are dropped.
    const same = (fly: FakeFly, app: string, secret: string) => fly.calls.map((c) => {
      const args = JSON.parse(JSON.stringify(c.args).replaceAll(app, "APP").replaceAll(secret, "SECRET"));
      for (const a of args) {
        if (a?.image) { a.image = "IMAGE"; delete a.metadata.profile; delete a.metadata.org; }
      }
      return [c.m, ...args];
    });
    const theirCalls = same(theirs, e.app, console_.estateSecret(e.app));
    const ourCalls = same(ours.w.fly, ours.estate()!.app, SECRET);
    // The one added argument: our createApp names the private network (the app's own).
    expect(ourCalls[0]).toEqual(["createApp", "APP", "APP"]);
    expect(theirCalls[0]).toEqual(["createApp", "APP", null]);
    expect(ourCalls.slice(1)).toEqual(theirCalls.slice(1));
    expect(ours.estate()!.app).toBe(worker.newAppName(ORG2));
    expect(ours.estate()!.region).toBe(region);
  });
});
