// The moved 13-step machine's data (C-W4-52). Ported unchanged from the Console: src/lib/estates.ts (steps,
// self-agents, limits, in-machine scripts) and src/lib/fly.ts (machine config). The Console's copy stays until
// C-W4-21; tests/worker-service/provision/parity.test.ts fails when the two drift. No runtime dependencies.

import { createHash } from "node:crypto";

export const STEPS = [
  "create_app",
  "allocate_ips",
  "create_volume",
  "set_base_secrets",
  "create_machine",
  "wait_boot",
  "bootstrap",
  "provision_sentinel",
  "provision_gateway",
  "provision_crosswalk",
  "arm",
  "wait_armed",
  "done",
] as const;
export type EstateStep = (typeof STEPS)[number];

export const SELF_GRANTOR = "Founder & CTO, Spin State Labs";
export const SELF_OWNER = "Spin State Labs (platform self-agent)";
export const SELF_AGENTS: { id: string; step: EstateStep; secret: string }[] = [
  { id: "conformance-sentinel", step: "provision_sentinel", secret: "FIELD_SENTINEL_SELF_TOKEN" },
  { id: "force-gateway", step: "provision_gateway", secret: "FIELD_GATEWAY_SELF_TOKEN" },
  { id: "compliance-crosswalk", step: "provision_crosswalk", secret: "FIELD_CROSSWALK_SELF_TOKEN" },
];
export const MAX_ATTEMPTS = 6;
export const MAX_AUTO_PROVISION_RETRIES = 3;
export const PROVISION_RETRY_BASE_MS = 60 * 60_000;
export const MAX_POLLS = 90;
export const LEASE_MS = 25000;
export const MAX_LOG = 60;
/** The source worker's loop budget (src/lib/worker.ts). A job still open when it is spent is picked up by resume(). */
export const WORKER_BUDGET_MS = 12 * 60 * 1000;
export const DEFAULT_ROSTER = { allowed_scope: [] as string[], max_ttl_days: 30, max_spend_usd: null as number | null };
export type RosterRow = typeof DEFAULT_ROSTER;

/** Same derivation as the source, keyed by organisation id. Host naming is C-W4-19's. */
export function newAppName(organisationId: string): string {
  return "ff-est-" + createHash("sha256").update("estate-app:" + organisationId).digest("hex").slice(0, 8);
}
export const newEstateId = (organisationId: string): string =>
  "est-" + createHash("sha256").update("estate-id:" + organisationId).digest("hex").slice(0, 16);

export const estateOrigin = (app: string): string => `https://${app}.fly.dev`;

/** src/lib/signer.ts, ported unchanged: the signer statement is at most SIGNER_MAX characters (UTF-16 code units);
 *  it names the grantor when that is safe identity text and the whole statement fits, else a stable account ref. */
export const SIGNER_MAX = 200;
export const IDENTITY_MAX = 254;
const SIGNER_PREFIX = "Force-Field estate key for ";
const SIGNER_SUFFIX = " (provisioned by Spin State Labs — standing attestation)";
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LONE_SURROGATE = /\p{Cs}/u;
export const SIGNER_EMAIL_MAX = SIGNER_MAX - SIGNER_PREFIX.length - SIGNER_SUFFIX.length;

/** 1 to 254 characters; no control, format, line or paragraph separator character; no lone surrogate. */
export function isSafeIdentityText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > IDENTITY_MAX) return false;
  if (LONE_SURROGATE.test(value)) return false;
  return !UNSAFE_CHARS.test(value);
}

export function accountRef(accountId: string): string {
  const hex = String(accountId).toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length < 12) throw new Error("account id has fewer than 12 hex digits");
  return "account " + hex.slice(0, 12);
}

/** src/lib/estates.ts attestSigner(grantor, userId) = estateSigner(grantor, userId). */
export function attestSigner(grantor: string, accountId: string): string {
  if (isSafeIdentityText(grantor)) {
    const s = SIGNER_PREFIX + grantor + SIGNER_SUFFIX;
    if (s.length <= SIGNER_MAX) return s;
  }
  return SIGNER_PREFIX + accountRef(accountId) + SIGNER_SUFFIX;
}

