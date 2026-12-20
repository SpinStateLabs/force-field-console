import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { checkRuntime, NODE_PIN } from "../../worker-service/src/db";
import { start } from "../../worker-service/src/main";

const real = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

describe("runtime pin for the experimental node:sqlite (coordinator condition on PR 68)", () => {
  it("passes on the pinned Node with the real module", () => {
    expect(() => checkRuntime(NODE_PIN, real)).not.toThrow();
  });

  it("refuses another Node version", () => {
    expect(() => checkRuntime("22.12.0", real)).toThrow(/runs only on Node 22.23.5/);
  });

  it("refuses when the module or a function it calls is missing", () => {
    expect(() => checkRuntime(NODE_PIN, null)).toThrow(/node:sqlite/);
    class NoAll { run() {} get() {} }
    const partial = { DatabaseSync: real.DatabaseSync, StatementSync: NoAll } as unknown as typeof real;
    expect(() => checkRuntime(NODE_PIN, partial)).toThrow(/StatementSync\.all/);
  });

  it("the worker refuses to start on another Node before touching the store", async () => {
    await expect(start({}, () => {}, "22.0.0")).rejects.toThrow(/runs only on Node/);
  });

  it("package.json engines pins the same version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../worker-service/package.json", import.meta.url), "utf8"));
    expect(pkg.engines.node).toBe(NODE_PIN);
  });
});

describe("CI runs the worker tests on the pinned Node (PR 68 review, SHOULD)", () => {
  const wf = readFileSync(new URL("../../.github/workflows/test.yml", import.meta.url), "utf8");
  const start = wf.indexOf("\n  worker-pinned-node:");
  const rest = wf.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/); // the next job header ends this job
  const job = next === -1 ? rest : rest.slice(0, next + 2);

  it("has a worker job whose Node version is exactly NODE_PIN", () => {
    expect(wf).toContain("\n  worker-pinned-node:");
    expect(job).toMatch(new RegExp(`node-version: "${NODE_PIN.replace(/\./g, "\\.")}"\\n`));
  });

  it("that job runs the worker tests", () => {
    expect(job).toMatch(/- run: npx vitest run tests\/worker-service\n/);
  });
});
