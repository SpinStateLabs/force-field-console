import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { loadConstants, ConstantsRefused, PINNED_CONSTANTS_VERSION } from "../../worker-service/src/constants";
import { bootClock } from "../../worker-service/src/clock";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { constantsFile, FIX } from "./lease-helpers";
import { tempDir } from "./helpers";

let t: ReturnType<typeof tempDir>;
beforeEach(() => { t = tempDir(); });
afterEach(() => t.cleanup());

const code = (f: () => unknown): string | undefined => { try { f(); } catch (e) { return e instanceof ConstantsRefused ? e.code : "other"; } return undefined; };

describe("protocol constants (X2, X3) and the start check (ADR-0165 D5d 'Lease length'; handoff-protocol section 5 item 7)", () => {
  it("loads WORKER_LEASE_S from the file and DESTRUCTIVE_ACK_S from the environment", () => {
    const env = { WORKER_PROTOCOL_CONSTANTS_PATH: constantsFile(t.dir), DESTRUCTIVE_ACK_S: String(FIX.ackS) };
    expect(loadConstants(env)).toEqual({ leaseS: FIX.leaseS, ackS: FIX.ackS });
  });
  it.each([["absent", undefined], ["empty", ""], ["zero", 0], ["negative", -3], ["fraction", 1.5], ["text", "abc"], ["placeholder", "[placeholder]"]])(
    "X2: WORKER_LEASE_S %s in the file is refused", (_n, v) => {
      const over = v === undefined ? { WORKER_LEASE_S: undefined } : { WORKER_LEASE_S: v };
      expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: constantsFile(t.dir, over), DESTRUCTIVE_ACK_S: "10" }))).toBe("open_value_unset");
    });
  it.each([["absent", undefined], ["empty", ""], ["zero", "0"], ["fraction", "1.5"], ["placeholder", "[placeholder]"]])(
    "X2: DESTRUCTIVE_ACK_S %s is refused", (_n, v) => {
      expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: constantsFile(t.dir), DESTRUCTIVE_ACK_S: v }))).toBe("open_value_unset");
    });
  it("X2: no constants path, or an unreadable or non-object file, is refused", () => {
    expect(code(() => loadConstants({ DESTRUCTIVE_ACK_S: "10" }))).toBe("open_value_unset");
    expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: join(t.dir, "missing.json"), DESTRUCTIVE_ACK_S: "10" }))).toBe("open_value_unset");
    const p = join(t.dir, "arr.json"); writeFileSync(p, "[1]");
    expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: p, DESTRUCTIVE_ACK_S: "10" }))).toBe("open_value_unset");
  });
  it("X3: WORKER_LEASE_S also in the environment is refused, even when equal, even when empty", () => {
    const base = { WORKER_PROTOCOL_CONSTANTS_PATH: constantsFile(t.dir), DESTRUCTIVE_ACK_S: "10" };
    expect(code(() => loadConstants({ ...base, WORKER_LEASE_S: String(FIX.leaseS) }))).toBe("protocol_constant_local");
    expect(code(() => loadConstants({ ...base, WORKER_LEASE_S: "" }))).toBe("protocol_constant_local");
  });
  it("X3: a constants_version that is not the pinned one is refused", () => {
    const env = { WORKER_PROTOCOL_CONSTANTS_PATH: constantsFile(t.dir, { constants_version: "[fixture] other" }), DESTRUCTIVE_ACK_S: "10" };
    expect(code(() => loadConstants(env))).toBe("protocol_constant_local");
    expect(code(() => loadConstants(env, "[fixture] other"))).toBeUndefined();
    expect(PINNED_CONSTANTS_VERSION).toContain("[fixture]");
  });
  it("start check: DESTRUCTIVE_ACK_S must be below WORKER_LEASE_S (equal and above refused)", () => {
    const path = constantsFile(t.dir);
    expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: path, DESTRUCTIVE_ACK_S: String(FIX.leaseS) }))).toBe("start_check");
    expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: path, DESTRUCTIVE_ACK_S: String(FIX.leaseS + 1) }))).toBe("start_check");
    expect(code(() => loadConstants({ WORKER_PROTOCOL_CONSTANTS_PATH: path, DESTRUCTIVE_ACK_S: String(FIX.leaseS - 1) }))).toBeUndefined();
  });
});

describe("suspend-counting clock", () => {
  it("reads the first field of the uptime file at each call, and refuses an unreadable or malformed one", () => {
    const p = join(t.dir, "uptime"); writeFileSync(p, "12.50 99.00\n");
    const c = bootClock(p);
    expect(c.nowS()).toBe(12.5);
    writeFileSync(p, "40.25 1.00\n");
    expect(c.nowS()).toBe(40.25);
    expect(() => bootClock(join(t.dir, "none"))).toThrow(/no suspend-counting clock/);
    writeFileSync(p, "x y\n");
    expect(() => bootClock(p)).toThrow(/not a number/);
  });
});