/** The worker holds no Console account id: the fallback reference is the estate id's hex part (derived, stable). */
export const signerAccountId = (estateId: string): string => estateId.replace(/^est-/, "");

export const ROSTER_LIB_PY = `
import json, os, sys
import yaml
from delegation_authority.doa import load_roster
ROSTER = os.environ.get("FIELD_DOA_ROSTER") or "/data/doa-roster.yaml"
def customer_row(c):
    scopes = [s for s in (c.get("allowed_scope") or []) if s]
    if not scopes: return None
    row = {"grantor": c["grantor"], "allowed_scope": scopes, "max_ttl_days": int(c["max_ttl_days"]), "active": True}
    if c.get("max_spend_usd") is not None: row["max_spend_usd"] = float(c["max_spend_usd"])
    return row
def write_roster(rows):
    tmp = os.path.join(os.path.dirname(ROSTER) or ".", ".doa-roster.tmp")
    with open(tmp, "w") as f: yaml.safe_dump({"grantors": rows}, f, sort_keys=False, allow_unicode=True)
    os.chmod(tmp, 0o600)
    try:
        load_roster(tmp)
    except Exception as e:
        os.unlink(tmp)
        print(json.dumps({"error": "roster rejected by the estate's validator, live roster untouched: %s" % str(e)[:300]})); sys.exit(1)
    os.replace(tmp, ROSTER)
`;

export const BOOTSTRAP_PY = ROSTER_LIB_PY + `
import base64, hashlib, subprocess, importlib.resources as r
os.makedirs("/data/keys", exist_ok=True); os.makedirs("/data/manifests", exist_ok=True)
out = {"keys": {}, "manifests": []}
for name in ("ledger-anchor", "ledger-sign", "attest-sign"):
    priv = "/data/keys/%s.pem" % name
    if not os.path.exists(priv):
        p = subprocess.run([sys.executable, "/platform/tools/volume_admin.py", "keys", "generate", "--dir", "/data/keys", name], capture_output=True, text=True)
        if p.returncode != 0:
            print(json.dumps({"error": "keygen %s rc=%d: %s" % (name, p.returncode, p.stderr[-300:])})); sys.exit(1)
    pub = open("/data/keys/%s.pub.pem" % name).read()
    der = base64.b64decode("".join(l for l in pub.splitlines() if not l.startswith("-----")))
    out["keys"][name] = {"pub": pub, "fingerprint": hashlib.sha256(der[-32:]).hexdigest()}
pairs = (("conformance-sentinel", "conformance_sentinel"), ("force-gateway", "force_gateway"), ("compliance-crosswalk", "compliance_crosswalk"))
for mid, pkg in pairs:
    src = r.files(pkg) / "self_manifest.yaml"
    with open("/data/manifests/%s.yaml" % mid, "w") as f: f.write(src.read_text())
    out["manifests"].append(mid)
self_name = "Founder & CTO, Spin State Labs"; scopes = []
for mid, _ in pairs:
    m = yaml.safe_load(open("/data/manifests/%s.yaml" % mid))
    assert m["identity"]["principal"] == self_name, m["identity"]["principal"]
    for s in m["delegation"]["scope"]:
        if s not in scopes: scopes.append(s)
c = json.loads(sys.argv[1])
rows = [{"grantor": self_name, "allowed_scope": scopes, "max_ttl_days": 30, "active": True}]
crow = customer_row(c)
if crow: rows.append(crow)
write_roster(rows)
out["roster_rows"] = len(rows); out["customer_row"] = bool(crow)
import csv
owners_path = os.environ.get("FIELD_LIFECYCLE_ROSTER") or "/data/owners.csv"
owners_tmp = owners_path + ".tmp"
with open(owners_tmp, "w", newline="") as f:
    w = csv.writer(f, quoting=csv.QUOTE_ALL)
    w.writerow(["owner", "aliases"]); w.writerow([${JSON.stringify(SELF_OWNER)}, ""]); w.writerow([c["grantor"], ""])
os.chmod(owners_tmp, 0o600); os.replace(owners_tmp, owners_path)
out["owners"] = 2
print(json.dumps(out))
`;

