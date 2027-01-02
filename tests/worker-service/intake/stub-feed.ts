// Test-only stub of the entitlement feed (the live feed join is C-W4-31). Serves signed wire bytes exactly as given,
// either set by a test or read from a directory of C1 section 4 vector files. Nothing under src/ may import this file.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FeedPort } from "../../../worker-service/src/intake/intake.ts";

export class StubFeed implements FeedPort {
  readonly pulls: { organisationId: string; audience: string }[] = [];
  private readonly wires = new Map<string, Uint8Array>();
  down = false;

  set(organisationId: string, wire: Uint8Array | string): void {
    this.wires.set(organisationId, typeof wire === "string" ? Buffer.from(wire) : wire);
  }

  async pull(organisationId: string, audience: string): Promise<Uint8Array | null> {
    this.pulls.push({ organisationId, audience });
    if (this.down) throw new Error("feed down");
    return this.wires.get(organisationId) ?? null;
  }
}

export interface Vector {
  name: string;
  wire_text: string;
  keys: Record<string, string>;
  context: {
    audience: string; organisation_id: string; mode: string; now: number; fresh_pull: boolean;
    max_grant_window: number; skew: number; pins_schema_version: number;
    audiences: Record<string, { products: string[]; standalone: boolean; trial_products: string[] }>;
    store: { sequence: number; issued_at: number; body_sha256: string; restored: boolean } | null;
  };
  expect: { accept: boolean; code: string | null };
}

export function readVectors(dir: string): { file: string; vector: Vector }[] {
  return readdirSync(dir).filter((f) => /^[0-9]{2}-.*\.json$/.test(f)).sort()
    .map((file) => ({ file, vector: JSON.parse(readFileSync(join(dir, file), "utf8")) as Vector }));
}
