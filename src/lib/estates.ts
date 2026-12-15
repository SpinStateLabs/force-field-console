// Force-Field Console — dedicated estates.
//
// One Fly.io app per paying account (`ff-est-<8 hex>`), created and armed by
// a resumable state machine: every step is idempotent, short (one or two Fly
// calls), and recorded on the estate blob "estates/<user_id>" so a step can be
// driven by the dashboard's poll, by the scheduled tick, or by a retry after an
// error. The posture that results is the Phase F product posture of the
// public sandbox (ledger per-event signing REQUIRED, served attestations
// signed, gateway enforce + tool check, DOA roster mint gate).
//
// Secrets: the estate's shared secret is DERIVED (HMAC of ESTATE_SECRET_MASTER
// over the app name) so nothing per-estate is stored; self-agent token ids are
// minted in the estate and pushed straight into Fly secrets, never persisted
// here; the customer's Anthropic key goes to Fly secrets and is never stored.
// Only PUBLIC keys leave the estate (kept on the record so the customer can
// verify their ledger and attestations off-box).

import { createHash, createHmac } from "node:crypto";
import { env, portalStore } from "./store";
import type { User } from "./users";
import { trialInfo } from "./trial";
import { withUserLock } from "./locks";
import { PARKED_NOTE, mayRunEstateFor } from "./paid";
import { FlyError, estateMachineConfig, estateOrigin, flyConfig, withAutostart, type FetchLike, type FlyClient, type MachineConfig } from "./fly";

export type EstateStatus = "pending_manual" | "provisioning" | "ready" | "suspended" | "error";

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

export type RosterRow = {
  allowed_scope: string[];
  max_ttl_days: number;
  max_spend_usd: number | null;
};

/** The scheduled tick's last look at a ready estate: never a trigger for destruction, only a flag. */
export type EstateHealth = { ok: boolean; checked_at: string; note: string };

/** A resume the tick still owes a paying customer (bounded retries with backoff, then flagged for an operator). */
export type ResumePending = { since: string; attempts: number; last_error: string; next_retry_at: string | null; failed: boolean };

export type SuspendPending = {
  reason: string;
  since: string;
  attempts: number;
  /** Fixed generic text; the underlying error is only ever logged server-side. */
  last_error: string;
  next_retry_at: string | null;
  /** Retries exhausted (MAX_SUSPEND_RETRIES): needs an operator; the tick stops retrying. */
  failed: boolean;
};

export type Estate = {
  user_id: string;
  app: string;
  region: string;
  status: EstateStatus;
  step: EstateStep;
  attempts: number;
  polls: number;
  error: string | null;
  log: { at: string; step: string; note: string }[];
  volume_id: string | null;
  machine_id: string | null;
  ips: string[];
  url: string | null;
  grantor: string;
  roster: RosterRow;
  public_keys: Record<string, string>;
  fingerprints: Record<string, string>;
  self_agents: Record<string, { provisioned_at: string }>;
  posture: { enforce: boolean; tool_check: boolean; require_signing: boolean; attest_signing: boolean } | null;
  anthropic_key_set_at: string | null;
  /** The engine image the machine runs (recorded at launch/upgrade; null on records older than this field). */
  image: string | null;
  /** r6 C2: an image upgrade that could not START the stopped machine of an owner who may not run an estate; the tick
   *  looks at it again after UPGRADE_DEFER_MS (never blocking the rollout of other estates meanwhile). */
  upgrade_deferred?: { image: string; at: string } | null;
  /** When a provisioning step first waited on a machine in a transient state; null once the machine has settled. */
  transitioning_since?: string | null;
  health: EstateHealth | null;
  /** An image that failed to reach the armed posture on this estate; the tick will not retry it. */
  upgrade_failed_image: string | null;
  suspended_from: EstateStatus | null;
  /**
   * A suspension that was decided but whose machine stop failed. The estate is NOT
   * marked suspended (the machine is still running and billing), the gateway refuses
   * it meanwhile, and the scheduled tick retries the stop until it succeeds.
   */
  suspend_pending?: SuspendPending | null;
  resume_pending?: ResumePending | null;
  /**
   * Audit H2: automatic retries of a provisioning that exhausted MAX_ATTEMPTS. `count` retries done so far;
   * `next_retry_at` when the tick may retry it next (null: no automatic retry left or pending).
   */
  provision_retry?: ProvisionRetry | null;
  /**
   * Queued by a Stripe TEST-mode grant (src/lib/billing.ts provisioningAllowed): stays pending_manual and is never
   * promoted to provisioning, even when Fly is configured, until a live-mode grant releases it. No Fly spend.
   */
  test_hold?: boolean;
  lease_until: string | null;
  worker_until: string | null;
  created_at: string;
  updated_at: string;
  ready_at: string | null;
  suspended_at: string | null;
};

export const SELF_GRANTOR = "Founder & CTO, Spin State Labs";
export const SELF_OWNER = "Spin State Labs (platform self-agent)";
export const SELF_AGENTS: { id: string; step: EstateStep; secret: string }[] = [
  { id: "conformance-sentinel", step: "provision_sentinel", secret: "FIELD_SENTINEL_SELF_TOKEN" },
  { id: "force-gateway", step: "provision_gateway", secret: "FIELD_GATEWAY_SELF_TOKEN" },
  { id: "compliance-crosswalk", step: "provision_crosswalk", secret: "FIELD_CROSSWALK_SELF_TOKEN" },
];
export const MAX_ATTEMPTS = 6;
export type ProvisionRetry = { count: number; next_retry_at: string | null };
/** Audit H2: a provisioning that failed MAX_ATTEMPTS times is retried by the tick at most this many times... */
export const MAX_AUTO_PROVISION_RETRIES = 3;
/** ...after a backoff of PROVISION_RETRY_BASE_MS * 2^count (1 h, 2 h, 4 h); then only the dashboard or an operator retries. */
export const PROVISION_RETRY_BASE_MS = 60 * 60_000;
export const MAX_POLLS = 90;
export const LEASE_MS = 25000;
export const MAX_LOG = 60;
export const DEFAULT_ROSTER: RosterRow = { allowed_scope: [], max_ttl_days: 30, max_spend_usd: null };

export class EstateError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// --- records ------------------------------------------------------------------

export function estateKey(userId: string): string {
  return "estates/" + userId;
}

/**
 * Audit copy of an estate record its owner released (src/lib/release.ts; its keys are then refused, there is no shared route), one per
 * released record: "released_estates/<user id>/<the record's created_at>". It is also the record's TOMBSTONE:
 * saveEstate refuses to re-create a record whose created_at has one. A record queued later (a new
 * subscription) has a new created_at and is unaffected.
 */
export const RELEASED_ESTATES_PREFIX = "released_estates/";
export function releasedEstateKey(userId: string, createdAt: string): string {
  return RELEASED_ESTATES_PREFIX + userId + "/" + String(createdAt).replace(/[^0-9A-Za-z]/g, "-");
}

export async function getEstate(userId: string): Promise<Estate | null> {
  const store = await portalStore();
  return ((await store.get(estateKey(userId), { type: "json" })) as Estate | null) ?? null;
}

/**
 * Write the estate record. NOT a blind write: the stored record is re-read with its
 * etag, merged under the rules below and written conditionally (retried on a lost
 * race), so two writers of one record cannot silently undo each other.
 *
 * - Default (a worker or any step driver holding a possibly stale copy): SUSPEND
 *   WINS. If the stored record is suspended, or has a suspension pending, the
 *   caller's progress fields are kept but the suspension fields come from the
 *   store, and the caller's object is updated to match.
 * - `onlyIf`: checked against the STORED record on every attempt; when false nothing is
 *   written and false is returned.
 * - `owns` (suspend / resume / clearing a pending suspension: the writers that decide
 *   the suspension state): ONLY the named fields are taken from the caller's copy;
 *   everything else (status, lease, step, machine / volume facts a worker saved
 *   meanwhile) stays as stored. The log is merged.
 */
export async function saveEstate(e: Estate, now: Date = new Date(), opts: { owns?: readonly OwnedField[]; onlyIf?: (stored: Estate) => boolean } = {}): Promise<boolean> {
  e.updated_at = now.toISOString();
  if (e.log.length > MAX_LOG) e.log = e.log.slice(e.log.length - MAX_LOG);
  const store = await portalStore();
  const key = estateKey(e.user_id);
  for (let attempt = 0; attempt < 8; attempt++) {
    const read = await store.getWithEtag(key);
    const cur = read?.data as Estate | undefined;
    // The stored record is a DIFFERENT estate from the caller's copy: the caller's was released and a new one
    // was queued since (a record keeps its created_at for life). An old copy must never overwrite the new record.
    if (cur && cur.created_at !== e.created_at) {
      throw new EstateError(409, "estate_replaced", "This estate record was replaced by a newer one; nothing was written.");
    }
    // A write conditional on the STORED record (e.g. "the suspension is still pending"): skipped, not forced.
    if (cur && opts.onlyIf && !opts.onlyIf(cur)) return false;
    let out: Estate = e;
    if (cur) out = opts.owns ? mergeOwned(cur, e, opts.owns) : mergeSuspendWins(cur, e);
    // test_hold changes ONLY through an owned write (holdForTestMode / releaseTestHold): a whole-record write from a
    // copy read earlier keeps the STORED value, so a stale copy can neither bring back nor drop a hold (review r1 C2).
    if (cur && !(opts.owns ?? []).includes("test_hold")) {
      out = out === e ? { ...e } : out;
      if (cur.test_hold) out.test_hold = cur.test_hold;
      else out.test_hold = undefined;
    }
    // No stored record: this write would CREATE one. A copy of a record that its owner released
    // (src/lib/release.ts) must never bring it back: the released record's audit copy is its tombstone.
    if (!read && (await store.get(releasedEstateKey(e.user_id, e.created_at), { type: "json" }))) {
      throw new EstateError(409, "estate_released", "This estate was released; nothing was written.");
    }
    const ok = read ? await store.setJSONIfMatch(key, out, read.etag) : await store.setJSONIfNew(key, out);
    if (ok) {
      if (out !== e) Object.assign(e, out);
      return true;
    }
  }
  throw new EstateError(409, "estate_write_conflict", "The estate record kept changing underneath this write; try again.");
}

type OwnedField = "status" | "suspended_from" | "suspended_at" | "suspend_pending" | "health" | "machine_id" | "error" | "step" | "resume_pending" | "test_hold" | "transitioning_since";

/** A test-mode grant holds an existing, not-yet-running record (only that field is written; review r1 C1). */
export async function holdForTestMode(e: Estate, now: Date = new Date()): Promise<Estate> {
  e.test_hold = true;
  await saveEstate(e, now, { owns: ["test_hold"] });
  return (await getEstate(e.user_id)) ?? e;
}

