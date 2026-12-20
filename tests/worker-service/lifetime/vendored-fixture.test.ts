import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { FIXTURE_PATH } from "./helpers";

// Pin of worker-service/contracts/C4-estate-records.json (vendored from FFE tests/fixtures/contracts/C4-estate-records.json).
export const PINNED_SHA256 = "fc9cb3ac247fc2dc272b442834c8b7634565902e0dff8c99370a5a21197cb3d0";

it("vendored C4 fixture matches its sha256 pin and the README states it", () => {
  expect(createHash("sha256").update(readFileSync(FIXTURE_PATH)).digest("hex")).toBe(PINNED_SHA256);
  const readme = readFileSync(new URL("../../../worker-service/contracts/README.md", import.meta.url), "utf8");
  expect(readme).toContain(PINNED_SHA256);
});
