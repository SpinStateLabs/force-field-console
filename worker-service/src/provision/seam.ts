// The C5 section 4 seam (JobSeam, C-W4-51): a job here has passed intake's checks. Only `provision` and `status` are
// built. An accepted `provision` is only recorded here; machine.ts resume() runs its steps. A refusal writes the job's
// trace and audit row and throws SeamRefusal; while the flag is off nothing at all is written or called.

import { loadEstate, estateIds, putEstate } from "../lifetime/persist.ts";
import type { EstateRecord } from "../lifetime/types.ts";
import type { Job, JobSeam, VerifiedRecord } from "../intake/intake.ts";
import {
  closeJob, hasJob, hasOrganisation, inTx, insertProvisioning, loadProvisioning, openJob, type Provisioning,
} from "./persist.ts";
import { DEFAULT_ROSTER, isSafeIdentityText, newAppName, newEstateId } from "./steps.ts";
import { leaseHeld, project, type MachineDeps } from "./machine.ts";

/** `team` and `enterprise` are C-W4-56's. */
export const ENABLED_PROFILES: readonly string[] = ["sandbox", "individual"];
const LATER_PROFILES: readonly string[] = ["team", "enterprise"];
const BUILT: readonly string[] = ["provision", "status"];

export class SeamRefusal extends Error {
  constructor(readonly code: string) { super(code); }
}

function inputsOf(job: Job, record: VerifiedRecord | null): Record<string, unknown> {
  return {
    job_id: job.job_id, type: job.type, organisation_id: job.organisation_id, estate_id: job.estate_id,
    record: record && { sequence: record.sequence, status: record.status, product: record.product, plan: record.plan },
  };
}

export function provisioningSeam(deps: MachineDeps): JobSeam {
  const now = () => new Date(deps.nowMs());

  function refuse(job: Job, record: VerifiedRecord | null, code: string): never {
    inTx(deps.db, () => openJob(deps.db, job, inputsOf(job, record), now()));
    closeJob(deps.db, job.job_id, "refused", code, now());
    throw new SeamRefusal(code);
  }

  async function provision(job: Job, record: VerifiedRecord | null): Promise<void> {
    if (!record) refuse(job, record, "record_missing");
    if (record.organisation_id !== job.organisation_id) refuse(job, record, "record_mismatch");
    if (!deps.config) refuse(job, record, "fly_unconfigured");
    let input: { profile: string; grantor: string } | null = null;
    try { input = deps.inputs?.for(job, record) ?? null; } catch { input = null; }
    if (!input || typeof input.profile !== "string" || input.profile === "") refuse(job, record, "profile_unset");
    if (LATER_PROFILES.includes(input.profile)) refuse(job, record, "profile_not_enabled");
    if (!ENABLED_PROFILES.includes(input.profile)) refuse(job, record, "profile_unknown");
    if (typeof input.grantor !== "string" || !input.grantor.trim()) refuse(job, record, "grantor_unset");
    // src/lib/estates.ts assertSafeGrantor, before anything is created: length or characters the estate cannot take.
    if (!isSafeIdentityText(input.grantor)) refuse(job, record, "grantor_unsafe");
    const organisation = job.organisation_id;
    const estateId = newEstateId(organisation);
    // One estate per organisation: refused when any record exists, in any state. (Our own lifetime record with no
    // provisioning row is a creation cut off by a crash, and is carried on.)
    const other = estateIds(deps.db).some((id) => id !== estateId && loadEstate(deps.db, id)?.organisation_id === organisation);
    const own = loadEstate(deps.db, estateId);
    if (other || hasOrganisation(deps.db, organisation) || (own && own.state !== "provisioning")) refuse(job, record, "estate_exists");
    if (!leaseHeld(deps.lease)) refuse(job, record, "lease_lost");

    const at = now();
    const app = newAppName(organisation);
    const life: EstateRecord = {
      organisation_id: organisation, estate_id: estateId, purchase_key: `org:${organisation}`, profile: input.profile,
      display_name: app, host: `${app}.fly.dev`, state: "provisioning", stop_reason: null, ready_at: null,
      expires_at: null, stopped_at: null, destroy_after: null, destroy_hold: null, dispute_open: false,
      notice_t14_sent_at: null, notice_t1_sent_at: null, notice_stop_sent_at: null, notice_export_window_sent_at: null,
      export: { state: "none", built_at: null }, tombstone: null, custom_address: false,
      record: { sequence: record.sequence, issued_at: record.issued_at, status: record.status, expires_at: record.expires_at },
      window_record_sequence: null, pending_stop_reason: null,
    };
    const e: Provisioning = {
      estate_id: estateId, organisation_id: organisation, profile: input.profile, grantor: input.grantor,
      job_id: job.job_id, app, region: deps.config.region, status: "provisioning", step: "create_app", attempts: 0,
      polls: 0, error: null, log: [{ at: at.toISOString(), step: "queue", note: "queued for automatic provisioning" }],
      volume_id: null, machine_id: null, ips: [], url: null, roster: { ...DEFAULT_ROSTER, allowed_scope: [] },
      public_keys: {}, fingerprints: {}, self_agents: {}, posture: null, image: null, provision_retry: null,
      lease_until: null, created_at: at.toISOString(), updated_at: at.toISOString(), ready_at: null,
    };
    putEstate(deps.db, life, at);
    inTx(deps.db, () => {
      openJob(deps.db, { ...job, estate_id: estateId }, inputsOf(job, record), at);
      insertProvisioning(deps.db, e, at);
    });
    await project(deps, estateId);
    // Not driven here: that takes minutes and the intake poll is serial (C5 section 3). resume() carries it on.
  }

  async function status(job: Job, record: VerifiedRecord | null): Promise<void> {
    const e = job.estate_id === null ? null : loadProvisioning(deps.db, job.estate_id)?.e;
    if (!e) refuse(job, record, "estate_unknown");
    if (e.organisation_id !== job.organisation_id) refuse(job, record, "estate_not_bound");
    inTx(deps.db, () => openJob(deps.db, job, inputsOf(job, record), now()));
    const sent = await project(deps, e.estate_id);
    closeJob(deps.db, job.job_id, sent ? "projected" : "projection_failed", null, now());
  }

  return {
    async accept(job, record) {
      if (deps.enabled !== true) throw new SeamRefusal("provisioning_off");
      if (hasJob(deps.db, job.job_id)) return; // already taken: nothing twice
      if (!BUILT.includes(job.type)) refuse(job, record, "job_type_not_built");
      await (job.type === "provision" ? provision(job, record) : status(job, record));
    },
  };
}