/** A live-mode grant releases a test hold (only that field is written); the next driver then promotes the record. */
export async function releaseTestHold(e: Estate, now: Date = new Date()): Promise<Estate> {
  e.test_hold = undefined;
  await saveEstate(e, now, { owns: ["test_hold"] });
  return (await getEstate(e.user_id)) ?? e;
}
// transitioning_since: a suspension or a resume ends any wait on a machine that was changing state; the next step starts a fresh one
const OWN_SUSPEND: readonly OwnedField[] = ["status", "suspended_from", "suspended_at", "suspend_pending", "health", "resume_pending", "transitioning_since"];
const OWN_PENDING: readonly OwnedField[] = ["suspend_pending", "health"];
const OWN_RESUME: readonly OwnedField[] = ["status", "suspended_from", "suspended_at", "suspend_pending", "resume_pending", "health", "transitioning_since"];
const OWN_RESUME_PENDING: readonly OwnedField[] = ["resume_pending", "health"];

function mergeSuspendWins(cur: Estate, mine: Estate): Estate {
  const suspended = cur.status === "suspended";
  const pending = Boolean(cur.suspend_pending);
  if (!suspended && !pending) return mine;
  const out: Estate = { ...mine };
  if (suspended) {
    out.status = "suspended";
    out.suspended_at = cur.suspended_at;
    // The worker may have advanced the record (e.g. to ready) before the suspension landed.
    out.suspended_from = mine.status !== "suspended" && mine.status !== "pending_manual" ? mine.status : cur.suspended_from;
    out.lease_until = null;
  }
  if (pending && !mine.suspend_pending) {
    out.suspend_pending = cur.suspend_pending;
    out.health = cur.health;
  }
  return out;
}

function mergeOwned(cur: Estate, mine: Estate, owns: readonly OwnedField[]): Estate {
  const out: Estate = { ...cur };
  for (const f of owns) (out as any)[f] = (mine as any)[f] ?? null;
  // A suspension records the status the record had when it landed: the stored one, not a stale copy's.
  if (owns.includes("status") && mine.status === "suspended") out.suspended_from = cur.status !== "suspended" ? cur.status : cur.suspended_from;
  const seen = new Set(mine.log.map((l) => l.at + "|" + l.step + "|" + l.note));
  out.log = [...mine.log, ...cur.log.filter((l) => !seen.has(l.at + "|" + l.step + "|" + l.note))].sort((a, b) => a.at.localeCompare(b.at));
  if (out.log.length > MAX_LOG) out.log = out.log.slice(out.log.length - MAX_LOG);
  out.updated_at = mine.updated_at;
  return out;
}

export async function listEstates(): Promise<Estate[]> {
  const store = await portalStore();
  const { blobs } = await store.list({ prefix: "estates/" });
  const out: Estate[] = [];
  for (const b of blobs) {
    const e = (await store.get(b.key, { type: "json" })) as Estate | null;
    if (e) out.push(e);
  }
  return out;
}

export function logEstate(e: Estate, step: string, note: string, now: Date = new Date()): void {
  e.log.push({ at: now.toISOString(), step, note });
}

/**
 * Fly app name for a user: lowercase, digits, dashes; DETERMINISTIC (a hash of
 * the user id), so two racing writers of the same estate record (a webhook
 * redelivery, a concurrent driver) agree on one app instead of orphaning one.
 */
export function newAppName(userId: string): string {
  return "ff-est-" + createHash("sha256").update("estate-app:" + userId).digest("hex").slice(0, 8);
}

/** The estate's shared secret, derived — never stored. base64url, 43 chars. */
export function estateSecret(app: string, master: string | undefined = env("ESTATE_SECRET_MASTER")): string {
  if (!master) throw new EstateError(501, "provisioning_not_configured", "ESTATE_SECRET_MASTER is not set.");
  return createHmac("sha256", master).update("estate-secret:" + app).digest("base64url");
}

export function attestSigner(grantor: string): string {
  return `Force-Field estate key for ${grantor} (provisioned by Spin State Labs — standing attestation)`;
}

/**
 * Create the estate record for a paying user, or return the existing one (unchanged). `testHold`: the grant came
 * from a Stripe TEST-mode event without the opt-in; a NEW record is created as pending_manual with test_hold, which
 * advanceEstate never promotes, so no Fly resource is created for it.
 */
export async function queueEstate(user: User, now: Date = new Date(), opts: { testHold?: boolean } = {}): Promise<Estate> {
  const existing = await getEstate(user.id);
  if (existing) return existing;
  const held = opts.testHold === true;
  const configured = !held && flyConfig() !== null;
  const e: Estate = {
    user_id: user.id,
    app: newAppName(user.id),
    region: flyConfig()?.region ?? "yyz",
    status: configured ? "provisioning" : "pending_manual",
    step: "create_app",
    attempts: 0,
    polls: 0,
    error: null,
    log: [],
    volume_id: null,
    machine_id: null,
    ips: [],
    url: null,
    grantor: user.email,
    roster: { ...DEFAULT_ROSTER, allowed_scope: [] },
    public_keys: {},
    fingerprints: {},
    self_agents: {},
    posture: null,
    anthropic_key_set_at: null,
    image: null,
    health: null,
    upgrade_failed_image: null,
    suspended_from: null,
    suspend_pending: null,
    resume_pending: null,
    lease_until: null,
    worker_until: null,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    ready_at: null,
    suspended_at: null,
  };
  if (held) e.test_hold = true;
  logEstate(
    e,
    "queue",
    held
      ? "queued by a Stripe test-mode grant: held, no provisioning (STRIPE_TEST_MODE_PROVISIONING is not \"true\")"
      : configured
        ? "queued for automatic provisioning"
        : "queued; provisioning is not configured on this deployment (manual)",
    now,
  );
  // Create-only write: a concurrent creator (a webhook redelivery, a racing
  // driver) cannot overwrite a record that already exists — its record wins.
  const store = await portalStore();
  if (!(await store.setJSONIfNew(estateKey(user.id), e))) {
    return (await getEstate(user.id))!;
  }
  return e;
}

// --- in-machine scripts -----------------------------------------------------------

/**
 * Shared by the bootstrap and roster scripts. The estate's DOA roster is
 * FAIL-CLOSED: a row with no scopes (or any other invalid row) makes the whole
 * file invalid and the delegation service then refuses EVERY mint with 503 —
 * including the platform self-agents (the live rehearsal of 2026-09-14 failed
 * at `lifecycle provision` for exactly this: the customer's default row had an
 * empty scope list). So: a customer row is written only once it has scopes,
 * and the file is validated with the estate's own loader before it replaces
 * the live roster. The roster path is the one the delegation service reads
 * (FIELD_DOA_ROSTER, inherited by exec; /data/doa-roster.yaml on an estate).
 */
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

/** argv[1] = JSON {grantor, allowed_scope, max_ttl_days, max_spend_usd}. Prints one JSON line. */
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

/** argv[1] = JSON row (grantor, allowed_scope, max_ttl_days, max_spend_usd): replace that grantor's row, keep the rest. */
export const ROSTER_PY = ROSTER_LIB_PY + `
c = json.loads(sys.argv[1])
doc = yaml.safe_load(open(ROSTER)) if os.path.exists(ROSTER) else {"grantors": []}
rows = [x for x in ((doc or {}).get("grantors") or []) if x.get("grantor") != c["grantor"]]
crow = customer_row(c)
if crow: rows.append(crow)
write_roster(rows)
print(json.dumps({"roster_rows": len(rows), "customer_row": bool(crow)}))
`;

/** $0 = shared secret, $1 = self-agent id, $2 = owner. Prints one JSON line with the token id; on failure, the report's steps. */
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

// --- helpers ---------------------------------------------------------------------

/** Replace every occurrence of a secret in captured output before it is logged, stored or served. */
export function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret || !text) return text ?? "";
  return text.split(secret).join("[redacted]");
}

export function lastJsonLine(text: string): any | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("{")) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

