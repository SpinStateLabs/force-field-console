// Test fixtures for the image-eligibility gate. Keys are generated at run time; digests are plain counters.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../../worker-service/src/store";
import { EligibilityGate, FilePinStore } from "../../worker-service/src/eligibility";
import type { Alert, DeploySuppliedPin, EstateFacts, ImageFacts, IndexSource } from "../../worker-service/src/eligibility";
import { INDEX_PAYLOAD_TYPE } from "../../worker-service/src/eligibility/types";

export const NOW = new Date("2026-12-20T12:00:00Z");
export const iso = (msFromNow: number): string => new Date(NOW.getTime() + msFromNow).toISOString().replace(".000Z", "Z");
export const H = 3600_000;

/** A plain digest fixture: sha256: followed by the counter in 64 hex digits. */
export const d = (n: number): string => `sha256:${n.toString(16).padStart(64, "0")}`;

export interface Signer { keyid: string; epoch: number; priv: KeyObject; x: string }
export function signer(keyid: string, epoch: number): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");
  return { keyid, epoch, priv: privateKey, x };
}

/** An independent RFC 8785 serializer for the fixture shapes (strings, safe integers, booleans, null, arrays, objects). */
export function jcs(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`).join(",")}}`;
}

export function policy(active: Signer[], over: Record<string, unknown> = {}, revoked: Signer[] = []): Buffer {
  const all = [...revoked, ...active].sort((a, b) => a.epoch - b.epoch);
  const p: Record<string, unknown> = {
    type: "ff.estate-trust-policy.v1",
    keys: all.map((s) => ({ keyid: s.keyid, public_key: s.x, epoch: s.epoch })),
    signing_key_id: active[active.length - 1]?.keyid ?? "none",
    revoked_key_ids: revoked.map((s) => s.keyid),
    threshold: 1,
    max_ttl_s: 6 * 3600,
    skew_s: 300,
    reissue_interval_s: 3600,
    genesis_seq: 1,
    adapt_caddy_digest: d(900),
    ignored_withdrawals: [],
    reattest_c0: null,
    ...over,
  };
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  return Buffer.from(JSON.stringify(p));
}

export function entry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    digest: d(1), source_rev: "rev1", release_seq: 1, stage: "F", case: "A", allowlist_digest: d(100),
    floor_version: 1, state: "eligible", withdrawn_ref: null, reads: ["f1"], writes: ["f1"], rollback_bound: 1,
    not_reversible: [], proof: { d6: "ref-d6" }, canary_ref: "canary-1", ...over,
  };
}

export function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "ff.estate-release-index.v1", seq: 1, issued_at: iso(-H), expires: iso(5 * H), floor: 1,
    baseline_formats_digest: d(200), d9_determination_ref: "d9-det-1", d9_resolution_ref: null,
    entries: [entry()], withdrawn_digests: [], ...over,
  };
}

export const pae = (type: string, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${body.length} `), body]);

export interface EnvOpts { type?: string; signType?: string; keyids?: (string | undefined)[]; extra?: Record<string, unknown> }
/** A DSSE envelope over raw payload bytes, one signature per signer. */
export function envelopeOf(body: Buffer, signers: Signer[], o: EnvOpts = {}): Buffer {
  const type = o.type ?? INDEX_PAYLOAD_TYPE;
  const signatures = signers.map((s, i) => {
    const sig = sign(null, pae(o.signType ?? type, body), s.priv).toString("base64");
    const keyid = o.keyids ? o.keyids[i] : s.keyid;
    return keyid === undefined ? { sig } : { keyid, sig };
  });
  return Buffer.from(JSON.stringify({ payloadType: type, payload: body.toString("base64"), signatures, ...o.extra }));
}

export const index = (p: Record<string, unknown>, signers: Signer[], o: EnvOpts = {}): Buffer =>
  envelopeOf(Buffer.from(jcs(p)), signers, o);

export class MemSource implements IndexSource {
  constructor(public items: Uint8Array[] = [], public broken = false) {}
  async read(): Promise<Uint8Array[]> {
    if (this.broken) throw new Error("registry unreachable");
    return this.items;
  }
}

export class MemImages implements ImageFacts {
  labels = new Map<string, { stage: string; case: string } | "throw">();
  async label(digest: string) {
    const l = this.labels.get(digest);
    if (l === "throw") throw new Error("registry unreachable");
    return l ?? { stage: "F", case: "A" };
  }
}

export class MemEstates implements EstateFacts {
  live = new Map<string, string | null | "throw">();
  priv = new Map<string, number | "throw">();
  async liveImage(estate: string) {
    const v = this.live.get(estate);
    if (v === "throw") throw new Error("fly api unreachable");
    return v ?? null;
  }
  async privateAddressCount(estate: string) {
    const v = this.priv.get(estate);
    if (v === "throw") throw new Error("fly api unreachable");
    return v ?? 0;
  }
}

export interface RigOpts {
  policy?: Buffer | null; ceiling?: number | null; source?: MemSource | null; clockCheck?: (() => boolean) | null;
  deploy?: DeploySuppliedPin; now?: Date; alertThrows?: boolean;
}

/** One worker volume: the store (with its audit log) and the pin file, in a temp directory. */
export class Volume {
  db: ReturnType<typeof openStore>;
  pinPath: string;
  constructor(public dir: string) {
    this.db = openStore(join(dir, "worker.db"));
    this.pinPath = join(dir, "elig-pin.json");
  }
  losePin(): void { if (existsSync(this.pinPath)) rmSync(this.pinPath); }
  close(): void { this.db.close(); }
}

export function gateOn(vol: Volume, k: Signer[], o: RigOpts = {}) {
  const alerts: Alert[] = [];
  const source = o.source === null ? undefined : (o.source ?? new MemSource());
  const images = new MemImages();
  const estates = new MemEstates();
  const gate = new EligibilityGate({
    db: vol.db,
    pinStore: new FilePinStore(vol.pinPath),
    source,
    trust: { policy: o.policy === undefined ? policy(k) : o.policy, floorCeiling: o.ceiling === undefined ? 10 : o.ceiling },
    clock: { now: () => o.now ?? NOW },
    clockCheck: o.clockCheck === null ? undefined : (o.clockCheck ?? (() => true)),
    images,
    estates,
    alert: (a) => { alerts.push(a); if (o.alertThrows) throw new Error("alert sink down"); },
    deploySupplied: o.deploy,
  });
  return { gate, alerts, source: source as MemSource, images, estates };
}

export const prov = (image: string = d(1), estate = "e1") => ({ action: "provision" as const, estate, image });
export const upg = (image: string, estate = "e1") => ({ action: "upgrade" as const, estate, image });
