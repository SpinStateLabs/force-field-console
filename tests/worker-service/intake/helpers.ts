// Intake test fixtures. Every key is generated in the test run; every value is a [fixture].
import { generateKeyPairSync, sign, createHash, type KeyObject } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../../../worker-service/src/store.ts";
import { putEstate } from "../../../worker-service/src/lifetime/persist.ts";
import type { IntakeConfig } from "../../../worker-service/src/intake/config.ts";
import type { JobKey } from "../../../worker-service/src/intake/job.ts";
import { pollOnce, type IntakeDeps, type Job, type JobSeam, type VerifiedRecord } from "../../../worker-service/src/intake/intake.ts";
import { estateFixture } from "./estate.ts";
import { StubFeed } from "./stub-feed.ts";

export const NOW = 1_800_000_000;
export const TYP = "[fixture]+jwt";
export const AUD = "ff-estate-worker-fixture"; // C1 OPEN-2: the real audience string is not named; tests inject one
export const ORG = "org-0001";
export const ESTATE = "est-0001";

export function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  return { publicKey, privateKey, x, raw: Buffer.from(x, "base64url") };
}

export const current = keypair();
export const next = keypair();
export const retired = keypair();
export const wrongPurpose = keypair();
export const stranger = keypair();
export const billing = keypair();

export const KEYSET: { keys: JobKey[] } = {
  keys: [
    { kid: "job-current", purpose: "ff-estate-job", state: "current", x: current.x },
    { kid: "job-next", purpose: "ff-estate-job", state: "next", x: next.x },
    { kid: "job-retired", purpose: "ff-estate-job", state: "retired", x: retired.x },
    { kid: "result-key", purpose: "ff-estate-result", state: "current", x: wrongPurpose.x },
  ],
};

export const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

export function jws(payload: Record<string, unknown>, key: KeyObject = current.privateKey,
                    header: Record<string, unknown> = { alg: "EdDSA", typ: TYP, kid: "job-current" }): string {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
}

let counter = 0;
export function claims(type: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1;
  const extra: Record<string, unknown> = type === "provision" ? { estate_id: null }
    : type === "set-customer-key" ? { user_id: "usr-0001", payload: "[fixture]-ciphertext", proof: "[fixture]-proof" } : {};
  return {
    job_id: `job-${counter}`, type, aud: "ff-estate-worker", organisation_id: ORG, user_id: null, estate_id: ESTATE,
    nonce: `nonce-${counter}-aaaaaaaaaaaa`, iat: NOW - 10, exp: NOW + 50, ...extra, ...over,
  };
}

export function recordBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1, organisation_id: ORG, audience: AUD, product: "test-product", plan: "test-plan", seats: 1,
    meters: {}, feature_flags: {}, status: "active", term: { start: NOW - 1000, end: null }, mode: "live",
    sequence: 5, issued_at: NOW - 100, expires_at: NOW + 900, key_id: createHash("sha256").update(billing.raw).digest("hex"),
    source: "stripe", ...over,
  };
}

function canon(o: unknown): string {
  if (Array.isArray(o)) return `[${o.map(canon).join(",")}]`;
  if (o && typeof o === "object") {
    return `{${Object.keys(o).sort().map((k) => `${canon(k)}:${canon((o as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(o);
}

export function wire(over: Record<string, unknown> = {}, key: KeyObject = billing.privateKey): string {
  const record = recordBody(over);
  const signature = sign(null, Buffer.from(`ff-entitlement-record\x00v1\x00${canon(record)}`), key).toString("base64url");
  return canon({ record, signature });
}

export function config(over: Partial<IntakeConfig> = {}): IntakeConfig {
  return {
    keys: KEYSET.keys, typ: TYP, maxLifetimeS: 300, skewS: 30, audience: AUD, proofAuthMaxAgeS: null,
    pins: {
      audience: AUD, schemaVersion: 2, mode: "live", maxGrantWindowS: 3600, skewS: 60,
      keys: new Map([[createHash("sha256").update(billing.raw).digest("hex"), billing.raw]]),
      products: new Set(["test-product"]),
    },
    ...over,
  };
}

export function rig(over: Partial<IntakeDeps> = {}, dbPath?: string) {
  const path = dbPath ?? join(mkdtempSync(join(tmpdir(), "ff-intake-")), "store.db");
  const db = openStore(path);
  if (!dbPath) putEstate(db, estateFixture(ESTATE, ORG), new Date(NOW * 1000));
  const queue: string[] = [];
  const taken: string[] = [];
  const accepted: { job: Job; record: VerifiedRecord | null }[] = [];
  const feed = new StubFeed();
  feed.set(ORG, wire());
  const seam: JobSeam = { accept: async (job, record) => { accepted.push({ job, record }); } };
  const deps: IntakeDeps = {
    enabled: true, db, lease: { guardAct: () => {} }, config: config(), nowS: () => NOW,
    queue: { take: async () => { const t = queue.shift() ?? null; if (t !== null) taken.push(t); return t; } },
    feed, seam, alert: () => {}, ...over,
  };
  const send = async (token: string) => { queue.push(token); return pollOnce(deps); };
  const auditRows = () => db.prepare("SELECT kind, body FROM audit_log ORDER BY seq").all()
    .map((r) => ({ kind: String(r.kind), body: String(r.body) }));
  return { path, db, deps, queue, taken, accepted, feed, send, auditRows };
}