export async function healthJson(origin: string, path: string, fetchImpl: FetchLike = fetch): Promise<any | null> {
  try {
    const res = await fetchImpl(origin + path, { method: "GET", signal: AbortSignal.timeout(6000) });
    if (res.status !== 200) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function validateRoster(input: any): RosterRow {
  const scopes = input?.allowed_scope;
  if (!Array.isArray(scopes) || scopes.length > 64) throw new EstateError(400, "bad_roster", "allowed_scope must be a list of at most 64 scope strings.");
  const cleaned: string[] = [];
  for (const s of scopes) {
    if (typeof s !== "string") throw new EstateError(400, "bad_roster", "Every scope must be a string.");
    const t = s.trim();
    if (!t || t.length > 120 || /[\u0000-\u001f\u007f]/.test(t)) throw new EstateError(400, "bad_roster", "Scopes are 1–120 printable characters.");
    if (!cleaned.includes(t)) cleaned.push(t);
  }
  const ttl = Number(input?.max_ttl_days);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 365) throw new EstateError(400, "bad_roster", "max_ttl_days must be an integer from 1 to 365.");
  let spend: number | null = null;
  if (input?.max_spend_usd !== null && input?.max_spend_usd !== undefined && input?.max_spend_usd !== "") {
    spend = Number(input.max_spend_usd);
    if (!Number.isFinite(spend) || spend <= 0 || spend > 1_000_000) throw new EstateError(400, "bad_roster", "max_spend_usd must be a positive number (or empty for no ceiling).");
  }
  return { allowed_scope: cleaned, max_ttl_days: ttl, max_spend_usd: spend };
}

export function validateAnthropicKey(key: any): string {
  if (typeof key !== "string") throw new EstateError(400, "bad_key", "key must be a string.");
  const k = key.trim();
  if (!/^sk-ant-[A-Za-z0-9_-]{30,220}$/.test(k)) throw new EstateError(400, "bad_key", "That does not look like an Anthropic API key (sk-ant-…).");
  return k;
}

// --- the state machine ----------------------------------------------------------

export type AdvanceOutcome = "progressed" | "waiting" | "done" | "error" | "idle";
export type AdvanceResult = { estate: Estate; outcome: AdvanceOutcome; note: string };

function nextStep(e: Estate, note: string, now: Date): void {
  const i = STEPS.indexOf(e.step);
  logEstate(e, e.step, note, now);
  e.step = STEPS[Math.min(i + 1, STEPS.length - 1)];
  e.attempts = 0;
  e.polls = 0;
  e.error = null;
}

/**
 * Run ONE provisioning step. Safe to call from several drivers: a short lease
 * on the record keeps two callers from running the same step at once, and each
 * step checks Fly for what already exists before creating anything.
 */
export async function advanceEstate(
  e: Estate,
  fly: FlyClient | null,
  opts: { now?: Date; fetchImpl?: FetchLike } = {},
): Promise<AdvanceResult> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cfg = flyConfig();

  if (e.test_hold) {
    return { estate: e, outcome: "idle", note: "held: queued by a Stripe test-mode grant; a live-mode grant releases it" };
  }
  // Review #29 r5 B1: THE choke point of every provisioning driver (POST /api/estate/advance and /retry, the background
  // worker, the tick's pending list). A record whose owner may not run an estate (mayRunEstate: active AND this
  // subscription paid) is parked: no Fly call, no state change, one fixed note.
  if ((e.status === "provisioning" || e.status === "pending_manual") && !(await mayRunEstateFor(e.user_id))) {
    return { estate: e, outcome: "idle", note: PARKED_NOTE };
  }
  if (e.status === "pending_manual" && fly && cfg) {
    e.status = "provisioning";
    logEstate(e, "queue", "provisioning became configured; starting", now);
    await saveEstate(e, now);
  }
  if (e.status !== "provisioning") return { estate: e, outcome: "idle", note: `estate is ${e.status}` };
  if (e.suspend_pending) return { estate: e, outcome: "idle", note: "a suspension is pending; not provisioning further" };
  if (!fly || !cfg) return { estate: e, outcome: "idle", note: "provisioning is not configured on this deployment" };
  if (e.lease_until && new Date(e.lease_until).getTime() > now.getTime()) {
    return { estate: e, outcome: "waiting", note: "another driver holds the step lease" };
  }
  if (e.step === "done") {
    e.status = "ready";
    e.provision_retry = null;
    await saveEstate(e, now);
    return { estate: e, outcome: "done", note: "ready" };
  }

  // Take the lease with a write CONDITIONAL on the stored record (CX3): the check above saw only this
  // caller's copy, and two drivers (tick + dashboard) holding lease-free copies must not both pass it and
  // both create a volume / machine. The loser (or a caller whose copy is behind the store) waits.
  const step = e.step;
  e.lease_until = new Date(now.getTime() + LEASE_MS).toISOString();
  const leased = await saveEstate(e, now, {
    onlyIf: (cur) =>
      cur.status === "provisioning" && !cur.suspend_pending && cur.step === step && !(cur.lease_until && new Date(cur.lease_until).getTime() > now.getTime()),
  });
  if (!leased) {
    const cur = await getEstate(e.user_id);
    if (cur) Object.assign(e, cur);
    return { estate: e, outcome: "waiting", note: "another driver holds the step lease" };
  }
  const origin = estateOrigin(e.app);
  const signer = attestSigner(e.grantor);

  try {
    switch (step) {
      case "create_app": {
        await fly.createApp(e.app);
        nextStep(e, `app ${e.app} present in org ${cfg.org}`, now);
        break;
      }
      case "allocate_ips": {
        const have = await fly.listIps(e.app);
        const types = new Set(have.map((i) => i.type.toLowerCase()));
        const addrs = have.map((i) => i.address);
        if (![...types].some((t) => t.includes("v4"))) addrs.push(await fly.allocateIp(e.app, "shared_v4"));
        if (![...types].some((t) => t === "v6" || t.includes("v6"))) addrs.push(await fly.allocateIp(e.app, "v6"));
        e.ips = addrs.filter(Boolean);
        nextStep(e, `public IPs: ${e.ips.length}`, now);
        break;
      }
      case "create_volume": {
        if (!e.volume_id) {
          const vols = await fly.listVolumes(e.app);
          const existing = vols.find((v) => v.name === "ff_data");
          e.volume_id = existing ? existing.id : (await fly.createVolume(e.app, "ff_data", 1)).id;
        }
        nextStep(e, `volume ${e.volume_id} (ff_data, 1 GB, ${cfg.region})`, now);
        break;
      }
      case "set_base_secrets": {
        await fly.setSecrets(e.app, { FIELD_SHARED_SECRET: estateSecret(e.app) });
        nextStep(e, "FIELD_SHARED_SECRET set (derived; not stored in the console)", now);
        break;
      }
      case "create_machine": {
        if (!e.machine_id) {
          const machines = await fly.listMachines(e.app);
          const existing = machines.find((m) => m.name === "estate");
          if (existing) {
            e.machine_id = existing.id;
            e.image = existing.config?.image ?? cfg.image;
          } else {
            e.machine_id = (await fly.createMachine(e.app, "estate", estateMachineConfig(cfg, e.volume_id!, "boot", signer))).id;
            e.image = cfg.image;
          }
        }
        nextStep(e, `machine ${e.machine_id} launched from ${e.image ?? cfg.image} (observer posture for bootstrap)`, now);
        break;
      }
      case "wait_boot": {
        const [reg, led, del] = await Promise.all([
          healthJson(origin, "/registry/health", fetchImpl),
          healthJson(origin, "/ledger/health", fetchImpl),
          healthJson(origin, "/delegation/health", fetchImpl),
        ]);
        if (reg && led && del) {
          nextStep(e, `estate answering at ${origin} (build ${led.build_sha ?? "?"})`, now);
        } else {
          e.polls += 1;
          if (e.polls > MAX_POLLS) throw new EstateError(504, "boot_timeout", "the estate did not become healthy in time");
          e.lease_until = null;
          await saveEstate(e, now);
          return { estate: e, outcome: "waiting", note: `booting (poll ${e.polls})` };
        }
        break;
      }
      case "bootstrap": {
        const row = { grantor: e.grantor, ...e.roster };
        const r = await fly.exec(e.app, e.machine_id!, ["python3", "-c", BOOTSTRAP_PY, JSON.stringify(row)], 25);
        const out = lastJsonLine(r.stdout);
        if (r.exit_code !== 0 || !out || out.error) {
          throw new EstateError(502, "bootstrap_failed", `bootstrap rc=${r.exit_code}: ${(out?.error ?? r.stderr ?? r.stdout).toString().slice(-300)}`);
        }
        for (const [name, k] of Object.entries<any>(out.keys ?? {})) {
          e.public_keys[name] = String(k.pub ?? "");
          e.fingerprints[name] = String(k.fingerprint ?? "");
        }
        nextStep(e, `keys ${Object.keys(out.keys ?? {}).join(", ")}; manifests ${(out.manifests ?? []).length}; roster rows ${out.roster_rows} (customer row ${out.customer_row ? "present" : "omitted until it has scopes"})`, now);
        break;
      }
      case "provision_sentinel":
      case "provision_gateway":
      case "provision_crosswalk": {
        const agent = SELF_AGENTS.find((a) => a.step === step)!;
        const secret = estateSecret(e.app);
        const r = await fly.exec(e.app, e.machine_id!, ["sh", "-c", PROVISION_SH, secret, agent.id, SELF_OWNER], 25);
        const out = lastJsonLine(r.stdout);
        if (r.exit_code !== 0 || !out?.token_id) {
          // The exec environment carries the shared secret; never let captured output leak it.
          throw new EstateError(502, "self_agent_failed", `provision ${agent.id} rc=${r.exit_code}: ${redactSecret((r.stdout + r.stderr).slice(-300), secret)}`);
        }
        await fly.setSecrets(e.app, { [agent.secret]: String(out.token_id) });
        e.self_agents[agent.id] = { provisioned_at: now.toISOString() };
        nextStep(e, `${agent.id} registered, capped and tokened (30 d); ${agent.secret} set`, now);
        break;
      }
      case "arm": {
        const { launched } = await updateMachineGuarded(e, fly, () => estateMachineConfig(cfg, e.volume_id!, "armed", signer));
        if (!launched) {
          // r7 F3: the owner stopped qualifying while this step ran; the armed config is staged (skip_launch). The step stays
          // at arm (the provisioning gate parks the record) and is re-run, with a launch, once the owner qualifies again.
          logEstate(e, "arm", "armed config staged on the stopped machine (not started: the subscription may not run an estate); re-run when it may", now);
          await saveEstate(e, now);
          return { estate: e, outcome: "idle", note: PARKED_NOTE };
        }
        e.posture = { enforce: true, tool_check: true, require_signing: true, attest_signing: true };
        nextStep(e, "machine updated to the armed posture (signing required, attest signing, gateway enforce + tool check); restarting", now);
        break;
      }
      case "wait_armed": {
        const { armed, ledger: led } = await armedPosture(origin, fetchImpl);
        if (armed) {
          const fp = String(led?.key_fingerprint ?? "");
          if (e.fingerprints["ledger-sign"] && fp && fp !== e.fingerprints["ledger-sign"]) {
            throw new EstateError(500, "fingerprint_mismatch", "the ledger reports a signing key that is not the one generated at bootstrap");
          }
          e.status = "ready";
          e.provision_retry = null; // provisioning succeeded: a later failure gets the full automatic-retry allowance again
          e.url = origin;
          e.ready_at = now.toISOString();
          nextStep(e, `armed and healthy at ${origin}`, now);
        } else {
          e.polls += 1;
          if (e.polls > MAX_POLLS) throw new EstateError(504, "arm_timeout", "the estate did not report the armed posture in time");
          e.lease_until = null;
          await saveEstate(e, now);
          return { estate: e, outcome: "waiting", note: `arming (poll ${e.polls})` };
        }
        break;
      }
    }
  } catch (err: any) {
    if (err instanceof EstateError && err.code === "machine_transitioning") {
      const since = e.transitioning_since ? new Date(e.transitioning_since).getTime() : NaN;
      if (!Number.isFinite(since) || now.getTime() - since < TRANSITIONING_WAIT_MS) {
        // Bounded wait: no attempt is spent while the machine settles, for at most TRANSITIONING_WAIT_MS.
        if (!Number.isFinite(since)) e.transitioning_since = now.toISOString();
        e.lease_until = null;
        logEstate(e, step, "the machine is changing state; this step is retried once it has settled", now);
        await saveEstate(e, now);
        return { estate: e, outcome: "waiting", note: "machine transitioning" };
      }
      // Past the bound: an ordinary failed attempt (counted; error state and ALERT after MAX_ATTEMPTS), below.
    } else {
      e.transitioning_since = null; // any other failure: the machine was not what stopped this step
    }
    e.attempts += 1;
    e.polls = 0; // a fresh polling window per attempt
    // User-visible text is fixed and generic for anything that came from Fly (app names, machine ids, URLs and
    // tokens can ride in its error text); the detail goes to the server log only, truncated.
    console.error("estate provision: step", step, "failed for", e.app, redactSecret(String(err?.message ?? err), cfg ? estateSecret(e.app) : null).slice(0, 300));
    e.error =
      err instanceof EstateError
        ? redactSecret(err.message, cfg ? estateSecret(e.app) : null).slice(0, 400)
        : err instanceof FlyError
          ? "the Fly API refused or failed the request; retrying"
          : "an unexpected error occurred; retrying";
    logEstate(e, step, `attempt ${e.attempts} failed: ${e.error}`, now);
    if (e.attempts >= MAX_ATTEMPTS) {
      e.status = "error";
      // Audit H2: never silent. One ALERT per transition to error (no email), and a bounded automatic retry.
      const count = e.provision_retry?.count ?? 0;
      const next = count < MAX_AUTO_PROVISION_RETRIES ? new Date(now.getTime() + PROVISION_RETRY_BASE_MS * 2 ** count) : null;
      e.provision_retry = { count, next_retry_at: next ? next.toISOString() : null };
      console.error("ALERT provision_failed", JSON.stringify({ key: "provision_failed", user_id: e.user_id, app: e.app, step, attempts: e.attempts, auto_retries_done: count, next_auto_retry_at: e.provision_retry.next_retry_at }));
      logEstate(
        e,
        step,
        next
          ? `giving up for now; automatic retry ${count + 1} of ${MAX_AUTO_PROVISION_RETRIES} after ${next.toISOString()}, or retry from the dashboard once the cause is fixed`
          : "giving up; automatic retries exhausted - retry from the dashboard once the cause is fixed",
        now,
      );
    }
    e.lease_until = null;
    await saveEstate(e, now);
    return { estate: e, outcome: "error", note: e.error };
  }

  e.lease_until = null;
  e.transitioning_since = null; // the step ran: the machine settled
  await saveEstate(e, now);
  if (e.status === "ready") return { estate: e, outcome: "done", note: "ready" };
  return { estate: e, outcome: "progressed", note: `next: ${e.step}` };
}

