// Any single-byte change to a signed job is refused (C5 section 2, check 1).
import { describe, expect, it } from "vitest";
import { verifyJob } from "../../../worker-service/src/intake/job.ts";
import { NOW, claims, config, jws } from "./helpers.ts";

const c = config();
const cfg = { keys: c.keys!, typ: c.typ!, maxLifetimeS: c.maxLifetimeS!, skewS: c.skewS! };
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=+/ \n";

describe("tamper", () => {
  const token = jws(claims("upgrade"));
  it("the untouched token verifies", () => {
    expect(verifyJob(token, cfg, NOW).ok).toBe(true);
  });
  it("every single-byte substitution, insertion and deletion is refused", () => {
    const survived: string[] = [];
    for (let i = 0; i <= token.length; i++) {
      for (const ch of ALPHABET) {
        const variants = [token.slice(0, i) + ch + token.slice(i)];
        if (i < token.length && ch !== token[i]) variants.push(token.slice(0, i) + ch + token.slice(i + 1));
        for (const v of variants) if (verifyJob(v, cfg, NOW).ok) survived.push(v);
      }
      if (i < token.length && verifyJob(token.slice(0, i) + token.slice(i + 1), cfg, NOW).ok) survived.push(`del ${i}`);
    }
    expect(survived).toEqual([]);
  }, 120_000);
});
