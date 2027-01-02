// Intake configuration. Every value that is not named in source is open: unset, empty, "[placeholder]" or malformed
// reads as null, and a null refuses (C5 section 5). No production value lives in this repository.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { JobKey } from "./job.ts";

export interface EntitlementPins {
  audience: string; schemaVersion: number; mode: "test" | "live"; maxGrantWindowS: number; skewS: number;
  keys: ReadonlyMap<string, Uint8Array>; products: ReadonlySet<string>;
}

export interface IntakeConfig {
  keys: readonly JobKey[] | null;
  typ: string | null; // C5 OPEN-1
  maxLifetimeS: number | null; // JOB_MAX_LIFETIME_S
  skewS: number | null; // IAT_SKEW_S
  audience: string | null; // C1 OPEN-2 / C5 OPEN-4
  pins: EntitlementPins | null;
  proofAuthMaxAgeS: number | null; // JOB_PROOF_AUTH_MAX_AGE_S
}

const value = (v: unknown): string | null => (typeof v === "string" && v !== "" && !v.includes("[placeholder]") ? v : null);
const positive = (v: unknown): number | null => {
  const n = typeof v === "string" && /^[1-9][0-9]*$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};
const exactly = (o: unknown, keys: string): o is Record<string, unknown> =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.keys(o).sort().join() === keys;

/** The release-shipped public key set (ADR-0165 section 5 item 1): {"keys":[{kid,purpose,state,x}]}. */
export function parseKeySet(text: string): JobKey[] | null {
  try {
    const file: unknown = JSON.parse(text);
    if (!exactly(file, "keys") || !Array.isArray(file.keys) || file.keys.length === 0) return null;
    const seen = new Set<string>();
    for (const k of file.keys as unknown[]) {
      if (!exactly(k, "kid,purpose,state,x") || !value(k.kid) || !value(k.purpose) || !value(k.x)) return null;
      if (!["current", "next", "retired"].includes(k.state as string)) return null;
      const raw = Buffer.from(k.x as string, "base64url");
      if (raw.length !== 32 || raw.toString("base64url") !== k.x) return null;
      const slot = k.state === "retired" ? null : `${k.purpose}/${k.state}`; // one current and one next per purpose
      if (seen.has(`kid ${k.kid}`) || (slot && seen.has(slot))) return null;
      seen.add(`kid ${k.kid}`);
      if (slot) seen.add(slot);
    }
    return file.keys as JobKey[];
  } catch {
    return null;
  }
}

/** The worker's pinned entitlement policy. The key id is derived from each pinned key (ADR-0161 E3). The policy has no
 *  `standalone` and no trial products: neither `past_due` nor `trialing` ever grants an estate (GR1). */
export function parsePins(text: string): EntitlementPins | null {
  try {
    const p: unknown = JSON.parse(text);
    if (!exactly(p, "audience,keys,max_grant_window_s,mode,products,schema_version,skew_s")) return null;
    const int = (v: unknown, low: number) => (Number.isSafeInteger(v) && (v as number) >= low ? (v as number) : null);
    const window = int(p.max_grant_window_s, 1);
    const skew = int(p.skew_s, 0);
    const audience = value(p.audience);
    const version = p.schema_version;
    const mode = p.mode;
    if (!audience || window === null || skew === null || (version !== 1 && version !== 2)) return null;
    if (mode !== "test" && mode !== "live") return null;
    if (!Array.isArray(p.products) || p.products.length === 0 || !p.products.every((x) => value(x))) return null;
    if (!exactly(p.keys, "active,standby")) return null;
    const keys = new Map<string, Uint8Array>();
    for (const hex of [p.keys.active, p.keys.standby]) {
      if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return null;
      const raw = Buffer.from(hex, "hex");
      keys.set(createHash("sha256").update(raw).digest("hex"), raw);
    }
    if (keys.size !== 2) return null;
    return { audience, schemaVersion: version, mode, maxGrantWindowS: window, skewS: skew, keys,
      products: new Set(p.products as string[]) };
  } catch {
    return null;
  }
}

export function loadIntakeConfig(env: Record<string, string | undefined> = process.env,
                                 read: (path: string) => string = (p) => readFileSync(p, "utf8")): IntakeConfig {
  const file = <T>(path: string | undefined, parse: (text: string) => T | null): T | null => {
    if (!value(path)) return null;
    try { return parse(read(path as string)); } catch { return null; }
  };
  return {
    keys: file(env.WORKER_JOB_KEYS_PATH, parseKeySet),
    typ: value(env.WORKER_JOB_TYP),
    maxLifetimeS: positive(env.WORKER_JOB_MAX_LIFETIME_S),
    skewS: positive(env.WORKER_JOB_IAT_SKEW_S),
    audience: value(env.WORKER_ENTITLEMENT_AUDIENCE),
    pins: file(env.WORKER_ENTITLEMENT_PINS_PATH, parsePins),
    // A release constant (ADR-0165 section 5 item 7) and there is no proof verifier yet: always unset here.
    proofAuthMaxAgeS: null,
  };
}