/** Reset a failed estate so the driver retries its current step. */
export async function retryEstate(e: Estate, now: Date = new Date()): Promise<Estate> {
  if (e.status !== "error") throw new EstateError(409, "not_failed", "Only a failed estate can be retried.");
  e.status = "provisioning";
  e.attempts = 0;
  e.polls = 0;
  e.error = null;
  e.transitioning_since = null; // a retry starts a fresh wait for a machine that is changing state
  // A manual retry supersedes a pending automatic one; the count of automatic retries already done is kept.
  if (e.provision_retry) e.provision_retry = { count: e.provision_retry.count, next_retry_at: null };
  logEstate(e, e.step, "retry requested", now);
  // Conditional on the STORED record still being a failure: a stale copy (the tick auto-retried it, or another retry won)
  // must not reset the retry count and give one extra automatic retry.
  if (!(await saveEstate(e, now, { onlyIf: (cur) => cur.status === "error" }))) {
    throw new EstateError(409, "not_failed", "Only a failed estate can be retried.");
  }
  return e;
}

/** Audit H2: an estate whose provisioning exhausted MAX_ATTEMPTS and whose automatic retry is due. */
export function provisionRetryDue(e: Estate, now: Date): boolean {
  const at = e.status === "error" && e.attempts >= MAX_ATTEMPTS ? e.provision_retry?.next_retry_at : null;
  return Boolean(at) && new Date(at!).getTime() <= now.getTime();
}

/**
 * Audit H2: the tick's automatic retry of a failed provisioning (the caller checks the user still pays).
 * Only an error that came from exhausting the provisioning attempts is retried (never a missing app or machine,
 * which needs an operator). Conditional on the STORED record still being that same failure with that same due
 * retry, so a stale copy or a second driver cannot retry twice. True when the estate went back to provisioning.
 */
export async function autoRetryFailedEstate(e: Estate, now: Date = new Date()): Promise<boolean> {
  if (e.test_hold) return false; // held by a Stripe test-mode grant: never retried into provisioning
  if (!provisionRetryDue(e, now)) return false;
  const due = e.provision_retry!.next_retry_at;
  const count = e.provision_retry!.count + 1;
  // transitioning_since cleared: the retry starts a fresh wait for a machine that is changing state, as retryEstate does
  const next: Estate = { ...e, log: [...e.log], status: "provisioning", attempts: 0, polls: 0, error: null, lease_until: null, transitioning_since: null, provision_retry: { count, next_retry_at: null } };
  logEstate(next, next.step, `automatic retry ${count} of ${MAX_AUTO_PROVISION_RETRIES} after the provisioning failed`, now);
  const ok = await saveEstate(next, now, {
    onlyIf: (cur) => cur.status === "error" && !cur.suspend_pending && cur.attempts >= MAX_ATTEMPTS && cur.provision_retry?.next_retry_at === due,
  });
  if (ok) Object.assign(e, next);
  return ok;
}

export const MAX_SUSPEND_RETRIES = 10;
const SUSPEND_BACKOFF_BASE_MS = 2 * 60_000;
const SUSPEND_BACKOFF_MAX_MS = 60 * 60_000;
const SUSPEND_ERR = "machine stop failed";
/** After the fast retries are exhausted a failed suspension / resume is still retried slowly, a bounded number of times. */
export const SLOW_RETRY_MS = 6 * 60 * 60_000;
export const MAX_SLOW_RETRIES = 8;
export const MAX_RESUME_RETRIES = 10;

/** When a pending record is next due: its next_retry_at, or at once when it has none and has not failed. */
export function retryDue(p: { next_retry_at: string | null; failed: boolean } | null | undefined, now: Date): boolean {
  if (!p) return true;
  return p.next_retry_at ? new Date(p.next_retry_at).getTime() <= now.getTime() : !p.failed;
}

/**
 * Stop the machine; keep the volume (no data is destroyed here). A failed stop leaves the
 * estate un-suspended with `suspend_pending` (retried by the tick with backoff, at most
 * MAX_SUSPEND_RETRIES times, then `failed`). A Fly 404 means the machine is already gone
 * (once the app's machine list agrees, see confirmMachineGone): that counts as stopped. Error detail goes to the server log only; the record, health and
 * log carry fixed generic text.
 *
 * A cancel that lands while the create_machine step may be in flight (no machine_id yet)
 * cannot be marked suspended: the machine may appear a moment later. It is recorded as
 * pending; the retry looks the machine up on Fly by name and stops it.
 *
 * `requirePending` (the tick's retry): every write is conditional on the suspension still
 * being pending in the STORED record, so a reactivation that cleared it meanwhile is never
 * overwritten (nor its flag revived by a failing retry).
 */
export async function suspendEstate(
  e: Estate,
  fly: FlyClient | null,
  now: Date = new Date(),
  reason = "suspended",
  opts: { requirePending?: boolean } = {},
): Promise<Estate> {
  // A suspended estate with a pending flag is one whose machine still needs quieting (a failed resume rollback).
  // The inline time budget of this call: the re-verify below and the quiesce that may follow share it.
  let deadline: number | undefined;
  if (e.status === "suspended" && !e.suspend_pending) {
    // The record says suspended: verify it against the machine instead of trusting it (a resume whose start
    // landed but whose wait / read-back failed leaves a RUNNING machine behind a suspended record).
    if (!fly || !e.machine_id) return e;
    deadline = Date.now() + quiesceBudget.ms;
    let seen: Awaited<ReturnType<FlyClient["getMachine"]>> = null;
    try {
      seen = await fly.getMachine(e.app, e.machine_id);
    } catch (err: any) {
      if (!(err instanceof FlyError && err.status === 404)) throw err;
    }
    if (!seen || seen.state === "destroyed") {
      // A "not found" is trusted only once the app's machine list agrees (confirmMachineGone); a machine
      // that is still listed (or a list that cannot be read) is quieted below instead. Past the budget the
      // list call is not made: the quiesce below makes no Fly call either, so the suspension goes pending.
      const gone = Date.now() <= deadline && (await confirmMachineGone(e.app, fly, e.machine_id).then(() => true, () => false));
      if (gone) return e;
    } else if (!machineAwake(seen)) {
      // A stopped machine with any service's autostart ON is not quiet either: the proxy wakes it on the next
      // request (a config write whose Fly update landed after the suspension leaves exactly that behind).
      return e;
    }
    // Log wording only: on the not-found-but-unconfirmed path (still listed, list failed, or over budget) the
    // machine's state is unknown, so the text must not claim it is running.
    const why =
      !seen || seen.state === "destroyed" ? "the machine reads as not found and that could not be confirmed (state unknown)"
      : seen.state !== "stopped" ? (seen.state === "started" ? "the machine is running" : "the machine is not stopped")
      : seen.config ? "proxy autostart is on"
      : "the machine config could not be read";
    logEstate(e, "suspend", `the record says suspended but ${why}; quieting the machine down`, now);
  }
  const onlyIf = opts.requirePending ? (cur: Estate) => Boolean(cur.suspend_pending) : undefined;
  const flag = (failed: boolean, attempts: number, note: string, next: Date | null, prior: SuspendPending | null | undefined) => {
    e.suspend_pending = {
      reason,
      since: prior?.since ?? now.toISOString(),
      attempts,
      last_error: SUSPEND_ERR,
      next_retry_at: next ? next.toISOString() : null,
      failed,
    };
    e.health = { ok: false, checked_at: now.toISOString(), note };
  };

  let machineId = e.machine_id;
  let discovered = false;
  if (fly && !machineId && e.status === "provisioning" && e.step === "create_machine") {
    if (!e.suspend_pending) {
      flag(false, 0, "suspend pending: machine creation was in flight; the machine will be stopped once it exists", new Date(now.getTime() + SUSPEND_BACKOFF_BASE_MS), null);
      logEstate(e, "suspend", "cancel arrived while the machine was being created; suspension pending until the machine can be stopped", now);
      await saveEstate(e, now, { owns: OWN_PENDING, onlyIf });
      return e;
    }
    try {
      const found = (await fly.listMachines(e.app)).find((m) => m.name === "estate");
      if (found) {
        machineId = found.id;
        discovered = true;
      }
    } catch (err: any) {
      console.error("estate suspend: machine lookup failed for", e.app, String(err?.message ?? err).slice(0, 300));
      return failStop(err);
    }
  }

  function failStop(err: any): Promise<Estate> {
    // The machine may still be running (and billing): do NOT mark the estate suspended.
    console.error("estate suspend: machine stop failed for", e.app, String(err?.message ?? err).slice(0, 300));
    const prior = e.suspend_pending;
    const attempts = (prior?.attempts ?? 0) + 1;
    const failed = attempts >= MAX_SUSPEND_RETRIES;
    const delay = Math.min(SUSPEND_BACKOFF_BASE_MS * 2 ** (attempts - 1), SUSPEND_BACKOFF_MAX_MS);
    if (failed && !prior?.failed) console.error("ALERT suspend_failed", JSON.stringify({ key: "suspend_failed", user_id: e.user_id, app: e.app, attempts }));
    flag(
      failed,
      attempts,
      failed
        ? `suspend failed: the machine could not be stopped after ${attempts} attempts; operator action needed`
        : `suspend pending: the machine could not be stopped yet (attempt ${attempts}); retrying`,
      failed ? (attempts < MAX_SUSPEND_RETRIES + MAX_SLOW_RETRIES ? new Date(now.getTime() + SLOW_RETRY_MS) : null) : new Date(now.getTime() + delay),
      prior,
    );
    logEstate(e, "suspend", failed ? `${SUSPEND_ERR}; giving up after ${attempts} attempts (suspend failed) - gateway refuses` : `${SUSPEND_ERR} (attempt ${attempts}); suspension pending - gateway refuses, tick retries`, now);
    return saveEstate(e, now, { owns: OWN_PENDING, onlyIf }).then(() => e);
  }

  if (fly && machineId && !e.suspend_pending) {
    // Visible BEFORE the slow part: from here on the gateway refuses and the guarded config writers
    // refuse, so nothing can slip in while the machine is being quieted.
    flag(false, 0, "suspend pending: the machine is being stopped", new Date(now.getTime() + SUSPEND_BACKOFF_BASE_MS), null);
    logEstate(e, "suspend", `suspension started: ${reason}`, now);
    await saveEstate(e, now, { owns: OWN_PENDING, onlyIf });
  }
  if (fly && machineId) {
    try {
      const r = await quiesceMachine(e.app, fly, machineId, deadline ?? Date.now() + quiesceBudget.ms);
      logEstate(
        e,
        "suspend",
        r === "gone"
          ? `machine ${machineId} not found on Fly (already gone): ${reason}`
          : `machine ${machineId} stopped with proxy autostart disabled (verified by read-back): ${reason}`,
        now,
      );
    } catch (err: any) {
      return failStop(err);
    }
  } else {
    logEstate(e, "suspend", `marked suspended: ${reason}` + (fly ? "" : " (provisioning not configured; no machine to stop)"), now);
  }
  if (discovered) e.machine_id = machineId;
  if (e.status !== "suspended") {
    e.suspended_from = e.status;
    e.status = "suspended";
    e.suspended_at = now.toISOString();
  }
  e.suspend_pending = null;
  e.resume_pending = null;
  e.transitioning_since = null; // a wait on a changing machine does not survive a suspension
  if (e.health && /^(suspend|resume) (pending|failed)/.test(e.health.note)) e.health = null;
  await saveEstate(e, now, { owns: discovered ? [...OWN_SUSPEND, "machine_id"] : OWN_SUSPEND, onlyIf });
  return e;
}

