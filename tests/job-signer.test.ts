import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JOB_TYPES as SIGNER_TYPES, JobSignRefused, jobSignerFromEnv, signJob, type JobRequest } from "../src/lib/job-signer.ts";
import { verifyJob } from "../worker-service/src/intake/job.ts";
import { JOB_TYPES } from "../worker-service/src/intake/refusals.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const env = {
  FF_ESTATE_JOB_SIGNING_KEY: pkcs8, FF_ESTATE_JOB_KID: "job-current", FF_ESTATE_JOB_TYP: "[fixture]+jwt",
  FF_ESTATE_JOB_MAX_LIFETIME_S: "300",
};
const NOW = 1_800_000_000;
const keys = [{ kid: "job-current", purpose: "ff-estate-job", state: "current" as const, x: publicKey.export({ format: "jwk" }).x as string }];
const verify = (t: string) => verifyJob(t, { keys, typ: "[fixture]+jwt", maxLifetimeS: 300, skewS: 30 }, NOW);
const base: JobRequest = { type: "upgrade", organisationId: "org-0001", estateId: "est-0001", lifetimeS: 60 };
const sign = (req: JobRequest, e: Record<string, string | undefined> = env) => signJob(req, jobSignerFromEnv(e), NOW);

describe("Console job signer", () => {
  it("signs a job the worker verifies, with a fresh job_id and nonce", () => {
    const a = verify(sign(base));
    const b = verify(sign(base));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.claims).toMatchObject({
      type: "upgrade", aud: "ff-estate-worker", organisation_id: "org-0001", estate_id: "est-0001", user_id: null,
      iat: NOW, exp: NOW + 60,
    });
    expect(a.claims.nonce).not.toBe(b.claims.nonce);
    expect(a.claims.job_id).not.toBe(b.claims.job_id);
    expect("payload" in a.claims || "proof" in a.claims).toBe(false);
  });

  it("has the same five types as the worker", () => expect([...SIGNER_TYPES]).toEqual([...JOB_TYPES]));

  it.each(Object.keys(env))("refuses with %s unset or a placeholder", (name) => {
    for (const v of [undefined, "", "[placeholder]"]) expect(() => sign(base, { ...env, [name]: v })).toThrow(JobSignRefused);
  });

  it("refuses a key that is not Ed25519", () => {
    const other = generateKeyPairSync("x25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    expect(() => sign(base, { ...env, FF_ESTATE_JOB_SIGNING_KEY: other })).toThrow(JobSignRefused);
    expect(() => sign(base, { ...env, FF_ESTATE_JOB_SIGNING_KEY: "AAAA" })).toThrow(JobSignRefused);
  });

  it.each([
    ["destroy", { type: "destroy" }], ["handoff", { type: "handoff" }],
    ["a lifetime over the maximum", { lifetimeS: 301 }], ["a zero lifetime", { lifetimeS: 0 }],
    ["provision with an estate", { type: "provision" }], ["upgrade without an estate", { estateId: null }],
    ["a user on an upgrade", { userId: "usr-1" }], ["a proof on an upgrade", { proof: "p" }],
    ["set-customer-key without proof", { type: "set-customer-key", userId: "usr-1", payload: "c" }],
    ["set-customer-key without payload", { type: "set-customer-key", userId: "usr-1", proof: "p" }],
    ["a bad organisation id", { organisationId: "acme" }],
    ...["org-ABC:..", "org-A", "org-aB", "org-a.", "org-a-", "org-a_", "org-.a", "org-a:b", "org-", `org-${"a".repeat(125)}`].map(
      (organisationId): [string, Partial<JobRequest>] => [`organisation ${organisationId.slice(0, 14)}`, { organisationId }]),
    ["a payload on provision", { type: "provision", estateId: null, payload: "x" }],
    ["a payload on status", { type: "status", payload: "x" }], ["an empty payload on upgrade", { payload: "" }],
    ["a payload on resume", { type: "resume", payload: "x" }],
    ...["usr-", "u-1", "usr-A", "usr-a:b", "usr-a-", `usr-${"a".repeat(125)}`].map((userId): [string, Partial<JobRequest>] =>
      [`user_id ${userId.slice(0, 12)}`, { type: "set-customer-key", userId, payload: "c", proof: "p" }]),
  ])("refuses %s", (_n, over) => {
    expect(() => sign({ ...base, ...over } as JobRequest)).toThrow(JobSignRefused);
  });

  it.each(["org-a", "org-test0001", "org-a.b_c-d", `org-${"a".repeat(124)}`])("signs for %s", (organisationId) => {
    expect(verify(sign({ ...base, organisationId })).ok).toBe(true);
  });

  it("carries the payload bytes unchanged", () => {
    const payload = 'héllo "quoted" \\ \u2028';
    const r = verify(sign({ ...base, type: "set-customer-key", userId: "usr-1", payload, proof: "p" }));
    expect(r.ok && r.claims.payload).toBe(payload);
  });
});