export const PROVISION_SH = `
set -e
export FIELD_SHARED_SECRET="$0" FIELD_REGISTRY_URL=http://127.0.0.1:8001 FIELD_LEDGER_URL=http://127.0.0.1:8002 FIELD_DELEGATION_URL=http://127.0.0.1:8003 FIELD_GOVERNOR_URL=http://127.0.0.1:8006 FIELD_LIFECYCLE_URL=http://127.0.0.1:8012
id="$1"; owner="$2"
lifecycle provision --manifest "/data/manifests/$id.yaml" --owner "$owner" --domain platform --grantor "Founder & CTO, Spin State Labs" --ttl-days 30 --manifest-ref "/data/manifests/$id.yaml" --out "/tmp/prov-$id.json" > "/tmp/prov-$id.out" 2>&1 || {
  tail -c 300 "/tmp/prov-$id.out" || true
  python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print('steps:', [[s['step'], s['outcome'], str(s.get('detail') or '')[:200]] for s in d.get('steps', [])])" "/tmp/prov-$id.json" 2>/dev/null || true
  exit 1
}
python3 -c "import json,sys; d=json.load(open('/tmp/prov-'+sys.argv[1]+'.json')); print(json.dumps({'token_id': d['token_id'], 'ok': d.get('ok'), 'steps': [[s['step'], s['outcome']] for s in d.get('steps', [])]}))" "$id"
rm -f "/tmp/prov-$id.json"
`;

/** src/lib/renewal.ts: a mint-only renewal of one self-agent token. */
export const TOKEN_TTL_S = 30 * 86400 - 60; // under the roster row's max_ttl_days of 30

/** $1 = shared secret, $2 = self-agent id. Prints one JSON line with the new token id. */
export const RENEW_PY = `
import json, sys, urllib.error, urllib.request
import yaml
secret, agent = sys.argv[1], sys.argv[2]
m = yaml.safe_load(open("/data/manifests/%s.yaml" % agent))
body = {"agent_id": agent, "granted_by": "Founder & CTO, Spin State Labs", "scope": list(m["delegation"]["scope"]), "ttl_seconds": ${TOKEN_TTL_S}}
req = urllib.request.Request("http://127.0.0.1:8003/tokens", data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "x-field-auth": secret}, method="POST")
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        d = json.load(r)
except urllib.error.HTTPError as e:
    print(json.dumps({"error": "HTTP %d: %s" % (e.code, e.read()[:300].decode(errors="replace"))})); sys.exit(1)
print(json.dumps({"token_id": d["token_id"], "expires_at": d.get("expires_at")}))
`;