/**
 * Can this machine bill behind a suspended record? Running (anything but stopped / destroyed), or stopped
 * with any service's proxy autostart on (the next inbound request starts it). A stopped machine whose
 * config cannot be read counts as awake, the same as quiesceMachine treats it (an error, retried): the
 * re-check must not fail open. Null / destroyed is gone.
 */
export function machineAwake(m: { state?: string; config?: MachineConfig | null } | null | undefined): boolean {
  if (!m || m.state === "destroyed") return false;
  if (m.state !== "stopped") return true;
  return !m.config || (m.config.services ?? []).some((s: any) => s.autostart !== false);
}

/** A pending suspension is moot (the subscription is active again): drop it; the machine was never stopped. */
export async function clearSuspendPending(e: Estate, why: string, now: Date = new Date()): Promise<Estate> {
  if (!e.suspend_pending) return e;
  e.suspend_pending = null;
  if (e.health && !e.health.ok && /^suspend (pending|failed)/.test(e.health.note)) e.health = null;
  logEstate(e, "suspend", `pending suspension cleared: ${why}`, now);
  await saveEstate(e, now, { owns: OWN_PENDING });
  return e;
}

/**
 * Make a machine durably stopped. Stopping alone is NOT durable: with the proxy's autostart on,
 * any inbound request (a customer, a scanner, a health look) starts a stopped machine again and
 * it keeps billing (seen live: stopped at 03:15:07Z, restarted by the proxy at 03:15:10Z). So:
 *   1. read the machine; gone (404) means nothing to stop;
 *   2. write the config with every service's autostart OFF first (without launching a stopped machine);
 *   3. stop it unless it is already stopped, and wait for "stopped";
 *   4. READ BACK: the machine must be stopped AND every service must report autostart off.
 * Any failure throws, so the caller keeps the suspension pending and retries; the estate is marked
 * suspended only after all of this succeeded. Returns "gone" when Fly no longer has the machine.
 */
/** The longest the webhook / tick waits for Fly to report a stop or a start (a slow Fly call must not outlast the function limit). */
export const WAIT_S = 10;

/** Fly reads can lag a write by a moment: the read-back is retried a few times before it counts as failed. */
export const readback = { tries: 4, delayMs: 400 };

/** Time budget of one inline quiesce (the webhook's cancel path); the tick's retries get the same. */
export const quiesceBudget = { ms: 20_000 };

/**
 * A single "not found" for one machine is not proof that it is gone (that Fly never answers 404 for a live
 * machine is an unverified assumption, A10). Before "gone" is acted on (an estate marked suspended without
 * a stop, or a paying estate marked machine_missing with its machine_id dropped), the app's machine list,
 * a different Fly endpoint, must not carry the machine either. A machine still listed throws, so the
 * caller keeps its pending flag and the tick retries. An app that is itself not found counts as gone.
 */
export async function confirmMachineGone(app: string, fly: FlyClient, machineId: string): Promise<"gone"> {
  let listed: Awaited<ReturnType<FlyClient["listMachines"]>>;
  try {
    listed = await fly.listMachines(app);
  } catch (err: any) {
    if (err instanceof FlyError && err.status === 404) return "gone";
    throw err;
  }
  if (listed.some((m: any) => m?.id === machineId && m?.state !== "destroyed")) {
    throw new Error("machine answered not found but is still listed on Fly");
  }
  return "gone";
}

export async function quiesceMachine(app: string, fly: FlyClient, machineId: string, deadline?: number): Promise<"stopped" | "gone"> {
  // The webhook's cancel path runs this inline, so it has a time budget (the suspension is already persisted
  // as pending before the first Fly call; running out of budget leaves a retryable pending state for the tick).
  const over = () => {
    if (deadline !== undefined && Date.now() > deadline) throw new Error("quiesce time budget exceeded");
  };
  // The confirming list call is a Fly call too (up to its own timeout), so the budget is checked before it:
  // past the deadline a "not found" is left to the tick (pending + retry) instead of confirmed inline.
  const confirmGone = () => {
    over();
    return confirmMachineGone(app, fly, machineId);
  };
  try {
    over(); // a budget already spent by the caller (the suspended-record re-verify) starts no Fly call
    const m = await fly.getMachine(app, machineId);
    if (!m || m.state === "destroyed") return await confirmGone();
    if (!m.config) throw new Error("machine config unreadable");
    over();
    if ((m.config.services ?? []).some((s: any) => s.autostart !== false)) {
      await fly.updateMachine(app, machineId, withAutostart(m.config, false), { skipLaunch: m.state !== "started" });
    }
    over();
    if (m.state !== "stopped") await fly.stopMachine(app, machineId);
    over();
    if (!(await fly.waitMachine(app, machineId, "stopped", WAIT_S))) throw new Error("machine did not reach stopped");
    let why = "read-back: no reading";
    let agree = 0;
    for (let i = 0; i < readback.tries; i++) {
      over();
      const v = await fly.getMachine(app, machineId);
      if (!v || v.state === "destroyed") return await confirmGone();
      if (v.state !== "stopped") {
        why = "read-back: machine is not stopped";
        agree = 0;
      } else if (!v.config || !(v.config.services ?? []).every((s: any) => s.autostart === false)) {
        why = "read-back: proxy autostart is still on";
        agree = 0;
      } else if (++agree >= 2) {
        return "stopped"; // two consecutive reads agree
      }
      if (i < readback.tries - 1) await new Promise((r) => setTimeout(r, readback.delayMs));
    }
    throw new Error(why);
  } catch (err: any) {
    if (err instanceof FlyError && err.status === 404) return confirmGone();
    throw err;
  }
}

/**
 * Make a machine RUN without trusting any single read (Fly reads can lag a write, so a "started"
 * reading may be a snapshot from before a stop). Only the START is issued here: the Fly config update
 * that would turn proxy autostart back on took ~20 s on a live estate and outlasted the webhook's
 * function limit (the machine was never started), so autostart stays off until the next config
 * rebuild (estateMachineConfig restores it). A running machine with autostart off is harmless.
 * After the start (Fly returns once it is ACCEPTED) the call waits, bounded, for "started" and then
 * needs two consecutive reads to agree. A machine Fly no longer has returns "gone"; anything else
 * throws and the caller keeps its flag / stays suspended (the tick retries).
 */
export async function ensureMachineRunning(app: string, fly: FlyClient, machineId: string): Promise<"running" | "gone"> {
  try {
    const m = await fly.getMachine(app, machineId);
    if (!m || m.state === "destroyed") return await confirmMachineGone(app, fly, machineId);
    let startError: unknown = null;
    try {
      await fly.startMachine(app, machineId);
    } catch (err) {
      startError = err; // a start of a running machine may be refused: the wait + read-back decide
    }
    if (!(await fly.waitMachine(app, machineId, "started", WAIT_S))) throw startError ?? new Error("machine did not reach started");
    let why = "read-back: no reading";
    let agree = 0;
    for (let i = 0; i < readback.tries; i++) {
      const v = await fly.getMachine(app, machineId);
      if (!v || v.state === "destroyed") return await confirmMachineGone(app, fly, machineId);
      if (v.state !== "started") {
        why = "read-back: machine is not started";
        agree = 0;
      } else if (++agree >= 2) {
        return "running";
      }
      if (i < readback.tries - 1) await new Promise((r) => setTimeout(r, readback.delayMs));
    }
    throw startError ?? new Error(why);
  } catch (err: any) {
    if (err instanceof FlyError && err.status === 404) return confirmMachineGone(app, fly, machineId);
    throw err;
  }
}

/** Estate record for a machine Fly no longer has: visible in health, never re-created behind the operator's back. */
function markMachineMissing(e: Estate, now: Date): void {
  logEstate(e, "resume", "the Fly machine behind this estate is gone; retry re-creates it on the existing volume (no second estate is provisioned)", now);
  e.status = "error";
  e.error = "machine_missing: the Fly machine behind this estate is gone";
  e.step = "create_machine";
  e.machine_id = null;
  e.suspended_from = null;
  e.suspended_at = null;
  e.suspend_pending = null;
  e.transitioning_since = null; // written by the same owned save (OWN_RESUME); a retry starts any wait afresh
  e.health = { ok: false, checked_at: now.toISOString(), note: "machine_missing: the Fly machine is gone; operator action needed (retry re-creates it on the existing volume)" };
}

