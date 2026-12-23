import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const toml = readFileSync(new URL("../../worker-service/fly.toml", import.meta.url), "utf8");
const lines = toml.split("\n").filter((l) => !l.trim().startsWith("#"));

// A Fly service can be declared as a table header ([http_service], [[services]], [http_service.x]), a dotted key
// (http_service.internal_port = 8080) or a key with an inline value (services = [{...}], http_service = {...}),
// with the key bare or quoted. Any of them would let the Fly proxy forward traffic (ADR-0165 D4a).
const declaresService = (l: string) =>
  /^\s*\[\[?\s*["']?(http_service|services)["']?\s*[\].]/.test(l) ||
  /^\s*["']?(http_service|services)["']?\s*[.=]/.test(l);

describe("ff-estate-worker fly.toml (ADR-0165 D4a, D5d Suspend)", () => {
  it("declares no service block, so the Fly proxy forwards nothing", () => {
    expect(lines.filter(declaresService)).toEqual([]);
  });

  it("the service guard catches every TOML form of a service declaration", () => {
    for (const l of [
      "[http_service]",
      "[[services]]",
      "[http_service.concurrency]",
      "[[services.ports]]",
      '["services"]',
      "http_service.internal_port = 8080",
      "http_service = { internal_port = 8080 }",
      "services = [{ internal_port = 8080 }]",
      '"http_service".internal_port = 8080',
      "  services=[]",
    ])
      expect(declaresService(l), l).toBe(true);
    for (const l of ["[checks]", "[checks.health]", "[[mounts]]", 'app = "ff-estate-worker"', "[env]", "services_note = 1"])
      expect(declaresService(l), l).toBe(false);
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
