import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const toml = readFileSync(new URL("../../worker-service/fly.toml", import.meta.url), "utf8");
const lines = toml.split("\n").filter((l) => !l.trim().startsWith("#"));

describe("ff-estate-worker fly.toml (ADR-0165 D4a, D5d Suspend)", () => {
  it("declares no service block, so the Fly proxy forwards nothing", () => {
    expect(lines.some((l) => /^\s*\[\[?\s*(http_service|services)\b/.test(l))).toBe(false);
  });

  it("has no auto-stop or suspend setting other than off", () => {
    for (const l of lines.filter((x) => /auto_stop_machines/.test(x))) expect(l).toMatch(/=\s*("off"|false)\s*$/);
    expect(lines.some((l) => /suspend/i.test(l))).toBe(false);
  });

  it("declares Fly's machine check on the health route, the one inbound source (D4a)", () => {
    expect(toml).toMatch(/^\[checks\]$/m);
    const block = toml.slice(toml.indexOf("[checks.health]"));
    expect(block).toMatch(/type = "http"/);
    expect(block).toMatch(/port = 8080/);
    expect(block).toMatch(/path = "\/health"/);
    expect(toml).toMatch(/WORKER_HEALTH_PORT = "8080"/);
  });

  it("is the worker app with its store on its own volume and health on the private address", () => {
    expect(toml).toMatch(/^app = "ff-estate-worker"$/m);
    expect(toml).toMatch(/destination = "\/data"/);
    expect(toml).toMatch(/WORKER_STORE_PATH = "\/data\/worker\.sqlite"/);
    expect(toml).toMatch(/WORKER_HEALTH_HOST = "fly-local-6pn"/);
  });
});