/** Record a failed resume/revive of a paying customer's estate: generic text, backoff, cap, then a slow bounded retry. */
export async function recordResumeFailure(e: Estate, now: Date, err: unknown): Promise<void> {
  console.error("estate resume: failed for", e.app, String((err as any)?.message ?? err).slice(0, 300));
  const prior = e.resume_pending;
  const attempts = (prior?.attempts ?? 0) + 1;
  const failed = attempts >= MAX_RESUME_RETRIES;
  const delay = Math.min(SUSPEND_BACKOFF_BASE_MS * 2 ** (attempts - 1), SUSPEND_BACKOFF_MAX_MS);
  const next = failed ? (attempts < MAX_RESUME_RETRIES + MAX_SLOW_RETRIES ? new Date(now.getTime() + SLOW_RETRY_MS) : null) : new Date(now.getTime() + delay);
  if (failed && !prior?.failed) console.error("ALERT resume_failed", JSON.stringify({ key: "resume_failed", user_id: e.user_id, app: e.app, attempts }));
  e.resume_pending = { since: prior?.since ?? now.toISOString(), attempts, last_error: "machine start failed", next_retry_at: next ? next.toISOString() : null, failed };
  e.health = {
    ok: false,
    checked_at: now.toISOString(),
    note: failed
      ? `resume failed: the machine could not be restarted after ${attempts} attempts; operator action needed`
      : `resume pending: the machine could not be restarted yet (attempt ${attempts}); retrying`,
  };
  logEstate(e, "resume", failed ? "machine start failed; giving up after the fast retries (resume failed)" : `machine start failed (attempt ${attempts}); resume pending, tick retries`, now);
  await saveEstate(e, now, { owns: OWN_RESUME_PENDING });
}

/**
 * Record that a paying customer's machine still has to be STARTED (the tick does it, within about two
 * minutes). Persisted under the caller's user lock; it never touches Fly.
 */
export async function markResumePending(e: Estate, now: Date, why: string): Promise<Estate> {
  if (e.resume_pending) return e;
  e.resume_pending = { since: now.toISOString(), attempts: 0, last_error: "", next_retry_at: null, failed: false };
  e.health = { ok: false, checked_at: now.toISOString(), note: `resume pending: ${why}; a scheduled check starts the machine within about 2 minutes` };
  logEstate(e, "resume", `resume pending: ${why}`, now);
  await saveEstate(e, now, { owns: OWN_RESUME_PENDING });
  return e;
}

/**
 * A paying customer's estate that still carries a suspension flag (the stop was started, perhaps
 * even completed, before the subscription came back): the flag alone proves nothing about the
 * machine. Read it; gone -> machine_missing; autostart off or not running -> autostart on, then
 * start. Only then is the flag cleared. A failure throws and leaves the flag (retried by the tick).
 */
export async function reviveEstate(e: Estate, fly: FlyClient | null, now: Date = new Date()): Promise<Estate> {
  if (!e.suspend_pending && !e.resume_pending) return e;
  if (fly && e.machine_id) {
    const r = await ensureMachineRunning(e.app, fly, e.machine_id);
    if (r === "gone") {
      markMachineMissing(e, now);
      await saveEstate(e, now, { owns: [...OWN_RESUME, "health", "machine_id", "error", "step"] });
      return e;
    }
  }
  e.suspend_pending = null;
  e.resume_pending = null;
  if (e.health && !e.health.ok && /^(suspend|resume) (pending|failed)/.test(e.health.note)) e.health = null;
  logEstate(e, "resume", "subscription is active again; the machine was checked and is running with proxy autostart on", now);
  await saveEstate(e, now, { owns: [...OWN_PENDING, "resume_pending"] });
  return e;
}

/**
 * Start the machine again and return to the status it had before suspension. Only the start (plus a
 * bounded wait and read-back, see ensureMachineRunning) runs here: the Fly config update that would
 * turn autostart back on took ~20 s on a live estate and outlasted the webhook's function limit, so
 * autostart stays off until the next config rebuild. A failed start leaves the estate suspended with
 * the machine stopped and autostart off (suspended-safe); the tick retries. A machine Fly no longer
 * has is marked machine_missing (an error the operator retries), not thrown forever.
 */
export async function resumeEstate(e: Estate, fly: FlyClient | null, now: Date = new Date()): Promise<Estate> {
  if (e.status !== "suspended") return e;
  if (fly && e.machine_id) {
    const machineId = e.machine_id;
    let r: "running" | "gone";
    try {
      r = await ensureMachineRunning(e.app, fly, machineId);
    } catch (err) {
      // The start may have landed even though the wait / read-back did not confirm it: the machine can be
      // RUNNING behind a suspended record. Flag the estate so it can be quieted down (a later cancel, or the
      // tick) instead of leaving it looking suspended while it bills.
      e.suspend_pending = { reason: "resume not confirmed", since: now.toISOString(), attempts: 0, last_error: SUSPEND_ERR, next_retry_at: new Date(now.getTime() + SUSPEND_BACKOFF_BASE_MS).toISOString(), failed: false };
      e.health = { ok: false, checked_at: now.toISOString(), note: "suspend pending: a resume could not be confirmed; the machine will be checked" };
      logEstate(e, "resume", "start not confirmed; the machine is flagged so it can be quieted down if the subscription ends", now);
      await saveEstate(e, now, { owns: OWN_PENDING });
      throw err;
    }
    if (r === "gone") {
      markMachineMissing(e, now);
      await saveEstate(e, now, { owns: [...OWN_RESUME, "health", "machine_id", "error", "step"] });
      return e;
    }
    logEstate(e, "resume", `machine ${machineId} started`, now);
  } else {
    logEstate(e, "resume", "resumed" + (fly ? "" : " (provisioning not configured; nothing to start)"), now);
  }
  e.status = e.suspended_from ?? "ready";
  if (e.status === "suspended") e.status = "ready";
  e.suspended_from = null;
  e.suspended_at = null;
  e.suspend_pending = null;
  e.resume_pending = null;
  e.transitioning_since = null; // the resumed record's next step starts a fresh wait if the machine is changing state
  if (e.health && !e.health.ok && /^(suspend|resume) (pending|failed)/.test(e.health.note)) e.health = null;
  await saveEstate(e, now, { owns: OWN_RESUME });
  return e;
}

/**
 * Every machine-config write for an ACTIVE estate (arm, image upgrade, key placement, token renewal)
 * goes through here. It takes the subscription lock (the same one a cancellation takes), re-reads the
 * estate INSIDE it and refuses when it is suspended or has a suspension pending, so a stale config
 * (autostart on) can never land after a completed suspend. With `readCurrent` the machine's current
 * config is read inside the lock too (never a copy read earlier). Updating a running machine restarts
 * it, which is the intent here (secrets / image / posture take effect).
 * Review #29 r6 C2: a STOPPED machine is started by such a write only when the owner may run an estate (mayRunEstate:
 * active AND this subscription paid). Otherwise the write is staged with skip_launch and takes effect at the next
 * permitted start; the result says whether the machine was launched.
 */
export async function updateMachineGuarded(
  e: Estate,
  fly: FlyClient,
  build: (current: MachineConfig | null) => MachineConfig,
  opts: { readCurrent?: boolean } = {},
): Promise<{ launched: boolean }> {
  const run = async () => {
    const fresh = await getEstate(e.user_id);
    if (!fresh || fresh.status === "suspended" || fresh.suspend_pending) {
      throw new EstateError(409, "estate_suspended", "The estate is suspended or being suspended; its machine config was left unchanged.");
    }
    const id = fresh.machine_id ?? e.machine_id;
    if (!id) throw new EstateError(409, "estate_not_ready", "The estate has no machine.");
    let current: MachineConfig | null = null;
    let machine: { state?: string } | null = null;
    if (opts.readCurrent) {
      machine = await fly.getMachine(e.app, id);
      current = (machine as any)?.config ?? null;
      if (!current) throw new EstateError(502, "machine_missing", "The estate machine could not be read.");
    }
    // C2: only an owner who may run an estate gets a stopped machine started by this write.
    let skipLaunch = false;
    if (!(await mayRunEstateFor(e.user_id))) {
      if (!machine) machine = await fly.getMachine(e.app, id);
      if (machine?.state && TRANSIENT_MACHINE_STATES.has(machine.state)) {
        throw new EstateError(409, "machine_transitioning", "The estate's machine is changing state; nothing was written. It is retried once the machine has settled.");
      }
      skipLaunch = !machineRunning(machine);
    }
    const config = build(current);
    // Persisted BEFORE the slow call: if it times out or this function is killed, Fly may still apply the
    // update after the lock is gone, even after a suspension (CX2); the mark makes the tick re-verify.
    await (await portalStore()).setJSON(configWriteKey(e.user_id), { at: new Date().toISOString() });
    if (skipLaunch) await fly.updateMachine(e.app, id, config, { skipLaunch: true });
    else await fly.updateMachine(e.app, id, config);
    return { launched: !skipLaunch };
  };
  return withUserLock(e.user_id, run);
}

/**
 * Fly's transient machine states that are passing (https://docs.fly.io/machines/machine-states, "Transient states"):
 *   creating   - "Machine is being initialized"
 *   starting   - "Transitioning from stopped or suspended to started"
 *   stopping   - "Transitioning from started to stopped"
 *   suspending - "Transitioning from started to suspended"
 *   destroying - "User asked for the Machine to be completely removed"
 *   updating   - "Machine is being updated to a new version"
 *   replacing  - "User-initiated configuration change (image, VM size, etc.) in progress"
 *   restarting - "Machine is restarting"
 * Not here: launch_failed ("Machine failed to launch; will transition to destroyed") is a failed start, not a passing
 * state: it counts as not running (skip_launch, as for any machine that is not running).
 * What an update with skip_launch does to a machine in one of these states is not documented, so for an owner who may
 * not run an estate nothing is written into one: the write is refused as retryable (409 machine_transitioning).
 */
export const TRANSIENT_MACHINE_STATES: ReadonlySet<string> = new Set([
  "creating", "starting", "stopping", "suspending", "destroying", "updating", "replacing", "restarting",
]);

/** How long a provisioning step may wait on a transitioning machine before it is treated as a failed attempt. */
export const TRANSITIONING_WAIT_MS = 30 * 60_000;

/**
 * For an owner who may not run the estate, refuse (409 machine_transitioning) BEFORE anything is written when the machine
 * is in a transient state. Used by writes that change something before the guarded machine update (key placement).
 */
async function refuseIfTransitioningForIneligible(e: Estate, fly: FlyClient): Promise<void> {
  if (!e.machine_id || (await mayRunEstateFor(e.user_id))) return;
  const m = (await fly.getMachine(e.app, e.machine_id)) as { state?: string } | null;
  if (m?.state && TRANSIENT_MACHINE_STATES.has(m.state)) {
    throw new EstateError(409, "machine_transitioning", "The estate's machine is changing state; nothing was written. Retry once it has settled.");
  }
}

