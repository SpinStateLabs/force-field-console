// The Console's signer for estate worker jobs (ADR-0165 D4a and section 5 item 1; C5 section 1): a compact JWS under
// the Console job key, purpose `ff-estate-job`. A signature proves "from the Console", never "from this user" (D4b).
// Nothing calls this yet and no queue is written. The key, kid, `typ` and maximum lifetime come from the environment;
// any of them unset or a placeholder refuses to sign. There is no `destroy` type.

import { createPrivateKey, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";

export const JOB_TYPES = ["provision", "status", "set-customer-key", "upgrade", "resume"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export class JobSignRefused extends Error {}

export interface JobSigner { key: KeyObject; kid: string; typ: string; maxLifetimeS: number }

export interface JobRequest {
  type: JobType;
  organisationId: string;
  estateId: string | null; // null only for provision
  userId?: string | null; // only for set-customer-key
  payload?: string; // for set-customer-key, the D10 ciphertext text; sent exactly as given
  proof?: string; // only for set-customer-key (D4b); obtained elsewhere
  lifetimeS: number;
}

const refuse = (why: string): never => { throw new JobSignRefused(why); };

export function jobSignerFromEnv(env: Record<string, string | undefined> = process.env): JobSigner {
  const need = (name: string): string => {
    const v = env[name];
    return v && !v.includes("[placeholder]") ? v : refuse(`${name} is not set`);
  };
  const lifetime = need("FF_ESTATE_JOB_MAX_LIFETIME_S");
  if (!/^[1-9][0-9]*$/.test(lifetime)) refuse("FF_ESTATE_JOB_MAX_LIFETIME_S is not a positive integer");
  const der = Buffer.from(need("FF_ESTATE_JOB_SIGNING_KEY"), "base64");
  let key: KeyObject;
  try { key = createPrivateKey({ key: der, format: "der", type: "pkcs8" }); } catch {
    return refuse("FF_ESTATE_JOB_SIGNING_KEY is not a base64 PKCS8 key"); // the value is never put in a message
  }
  if (key.asymmetricKeyType !== "ed25519") refuse("FF_ESTATE_JOB_SIGNING_KEY is not an Ed25519 key");
  return { key, kid: need("FF_ESTATE_JOB_KID"), typ: need("FF_ESTATE_JOB_TYP"), maxLifetimeS: Number(lifetime) };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** The signed job. A fresh job_id and nonce every time. */
export function signJob(req: JobRequest, signer: JobSigner, nowS: number): string {
  if (!(JOB_TYPES as readonly string[]).includes(req.type)) refuse("unknown job type");
  const org = req.organisationId; // the grammar of the handoff protocol section 2, as the worker checks it
  if (!(org.length <= 128 && /^org-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(org))) refuse("bad organisation id");
  const forUser = req.type === "set-customer-key";
  const userId = req.userId ?? null;
  if ((req.type === "provision") !== (req.estateId === null)) refuse("estate_id is null exactly for provision");
  if (forUser !== (userId !== null)) refuse("user_id is set exactly for set-customer-key");
  if (userId !== null && !(userId.length <= 128 && /^usr-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(userId))) refuse("bad user id");
  if (forUser ? !req.payload || !req.proof : req.payload !== undefined || req.proof !== undefined) {
    refuse("set-customer-key, and only it, carries a payload and a proof");
  }
  if (!Number.isSafeInteger(req.lifetimeS) || req.lifetimeS <= 0 || req.lifetimeS > signer.maxLifetimeS) refuse("bad lifetime");
  const claims = {
    job_id: randomUUID(), type: req.type, aud: "ff-estate-worker", organisation_id: req.organisationId, user_id: userId,
    estate_id: req.estateId, payload: req.payload, nonce: randomBytes(24).toString("base64url"), iat: nowS,
    exp: nowS + req.lifetimeS, proof: req.proof,
  };
  const input = `${b64({ alg: "EdDSA", typ: signer.typ, kid: signer.kid })}.${b64(claims)}`;
  return `${input}.${sign(null, Buffer.from(input), signer.key).toString("base64url")}`;
}
