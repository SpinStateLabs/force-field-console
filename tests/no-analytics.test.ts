import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);

function files(dir: string): string[] {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}${e.name}/`) : [`${dir}${e.name}`],
  );
}

describe("analytics", () => {
  it("nothing this site serves references an analytics host", () => {
    const served = ["netlify.toml", ...files("public/"), ...files("netlify/"), ...files("src/")].filter((f) =>
      /\.(html|js|mjs|mts|ts|css|toml|json)$/.test(f),
    );
    expect(served.length).toBeGreaterThan(10);
    for (const f of served) {
      expect(readFileSync(new URL(f, root), "utf8"), f).not.toMatch(/googletagmanager|google-analytics|analytics\.google/i);
    }
  });
});