/** A machine Fly reports as running. A transient state (starting, replacing, restarting, ...) never counts as running. */
export function machineRunning(m: { state?: string } | null): boolean {
  return m?.state === "started";
}

/** How long a deferred image upgrade waits before the tick considers that estate again (r6 C2). */
export const UPGRADE_DEFER_MS = 60 * 60_000;

/**
 * Machine-config writes that may still be applied by Fly (one record per user: the start of the latest
 * guarded write). A guarded write's caller can give up (client timeout, function limit) while Fly still
 * applies the update later, autostart on, possibly after a cancellation suspended the estate. The tick
 * re-verifies a suspended estate carrying a mark (retryPendingSuspend reverify) and drops the mark once
 * the machine was found quiet and the write is older than CONFIG_WRITE_SETTLE_MS. The window is an
 * assumption (INFERRED: a ~20 s update was seen live; how late Fly can apply an abandoned call is not known).
 */
const CONFIG_WRITE_PREFIX = "ops/config_write/";
export const CONFIG_WRITE_SETTLE_MS = 30 * 60_000;
function configWriteKey(userId: string): string {
  return CONFIG_WRITE_PREFIX + userId;
}

/** The users with a guarded config write that may still be in flight at Fly (one list call, no reads). */
export async function configWriteMarks(): Promise<Set<string>> {
  const { blobs } = await (await portalStore()).list({ prefix: CONFIG_WRITE_PREFIX });
  return new Set(blobs.map((b) => b.key.slice(CONFIG_WRITE_PREFIX.length)));
}

/** Drop the user's mark outright: its estate record is gone (released), so nothing is left to re-verify. */
export async function clearConfigWrite(userId: string): Promise<void> {
  await (await portalStore()).delete(configWriteKey(userId));
}

/** The mark: the start of the latest guarded write, plus the tick's re-verify backoff (absent until a read fails). */
type ConfigWriteMark = { at?: string; reverify_failures?: number; reverify_next_at?: string | null };

/** Drop the mark once the write has settled; call under the user lock, after the machine was found quiet. */
export async function settleConfigWrite(userId: string, now: Date): Promise<void> {
  const store = await portalStore();
  const v = (await store.get(configWriteKey(userId), { type: "json" })) as ConfigWriteMark | null;
  if (!v) return;
  const at = v.at ? Date.parse(v.at) || 0 : 0;
  if (now.getTime() - at >= CONFIG_WRITE_SETTLE_MS) await store.delete(configWriteKey(userId));
  else if (v.reverify_failures || v.reverify_next_at) await store.setJSON(configWriteKey(userId), { at: v.at }); // a clean look ends the backoff
}

/**
 * The tick's re-verify of a suspended record reads the machine; when that read throws (a Fly error that is
 * not a 404: an outage, a 5xx, a timeout) the failure is recorded on the config-write mark so the next looks
 * back off: 2, 4, 8, 16, 32 min, then 60 min, capped (the same schedule as a failed stop). Without it the tick
 * would repeat the failing read every 2 minutes for as long as Fly is down. Call under the user lock. A 404
 * never gets here (suspendEstate answers it itself, confirmed against the machine list).
 */
export async function recordReverifyFailure(userId: string, now: Date): Promise<void> {
  const store = await portalStore();
  const v = (await store.get(configWriteKey(userId), { type: "json" })) as ConfigWriteMark | null;
  if (!v) return; // the mark is gone: nothing re-verifies this estate any more
  const n = Math.min((v.reverify_failures ?? 0) + 1, 30);
  const delay = Math.min(SUSPEND_BACKOFF_BASE_MS * 2 ** (n - 1), SUSPEND_BACKOFF_MAX_MS);
  await store.setJSON(configWriteKey(userId), { ...v, reverify_failures: n, reverify_next_at: new Date(now.getTime() + delay).toISOString() });
}

/** When the next re-verify read is allowed, or null when no backoff is running. Call under the user lock. */
export async function reverifyBackoffUntil(userId: string): Promise<Date | null> {
  const v = (await (await portalStore()).get(configWriteKey(userId), { type: "json" })) as ConfigWriteMark | null;
  const t = v?.reverify_next_at ? Date.parse(v.reverify_next_at) : NaN;
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Place the customer's Anthropic key as an estate secret (never stored in the portal); the machine restarts. */
export async function setEstateAnthropicKey(e: Estate, fly: FlyClient, key: string, now: Date = new Date()): Promise<Estate> {
  if (e.status !== "ready") throw new EstateError(409, "estate_not_ready", "The estate must be ready before a key can be placed.");
  const k = validateAnthropicKey(key);
  await refuseIfTransitioningForIneligible(e, fly); // before setSecrets: "nothing was written" stays true
  await fly.setSecrets(e.app, { ANTHROPIC_API_KEY: k });
  const { launched } = await updateMachineGuarded(e, fly, (cur) => cur!, { readCurrent: true });
  e.anthropic_key_set_at = now.toISOString();
  logEstate(
    e,
    "anthropic_key",
    launched
      ? "ANTHROPIC_API_KEY set on the estate; machine restarted to apply"
      : "ANTHROPIC_API_KEY set on the estate; the machine is stopped: it stays stopped until our next permitted start or until Fly autostart wakes it on traffic, and the key applies then",
    now,
  );
  await saveEstate(e, now);
  return e;
}

/** Rewrite the customer's DOA roster row on the estate (read per mint — no restart). */
export async function updateEstateRoster(e: Estate, fly: FlyClient, input: any, now: Date = new Date()): Promise<Estate> {
  const row = validateRoster(input);
  if (e.status === "ready") {
    const r = await fly.exec(e.app, e.machine_id!, ["python3", "-c", ROSTER_PY, JSON.stringify({ grantor: e.grantor, ...row })], 20);
    const out = lastJsonLine(r.stdout);
    if (r.exit_code !== 0 || !out || out.error) {
      throw new EstateError(502, "roster_failed", `roster rewrite rc=${r.exit_code}: ${redactSecret(String(out?.error ?? (r.stdout + r.stderr).slice(-300)), estateSecret(e.app))}`);
    }
    logEstate(
      e,
      "roster",
      out.customer_row
        ? `roster row for ${e.grantor} rewritten (${row.allowed_scope.length} scopes, ttl ${row.max_ttl_days} d); ${out.roster_rows} rows`
        : `roster row for ${e.grantor} removed: no scopes, so nothing can be minted under that grantor until scopes are added; ${out.roster_rows} rows`,
      now,
    );
  } else {
    logEstate(e, "roster", `roster row stored; applied at bootstrap (estate is ${e.status})`, now);
  }
  e.roster = row;
  await saveEstate(e, now);
  return e;
}

// --- posture, health, image upgrades ------------------------------------------------

/** The armed Phase F posture as the public health endpoints report it. */
export async function armedPosture(origin: string, fetchImpl: FetchLike = fetch): Promise<{ armed: boolean; ledger: any; gateway: any; attest: any }> {
  const [ledger, gateway, attest] = await Promise.all([
    healthJson(origin, "/ledger/health", fetchImpl),
    healthJson(origin, "/gateway/health", fetchImpl),
    healthJson(origin, "/attest/health", fetchImpl),
  ]);
  const armed =
    ledger?.signing === "on" && ledger?.require_signing === true && ledger?.appendable === true &&
    gateway?.enforce === true && gateway?.tool_check === true &&
    attest?.signing === "on";
  return { armed, ledger, gateway, attest };
}

/**
 * The Fly app behind a ready estate is gone (destroyed outside the console).
 * The record becomes an honest error at step create_app with every
 * machine-bound fact cleared: the gateway answers 503 estate_error instead of
 * dialing a dead origin, and a retry provisions a FRESH estate (new keys, an
 * empty ledger) rather than pretending the old one is back.
 */
export function markEstateAppMissing(e: Estate, now: Date = new Date()): void {
  logEstate(e, "health", `Fly app ${e.app} no longer exists (destroyed outside the console); retry provisions a fresh estate (new keys, empty ledger)`, now);
  e.status = "error";
  e.error = "estate_app_missing: the Fly app behind this estate is gone";
  e.step = "create_app";
  e.attempts = 0;
  e.polls = 0;
  e.volume_id = null;
  e.machine_id = null;
  e.ips = [];
  e.url = null;
  e.posture = null;
  e.self_agents = {};
  e.fingerprints = {};
  e.public_keys = {};
  e.ready_at = null;
  e.image = null;
  e.anthropic_key_set_at = null;
  e.upgrade_failed_image = null;
  e.health = { ok: false, checked_at: now.toISOString(), note: "Fly app missing" };
}

export type HealthOutcome = "ok" | "unhealthy" | "app_missing" | "skipped" | "stopped_owner_ineligible";

/**
 * One health look at a ready estate (the scheduled tick's job): the app must
 * still exist on Fly and the ledger must answer healthy and appendable. Flags
 * only — nothing here stops, restarts or destroys anything.
 */
export async function checkEstateHealth(
  e: Estate,
  fly: FlyClient,
  opts: { now?: Date; fetchImpl?: FetchLike } = {},
): Promise<HealthOutcome> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  if (e.status !== "ready") return "skipped";
  if (e.suspend_pending) return "skipped"; // health is already flagged; the tick retries the stop
  const app = await fly.getApp(e.app, 8000);
  if (!app) {
    markEstateAppMissing(e, now);
    await saveEstate(e, now);
    return "app_missing";
  }
  // r7 F1: our probe goes through the Fly proxy, and autostart would wake a STOPPED machine. For an owner who may not run
  // an estate (mayRunEstate) the probe is not sent while the machine is not running: nothing is written, the outcome says
  // why. (The customer's own traffic may still wake it through autostart: the accepted dunning window.)
  let machine: Awaited<ReturnType<FlyClient["getMachine"]>> | null = null;
  if (e.machine_id && !(await mayRunEstateFor(e.user_id))) {
    machine = await fly.getMachine(e.app, e.machine_id, 8000);
    if (!machineRunning(machine)) return "stopped_owner_ineligible";
  }
  if (!e.image && e.machine_id) {
    const m = machine ?? (await fly.getMachine(e.app, e.machine_id, 8000));
    if (m?.config?.image) e.image = m.config.image;
  }
  const led = await healthJson(e.url ?? estateOrigin(e.app), "/ledger/health", fetchImpl);
  const ok = Boolean(led && led.ok !== false && led.appendable === true);
  const note = ok
    ? "ledger healthy and appendable"
    : led
      ? `ledger answered but appendable=${String(led.appendable)}, ok=${String(led.ok)}`
      : "ledger health did not answer 200 within 6 s";
  const was = e.health?.ok;
  if (was !== undefined && was !== ok) logEstate(e, "health", ok ? "healthy again: " + note : "PROBLEM: " + note, now);
  else if (was === undefined && !ok) logEstate(e, "health", "PROBLEM: " + note, now);
  e.health = { ok, checked_at: now.toISOString(), note };
  await saveEstate(e, now);
  return ok ? "ok" : "unhealthy";
}