export function lastJsonLine(text: string): any | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.startsWith("{")) {
      try {
        return JSON.parse(lines[i]!);
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One health read's own time limit. */
export const HEALTH_FETCH_MS = 6000;

export async function healthJson(origin: string, path: string, fetchImpl: FetchLike): Promise<any | null> {
  try {
    const res = await fetchImpl(origin + path, { method: "GET", signal: AbortSignal.timeout(HEALTH_FETCH_MS) });
    if (res.status !== 200) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** The armed Phase F posture as the public health endpoints report it. */
export async function armedPosture(origin: string, fetchImpl: FetchLike): Promise<{ armed: boolean; ledger: any }> {
  const [ledger, gateway, attest] = await Promise.all([
    healthJson(origin, "/ledger/health", fetchImpl),
    healthJson(origin, "/gateway/health", fetchImpl),
    healthJson(origin, "/attest/health", fetchImpl),
  ]);
  const armed =
    ledger?.signing === "on" && ledger?.require_signing === true && ledger?.appendable === true &&
    gateway?.enforce === true && gateway?.tool_check === true &&
    attest?.signing === "on";
  return { armed, ledger };
}

/** `org` is the Fly organisation slug (not the customer organisation id). */
export interface FlyConfig { org: string; image: string; region: string; memory_mb: number }

/** Image and Fly organisation have no default: either unset or "[placeholder]" reads as null and nothing is made.
 *  Region and memory keep the source defaults (src/lib/fly.ts flyConfig). The Fly token is the adapter's, not read here. */
export function loadFlyConfig(env: Record<string, string | undefined> = process.env): FlyConfig | null {
  const value = (v: string | undefined) => (v && !v.includes("[placeholder]") ? v : null);
  const org = value(env.WORKER_FLY_ORG_SLUG);
  const image = value(env.WORKER_FLY_ESTATE_IMAGE);
  if (!org || !image) return null;
  const mem = Number(env.WORKER_FLY_ESTATE_MEMORY_MB ?? 2048);
  return { org, image, region: env.WORKER_FLY_REGION || "yyz", memory_mb: Number.isFinite(mem) && mem >= 1024 ? mem : 2048 };
}

export type MachineConfig = {
  image: string;
  env?: Record<string, string>;
  services?: any[];
  checks?: Record<string, any>;
  mounts?: { volume: string; path: string; name?: string }[];
  guest?: { cpu_kind: string; cpus: number; memory_mb: number };
  restart?: { policy: "no" | "always" | "on-failure"; max_retries?: number };
  metadata?: Record<string, string>;
};

export interface EstateTags { profile: string; organisationId: string }

export const estateMetadata = (t: EstateTags): Record<string, string> =>
  ({ "ff-portal": "estate", profile: t.profile, org: t.organisationId });


/** src/lib/fly.ts estateMachineConfig; the only change is the metadata (C-W4-52). */
export function estateMachineConfig(
  cfg: FlyConfig,
  volume_id: string,
  posture: "boot" | "armed",
  signer: string,
  tags: EstateTags,
): MachineConfig {
  const env: Record<string, string> = {
    FIELD_DATA_DIR: "/data",
    FIELD_SENTINEL_MODE: "enforce",
    FIELD_LEDGER_RETENTION_DAYS: "2555",
    FIELD_LEDGER_ANCHOR_KEY: "/data/keys/ledger-anchor.pem",
    FIELD_DOA_ROSTER: "/data/doa-roster.yaml",
    // Owner roster for the lifecycle sweep (orphan findings escalate only; the
    // scheduler never auto-kills). Bootstrap writes it; the first tick is a day out.
    FIELD_LIFECYCLE_ROSTER: "/data/owners.csv",
    FORCE_GATEWAY_SENTINEL_TIMEOUT: "30",
  };
  if (posture === "armed") {
    Object.assign(env, {
      FIELD_LEDGER_SIGN_KEY: "/data/keys/ledger-sign.pem",
      FIELD_LEDGER_REQUIRE_SIGNING: "1",
      FIELD_ATTEST_SIGNER: signer,
      FIELD_ATTEST_SIGN_KEY: "/data/keys/attest-sign.pem",
      FORCE_GATEWAY_ENFORCE: "1",
      FORCE_GATEWAY_TOOL_CHECK: "1",
    });
  }
  const check = (path: string) => ({
    type: "http",
    port: 8080,
    path,
    method: "GET",
    interval: "30s",
    timeout: "5s",
    grace_period: "60s",
  });
  return {
    image: cfg.image,
    env,
    services: [
      {
        protocol: "tcp",
        internal_port: 8080,
        autostop: "off",
        autostart: true,
        min_machines_running: 1,
        ports: [
          { port: 80, handlers: ["http"], force_https: true },
          { port: 443, handlers: ["tls", "http"] },
        ],
      },
    ],
    checks: {
      registry: check("/registry/health"),
      ledger: check("/ledger/health"),
      sentinel: check("/sentinel/health"),
    },
    mounts: [{ volume: volume_id, path: "/data", name: "ff_data" }],
    guest: { cpu_kind: "shared", cpus: 1, memory_mb: cfg.memory_mb },
    restart: { policy: "always" },
    metadata: estateMetadata(tags),
  };
}
