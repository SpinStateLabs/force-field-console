// Release constants and start checks for writer fencing (ADR-0165 D5d "Lease length"; specs/handoff-protocol.md
// section 5 item 7, rules X2 and X3). WORKER_LEASE_S is read ONLY from the protocol-constants file named by
// WORKER_PROTOCOL_CONSTANTS_PATH (the real file and its path are W7 C-W7-08's, not yet existing). DESTRUCTIVE_ACK_S is a
// local value (environment). No production number lives in this repository: values are [placeholder] by ADR delta.

import { readFileSync } from "node:fs";

/** The constants_version this build is pinned to. `[fixture]` until C-W7-08 names the real one. */
export const PINNED_CONSTANTS_VERSION = "[fixture] constants-v0";

export class ConstantsRefused extends Error {
  constructor(readonly code: "open_value_unset" | "protocol_constant_local" | "start_check", message: string) {
    super(message);
  }
}

/** X2: a positive integer, given as a number or as its decimal digits; anything else (absent, empty,
 *  "[placeholder]") is refused. */
function positiveInt(name: string, v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^[1-9][0-9]*$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ConstantsRefused("open_value_unset", `X2 open_value_unset: ${name} is absent, empty, not a positive integer or a placeholder`);
  }
  return n;
}

export interface FencingConstants { leaseS: number; ackS: number }

export function loadConstants(env: Record<string, string | undefined> = process.env,
                              pinned: string = PINNED_CONSTANTS_VERSION): FencingConstants {
  // X3: the release constant must not also be configured locally, even with the same number.
  if (env.WORKER_LEASE_S !== undefined) {
    throw new ConstantsRefused("protocol_constant_local", "X3 protocol_constant_local: WORKER_LEASE_S is set in the environment");
  }
  const path = env.WORKER_PROTOCOL_CONSTANTS_PATH;
  if (!path) throw new ConstantsRefused("open_value_unset", "X2 open_value_unset: WORKER_PROTOCOL_CONSTANTS_PATH is not set");
  let file: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    file = parsed as Record<string, unknown>;
  } catch {
    throw new ConstantsRefused("open_value_unset", "X2 open_value_unset: the protocol-constants file cannot be read as a JSON object");
  }
  if (file.constants_version !== pinned) {
    throw new ConstantsRefused("protocol_constant_local", "X3 protocol_constant_local: constants_version is not the pinned one");
  }
  const leaseS = positiveInt("WORKER_LEASE_S", file.WORKER_LEASE_S);
  const ackS = positiveInt("DESTRUCTIVE_ACK_S", env.DESTRUCTIVE_ACK_S);
  if (!(ackS < leaseS)) throw new ConstantsRefused("start_check", "start check failed: DESTRUCTIVE_ACK_S must be below WORKER_LEASE_S");
  return { leaseS, ackS };
}