export type UpgradeOutcome = "upgraded" | "unchanged" | "failed";

/**
 * Move a ready estate's machine to the configured estate image (FLY_ESTATE_IMAGE,
 * a label that was smoked and deployed on the sandbox first) in the armed
 * posture, then wait until the public origin reports that posture with the
 * SAME ledger signing key. A failure flags the estate (health + the image that
 * failed, which the tick will not retry) and never destroys anything. `force`
 * re-applies the current image (an operator's "re-apply config").
 */
export async function upgradeEstateImage(
  e: Estate,
  fly: FlyClient,
  opts: { now?: Date; fetchImpl?: FetchLike; force?: boolean; polls?: number; sleepMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ estate: Estate; outcome: UpgradeOutcome }> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cfg = flyConfig();
  if (!cfg) throw new EstateError(501, "provisioning_not_configured", "Provisioning is not configured on this deployment.");
  if (e.status !== "ready" || !e.machine_id || !e.volume_id) throw new EstateError(409, "estate_not_ready", "Only a ready estate can change image.");
  const target = cfg.image;
  if (!opts.force && e.image === target) return { estate: e, outcome: "unchanged" };
  // r6 C2: an upgrade restarts the machine. For an owner who may not run an estate, a STOPPED machine is left alone:
  // no write (updateMachineGuarded would only stage it) and no 5-minute posture poll that would mark the rollout as
  // failed; the estate is deferred and looked at again after UPGRADE_DEFER_MS. (Checked again inside the lock.)
  if (!(await mayRunEstateFor(e.user_id)) && !machineRunning(await fly.getMachine(e.app, e.machine_id))) {
    const already = e.upgrade_deferred?.image === target;
    e.upgrade_deferred = { image: target, at: now.toISOString() };
    if (!already) logEstate(e, "upgrade", `image ${target} not applied: the machine is stopped and the subscription may not start it; retried after the next start`, now);
    await saveEstate(e, now);
    return { estate: e, outcome: "unchanged" };
  }
  const from = e.image ?? "unknown";
  logEstate(e, "upgrade", `updating the machine image ${from} -> ${target}${opts.force ? " (forced re-apply)" : ""}; armed posture re-verified afterwards`, now);
  await saveEstate(e, now);
  let launched: boolean;
  try {
    ({ launched } = await updateMachineGuarded(e, fly, () => estateMachineConfig(cfg, e.volume_id!, "armed", attestSigner(e.grantor))));
  } catch (err) {
    if (!(err instanceof EstateError && err.code === "machine_transitioning")) throw err;
    // The machine was changing state inside the lock: nothing was written. Deferred like a stopped machine, not failed.
    e.upgrade_deferred = { image: target, at: now.toISOString() };
    logEstate(e, "upgrade", `image ${target} not applied: the machine was changing state; retried later`, now);
    await saveEstate(e, now);
    return { estate: e, outcome: "unchanged" };
  }
  if (!launched) {
    // r7 F3: the check inside the lock staged the update (the machine stopped, or the owner stopped qualifying, after the
    // pre-check). Not a failed rollout: no posture poll (it would wake the machine through autostart and then halt the
    // fleet rollout on upgrade_failed_image); deferred like the pre-check case.
    e.upgrade_deferred = { image: target, at: now.toISOString() };
    logEstate(e, "upgrade", `image ${target} staged on the stopped machine, not started (the subscription may not start it); retried after the next start`, now);
    await saveEstate(e, now);
    return { estate: e, outcome: "unchanged" };
  }

  const origin = e.url ?? estateOrigin(e.app);
  const polls = opts.polls ?? 60;
  const sleepMs = opts.sleepMs ?? 5000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fail = async (note: string): Promise<{ estate: Estate; outcome: UpgradeOutcome }> => {
    const at = new Date();
    e.upgrade_failed_image = target;
    e.health = { ok: false, checked_at: at.toISOString(), note };
    logEstate(e, "upgrade", `FAILED: ${note}; rollout of ${target} halted for this estate`, at);
    await saveEstate(e, at);
    return { estate: e, outcome: "failed" };
  };
  for (let i = 0; i < polls; i++) {
    const p = await armedPosture(origin, fetchImpl);
    if (p.armed) {
      const fp = String(p.ledger?.key_fingerprint ?? "");
      if (e.fingerprints["ledger-sign"] && fp && fp !== e.fingerprints["ledger-sign"]) {
        return fail(`after the image update the ledger reports signing key ${fp.slice(0, 12)}…, not the one generated at bootstrap`);
      }
      const at = new Date();
      e.image = target;
      e.upgrade_failed_image = null;
      e.upgrade_deferred = null;
      e.health = { ok: true, checked_at: at.toISOString(), note: `armed on ${target}` };
      logEstate(e, "upgrade", `armed and healthy on ${target} (ledger build ${p.ledger?.build_sha ?? "?"})`, at);
      await saveEstate(e, at);
      return { estate: e, outcome: "upgraded" };
    }
    await sleep(sleepMs);
  }
  return fail(`the estate did not report the armed posture within ${Math.round((polls * sleepMs) / 1000)} s of the image update`);
}

// --- gateway routing ---------------------------------------------------------------

/**
 * Where a gateway request goes: the caller's own dedicated estate, or a refusal. There is no third outcome: no shared
 * route exists (consolidation item C-W0-15), so an account without a ready estate of its own is refused, never
 * served from a shared origin.
 */
export type Route =
  | { kind: "estate"; url: string; secret: string }
  | { kind: "refuse"; status: number; code: string; message: string; extra?: Record<string, unknown> };

/** The prefix of a Spin State Labs internal estate app (ADR-0167 RS10, Proposed); no customer record may name one. */
export const INTERNAL_ESTATE_APP_PREFIX = "ff-int-";

/**
 * A request is routed to the caller's own ready dedicated estate or refused. No shared route exists (C-W0-15). A record
 * that fails the ownership check (not this user's derived app and exact origin) is refused 502 `estate_misconfigured`.
 * An account with a paid or trialing tier gets 403 trial_no_estate or 503 estate_not_ready (fixed reason) in the states
 * where it has no ready estate; an account with no paid tier gets 403 no_estate_record or 503 estate_pending.
 */
export function resolveRoute(user: User, estate: Estate | null, now: Date = new Date()): Route {
  if (estate && estate.app.startsWith(INTERNAL_ESTATE_APP_PREFIX)) {
    return { kind: "refuse", status: 403, code: "no_estate_record", message: "This account has no dedicated estate; the gateway has nothing to route your key to." };
  }
  if (estate && estate.status === "ready" && estate.url && !estate.suspend_pending) {
    // Ownership: the record's app is the one derived from THIS user's id and its url is exactly the origin derived from
    // that app; a record with either altered (corrupted, tampered, or naming another estate) is never routed to.
    if (estate.app !== newAppName(user.id) || estate.url !== estateOrigin(estate.app)) {
      return { kind: "refuse", status: 502, code: "estate_misconfigured", message: "Your dedicated estate's address could not be verified; nothing was sent. Contact Spin State Labs." };
    }
    return { kind: "estate", url: estate.url, secret: estateSecret(estate.app) };
  }
  if (estate && (estate.status === "suspended" || estate.suspend_pending)) {
    return { kind: "refuse", status: 403, code: "estate_suspended", message: "Your dedicated estate is suspended (subscription not active). Its data is kept; reactivate billing to resume." };
  }
  if (estate && estate.status === "error") {
    return { kind: "refuse", status: 503, code: "estate_error", message: "Your dedicated estate failed to provision; retry from the dashboard or contact Spin State Labs." };
  }
  if (user.tier !== "sandbox") {
    const trial = trialInfo(user, now);
    if (trial) {
      return {
        kind: "refuse",
        status: 403,
        code: "trial_no_estate",
        message: "Your trial runs on the open-source install; your hosted dedicated estate starts with the first payment.",
        extra: { install_url: trial.install_url, days_left: trial.days_left, trial_ends_at: trial.ends_at },
      };
    }
    if (!estate || estate.status === "pending_manual") {
      const reason = !estate
        ? user.billing?.first_payment_pending
          ? "awaiting_first_payment" // F2: active, nothing paid yet (zero-amount invoice, 100% coupon)
          : "not_queued"
        : estate.test_hold
          ? "test_hold"
          : "pending_manual";
      return {
        kind: "refuse",
        status: 503,
        code: "estate_not_ready",
        message: "Your dedicated estate is not ready yet; the gateway refuses requests until it is.",
        extra: { reason },
      };
    }
    return { kind: "refuse", status: 503, code: "estate_provisioning", message: `Your dedicated estate is being provisioned (step ${estate.step}); try again in a few minutes.` };
  }
  if (!estate) return { kind: "refuse", status: 403, code: "no_estate_record", message: "This account has no dedicated estate; the gateway has nothing to route your key to." };
  if (estate.status === "pending_manual") {
    return { kind: "refuse", status: 503, code: "estate_pending", message: "Your dedicated estate has been queued but is not provisioned yet; the gateway refuses requests until it is ready." };
  }
  return { kind: "refuse", status: 503, code: "estate_provisioning", message: `Your dedicated estate is being provisioned (step ${estate.step}); try again in a few minutes.` };
}

/** True while a background worker holds the estate and has written recently. */
export function workerActive(e: Estate, now: Date = new Date()): boolean {
  if (!e.worker_until) return false;
  if (new Date(e.worker_until).getTime() <= now.getTime()) return false;
  return now.getTime() - new Date(e.updated_at).getTime() < 90_000;
}

/** The record as the dashboard sees it: no lease, log capped, nothing secret (there is nothing secret on it). */
export function publicEstate(e: Estate, now: Date = new Date()): Record<string, unknown> {
  return {
    app: e.app,
    worker_active: workerActive(e, now),
    region: e.region,
    status: e.status,
    step: e.step,
    steps: STEPS,
    attempts: e.attempts,
    error: e.error,
    url: e.url,
    grantor: e.grantor,
    roster: e.roster,
    fingerprints: e.fingerprints,
    public_keys: e.public_keys,
    self_agents: Object.keys(e.self_agents),
    posture: e.posture,
    anthropic_key_set_at: e.anthropic_key_set_at,
    image: e.image ?? null,
    health: e.health ?? null,
    upgrade_failed_image: e.upgrade_failed_image ?? null,
    created_at: e.created_at,
    updated_at: e.updated_at,
    ready_at: e.ready_at,
    suspended_at: e.suspended_at,
    suspend_pending: e.suspend_pending ?? null,
    resume_pending: e.resume_pending ?? null,
    log: e.log.slice(-20),
  };
}
