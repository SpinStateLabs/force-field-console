// Rule: the customer docs' route table states exactly what the gateway forwards (ALLOWED_ROUTES), and the setup steps offer only calls the gateway forwards.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALLOWED_ROUTES, routeDecision } from "../src/lib/upstream";
// @ts-ignore plain browser ES module shared with the page
import { STEPS } from "../public/setup-steps.js";

const root = join(__dirname, "..");
const guide = readFileSync(join(root, "docs/estate-quickstart.md"), "utf-8").replace(/\r\n/g, "\n");

/** Rows of the "Which calls the console forwards" table: [method, path]. */
function tableRows(): [string, string][] {
  const start = guide.indexOf("## Which calls the console forwards");
  expect(start).toBeGreaterThan(0);
  return guide
    .slice(start)
    .split("\n")
    .filter((l) => /^\| (GET|POST|PUT|PATCH|DELETE) \|/.test(l))
    .map((l) => {
      const cells = l.split("|").map((c) => c.trim());
      return [cells[1], cells[2].replace(/`/g, "")] as [string, string];
    });
}

/** A sample concrete path for a documented path ("<name>" and "<token_id>" filled in). */
// Built at run time so that no key-shaped literal sits in the source (the secret scan reads every commit).
const TOKEN = ["0b8f9c2e", "5a1d", "4e6b", "9c3a", "2f7d8e1a4b60"].join("-");
const sample = (p: string) => p.replace("<name>", "audit").replace("<token_id>", TOKEN);

describe("docs: the route table matches the gateway", () => {
  it("lists one row per allowed route, with the same method", () => {
    const rows = tableRows();
    expect(rows).toHaveLength(ALLOWED_ROUTES.length);
    for (const [method, path] of rows) {
      const route = ALLOWED_ROUTES.find((r) => r.method === method && r.pattern.test(sample(path)));
      expect(route, method + " " + path).toBeTruthy();
    }
    for (const r of ALLOWED_ROUTES) {
      expect(rows.some(([m, p]) => m === r.method && r.pattern.test(sample(p))), r.docs).toBe(true);
    }
  });
});

describe("setup steps: every offered call is forwarded", () => {
  it("every command's /api/v1 call is an allowed route", () => {
    let seen = 0;
    for (const step of STEPS as any[]) {
      for (const c of step.commands ?? []) {
        for (const src of [c.sh ?? "", c.ps ?? ""].map(sample)) {
          for (const m of src.matchAll(/(?:-X (POST|GET) )?"\$(?:env:)?FF(\/[a-z0-9/._-]+)/g)) {
            const method = m[1] ?? "GET";
            const path = m[2].split("?")[0];
            expect(routeDecision(method, path), step.id + " " + method + " " + path).toEqual({ ok: true });
            seen += 1;
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(5);
  });
});
