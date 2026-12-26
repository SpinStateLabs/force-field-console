# ff-estate-worker (C-W4-17, slices 1, 2a and image eligibility: files only)

The worker that will own the customer-estate records of truth (ADR-0165 D3-D6). This slice is the skeleton only:
no job intake, no Fly call, no business logic (the modules of C-W4-51 and C-W4-52, below, are not wired into it). It has no runtime dependencies: the store uses Node's built-in
`node:sqlite`, which is experimental in Node 22. The worker runs only on the pinned Node version (`NODE_PIN` in
`src/db.ts`, `engines` in `package.json`) and refuses to start if `node:sqlite` or a function it calls is missing.
The image must pin the same version. Alternative, to be re-decided before the live rehearsal: `better-sqlite3`.

| File | What | ADR-0165 |
|---|---|---|
| `src/store.ts` | one SQLite file, exclusive lock at open (a second process refuses), schema | D5a, D5 (c) |
| `src/audit.ts` | append-only, hash-chained audit log; UPDATE and DELETE refused by triggers | D5a |
| `src/seal.ts` | sealed-secret table, AES-256-GCM under `WORKER_SEALING_KEY`, bound to (estate, name, version); each seal writes its audit row in the same transaction | D6 |
| `src/backup.ts` | encrypted snapshot under `WORKER_BACKUP_KEY`, create-only object keyed by (epoch, sequence), restore onto a fresh path with the chain checked; the target also offers `exists` and `list` (read and list, still no delete) | D5a, D5c, D5d |
| `src/health.ts` | `GET /health` for Fly's machine check: no body accepted, fixed answer, no data; wildcard or public bind refused | D4a |
| `src/constants.ts` | `WORKER_LEASE_S` read only from the protocol-constants file at `WORKER_PROTOCOL_CONSTANTS_PATH` (X2 open value, X3 refused if also in the environment or the file's `constants_version` is not the pinned `[fixture]` one); `DESTRUCTIVE_ACK_S` from the environment (X2); start check `DESTRUCTIVE_ACK_S < WORKER_LEASE_S` | D5d "Lease length" |
| `src/clock.ts` | lease clock from `/proc/uptime` (counts kernel suspend: general knowledge, MEDIUM, C-W4-16 (n) checks it); injectable; no wall clock, no cross-machine comparison | D5d "Clocks" |
| `src/lease.ts` | lease manager over a `Receiver` interface and the backup target's epoch fence: counts min(`WORKER_LEASE_S`, `lease_granted_s`) from the send time; `epochs/<epoch+1>` check before each renewal; `guardAct`, `guardDestructive`; stop and alert on a superseded epoch; start refusal when behind; restore only by an explicit job; re-seed from the backup store | D5d; failures (d)-(f), (h), (i), (l), (m) |
| `src/intake/` | job intake modules (C-W4-51, section below); default off, not wired into `main.ts` | D4a, section 5 item 1 |
| `src/provision/` | the moved 13-step provisioning machine (C-W4-52, section below); default off, not wired into `main.ts` | D4a, D5a, D5d |
| `src/expiry.ts` | C-W4-27, the Sandbox timers: clock set once at ready (`expires_at = ready_at + 30 d`, Sandbox only; row 2b and a final provisioning failure never start it), level-triggered sweeper over the lifetime store, export-window notice at `ready_at + 22 d`, day-30 expiry (row 7); sweep interval and skew tolerance are open values that refuse unset. Not started by `main.ts` | ADR-0170 T4, T7, T15, rows 2, 2b, 3, 7; FFE C4 |
| `src/lifetime/` | the stop transition (rows 7, 8, 8a, 8b, 9, 10, 12, 13), the stop notice and the gateway answer ("expired, upgrade to resume" for `expired`, otherwise "stopped, reason") | ADR-0170 T3; FFE C4 section 2 |
| `src/main.ts` | process skeleton (the lease manager is not wired into it yet: no receiver to talk to until slice 2b) | - |
| `src/eligibility/` | image-eligibility gate applied before `provision` and `upgrade`: DSSE release-index verifier (Ed25519, `node:crypto`), trust policy, A8 pin and withdrawn set, K4 floor ceiling, D6 rollback rule, deploy-path stale-policy check; not wired into `main.ts` | ADR-0182 D1, D2, D4, D6; ADR-0184 K4, K3b (g), Amendment 1 (v); ADR-0166 D2, A8 |
| `fly.toml` | no service block, one volume, the health check under `[checks]` | D4a, D5d "Suspend" |

The store sequence is the audit head: every write appends its audit row in the same transaction, so each backup of a
changed store gets a new (epoch, sequence) key. Cutting rows off the end of the audit chain cannot be seen locally; the
D5d receiver, which records the highest sequence it has accepted, is what detects it (receiver: slice 2b).

Tests: `tests/worker-service/` (run by the repository's `npx vitest run`). `tests/worker-service/receiver-ref.ts` is an in-memory reference receiver for those tests only (D5d "Clocks", "Acts"); it is not the Console implementation and a test fails if anything under `src/` imports it.

## C-W4-51: job intake (built on fakes; default off)

The worker takes no inbound traffic. It takes the next job from a queue the Console writes, checks it, and hands only a
job that passed every check to the C-W4-52 seam (`JobSeam.accept(job, record)`, C5 section 4). A job is a hint: nothing
in it grants anything. Sources: ADR-0165 D4a, D4b and section 5 item 1; ADR-0161 E3, E11, GR1; contracts C1 and C5.

- **Job types:** `provision`, `status`, `set-customer-key`, `upgrade`, `resume`. There is no `destroy` type and no route.
  `handoff` and `gateway-credential` (D4a) are later items and are refused as unknown.
- **Job:** compact JWS, header exactly `{alg: "EdDSA", typ, kid}`, claims exactly the C5 section 1 fields. Every segment
  must be canonical unpadded base64url. `payload` and `proof` are allowed on `set-customer-key` only; `organisation_id`
  and `user_id` follow the handoff protocol's `org-` and `usr-` grammar, at most 128 characters. Signed by the Console signer (`src/lib/job-signer.ts`; nothing calls it yet).
- **On:** `pollOnce` does nothing unless `enabled` is true, which follows `WORKER_JOB_INTAKE` being exactly `on`
  (`intakeEnabled`). It takes nothing without the lease and checks the lease again before the handoff.
- **Order:** signature (known key, purpose `ff-estate-job`, current or next) → `aud` → time → nonce → type → fields and
  estate binding (the worker's own `estate_lifetime` record) → proof (`set-customer-key`) → entitlement record
  (`provision`, `upgrade`, `resume`).
- **Nonce:** the nonce and `job_id` are persisted (schema version 3) once checks 1-3 pass, and kept until the job's
  `exp` plus at least one maximum lifetime. A job refused by a later check has used its nonce: the Console signs a new one.
- **Entitlement:** pulled per job through `FeedPort` as the worker's own audience and verified as C1 section 3. Only an
  unexpired `active` or `comp` record pays. The newest sequence seen per organisation is persisted, with the newest
  issue time: once a record's signature, audience, organisation, mode and product check out, a higher sequence is
  stored even if the record is then refused (grant rule, times, unpaid), so an older granting record cannot come back.
  Two limits: a record issued in the future raises the sequence, and the issue time only when it is pulled again as current, and a granting record refused
  for an older issue time is not stored (a second pull would accept it as the one held).
- **Audit:** a `job_received` row (`job_id`) in the same transaction as the nonce, an `entitlement_seen` row with a new record, then `job_accepted`,
  `job_refused` or `job_handoff_failed`. Rows carry ids, codes and digests only: never the payload, proof, nonce or
  token. `set-customer-key` ciphertext is passed to the seam and not stored. A job is handed over at most once.

**Rollback** is turning the intake off (`WORKER_JOB_INTAKE` not `on`), not downgrading the binary. The store migration
to schema version 3 is one-way: once this version has opened a store, a build that knows only version 2 refuses it at
start.

### Refusal codes (C5 OPEN-2; the table in code is `src/intake/refusals.ts`)

| Code | Check | When |
|---|---|---|
| `intake_unconfigured` | before | key set, `typ`, maximum lifetime or skew is unset or malformed |
| `job_malformed` | before / 1 | not a canonical compact JWS, wrong header or `typ`, or claims that are not the closed set |
| `job_unknown_key` | 1 | `kid` not in the public key set |
| `job_wrong_purpose` | 1 | the key's purpose is not `ff-estate-job` |
| `job_key_retired` | 1 | the key is neither current nor next |
| `job_bad_signature` | 1 | signature does not verify |
| `job_wrong_audience` | 2 | `aud` is not `ff-estate-worker` |
| `job_lifetime_too_long` | 3 | `exp - iat` above the maximum |
| `job_not_yet_valid` | 3 | `iat` after now plus the skew |
| `job_expired` | 3 | now is at or after `exp` (no skew) |
| `job_replayed` | 4 | the nonce or the `job_id` was used |
| `job_unknown_type` | 5 | not one of the five types |
| `job_fields_invalid` | 5 | `estate_id`, `user_id`, `payload` or `proof` does not fit the type |
| `estate_not_bound` | 5 | the worker holds no such estate for this organisation |
| `proof_missing` | 6 | `set-customer-key` without `proof` |
| `proof_max_age_unset` | 6 | `JOB_PROOF_AUTH_MAX_AGE_S` unset (ADR-0165 section 5 item 7) |
| `proof_unverifiable` | 6 | no proof verifier |
| `proof_refused` | 6 | the verifier refused or failed |
| `audience_unset` | 7 | the worker's audience is unset |
| `entitlement_unconfigured` | 7 | pins unset, or for another audience |
| `feed_unavailable` | 7 | the pull failed |
| `record_absent` | 7 | no record |
| `record_unverifiable` | 7 | any other C1 code (the code is in the audit row) |
| `record_wrong_audience` | 7 | C1 `wrong_audience` |
| `record_mismatch` | 7 | C1 `wrong_organisation`, `wrong_mode`, `wrong_product` |
| `record_stale` | 7 | C1 `expired`, `lower_sequence`, `equal_sequence_different_body`, `issue_time_older` |
| `record_unpaid` | 7 | the record does not grant (`trialing` and `past_due` never do) |
| `lease_lost` | after | the lease lapsed during the checks |

### Open values (each fails closed)

| Value | Read from | Unset means |
|---|---|---|
| public key set (`kid`, `purpose`, `state`, `x`) | `WORKER_JOB_KEYS_PATH` | every job refused |
| job `typ` (C5 OPEN-1) | `WORKER_JOB_TYP`; signer `FF_ESTATE_JOB_TYP` | every job refused; signer refuses |
| `JOB_MAX_LIFETIME_S` | `WORKER_JOB_MAX_LIFETIME_S`; signer `FF_ESTATE_JOB_MAX_LIFETIME_S` | same |
| `IAT_SKEW_S` | `WORKER_JOB_IAT_SKEW_S` (positive integer) | every job refused |
| worker audience (C1 OPEN-2, C5 OPEN-4) | `WORKER_ENTITLEMENT_AUDIENCE` | every entitlement check refused |
| entitlement pins (`audience`, `schema_version`, `mode`, `max_grant_window_s`, `skew_s`, `keys.active`, `keys.standby`, `products`) | `WORKER_ENTITLEMENT_PINS_PATH` | every entitlement check refused |
| `JOB_PROOF_AUTH_MAX_AGE_S` | not read (a release constant) | `set-customer-key` refused |
| signing key and `kid` | `FF_ESTATE_JOB_SIGNING_KEY` (base64 PKCS8), `FF_ESTATE_JOB_KID` | signer refuses |

### Not built

- The live entitlement feed join and the worker's pull credential (C-W4-31); tests use a stub feed.
- The queue adapter and the Console route or store that writes it; job results and the status projection to the
  Console; the `FF-Worker-Request` header (C5 section 3).
- Real key generation and distribution of the public key set; pins files.
- The D4b proof verifier and the fresh membership resolve, so `set-customer-key` is refused.
- The loop that calls `pollOnce` and its wiring into `main.ts` (the machine behind the seam: C-W4-52, below).
- The C1 vectors are not vendored here: `tests/worker-service/intake/record-vectors.test.ts` pins the `vector_version` 5
  `index.json` and is skipped unless the files are in `worker-service/contracts/c1-vectors/` or `FF_C1_VECTORS_DIR`
  names them. No vector names a worker audience yet, so the item's gate stays open.

## C-W4-52: the provisioning machine (built on fakes; default off)

The Console's 13-step machine (`src/lib/estates.ts`, `src/lib/worker.ts`, the machine config of `src/lib/fly.ts`) now
also exists in `src/provision/`, on the worker store (schema version 4, additive). The steps are unchanged. The
Console's copy is neither changed nor deleted (C-W4-21); `tests/worker-service/provision/parity.test.ts` fails when the
step list, limits, self-agents, in-machine scripts, machine config, app name, durable stop or the order and arguments of
the Fly calls drift apart.

It runs only behind the intake seam (C5 section 4): `provisioningSeam(deps)` is a `JobSeam`. `deps.enabled` must be
exactly true, which follows `WORKER_PROVISIONING` being exactly `on`. Off, a handed-over job is refused
(`provisioning_off`) and nothing is written or called. An accepted `provision` is recorded, projected and returned:
the seam runs no step, so it does not hold up the serial intake poll (C5 section 3). `resume(deps)` is the drive entry:
it carries every unfinished estate on from its persisted step (a new job, after a restart, on each tick), each bounded
by the loop budget, so the worker loop runs it beside the intake poll. Nothing calls either from `main.ts`.

| # | Step | Source (`src/lib/estates.ts`) | Worker (`src/provision/machine.ts`) | Outside calls |
|---|---|---|---|---|
| 1 | `create_app` | :601 | :176 | create app on its own network |
| 2 | `allocate_ips` | :606 | :182 | list, allocate shared v4 and v6 |
| 3 | `create_volume` | :616 | :192 | list, create `ff_data` 1 GB |
| 4 | `set_base_secrets` | :625 | :201 | set `FIELD_SHARED_SECRET` |
| 5 | `create_machine` | :630 | :206 | list, create (boot posture) |
| 6 | `wait_boot` | :645 | :226 | three health GETs |
| 7 | `bootstrap` | :662 | :236 | exec |
| 8 | `provision_sentinel` | :676 | :249 | exec, set secret |
| 9 | `provision_gateway` | :677 | :250 | exec, set secret |
| 10 | `provision_crosswalk` | :678 | :251 | exec, set secret |
| 11 | `arm` | :692 | :262 | update machine |
| 12 | `wait_armed` | :698 | :268 | three health GETs |
| 13 | `done` | :575 | :128 | none |

- **Persisted and resumable:** one `provision_estates` row per estate, saved around every step. The 25 s step lease,
  6 attempts, 90 polls, three automatic retries (1 h, 2 h, 4 h) and 12 min loop budget are the source's. A save from a
  stale copy is refused. The automatic retry runs only when `paid(organisation)` answers true; without that port there
  is none.
- **Writer lease (D5d; ADR-0170 row 22):** checked before every Fly call, health request and projection post. A lost
  lease is not an attempt.
- **App and machine:** each app is created on a private network named as the app, and the step fails
  (`network_mismatch`) if the app is on another. Machine metadata is exactly `ff-portal=estate`,
  `profile=<sandbox|individual>`, `org=<organisation id>`. An existing machine without those tags is not adopted.
- **One estate per organisation.** The app name keeps the source derivation, over the organisation id (host naming:
  C-W4-19). The lifetime record (C-W4-53) is created as `provisioning` and set `running` at ready, with
  `ready_asserted` null so the C-W4-27 sweeper sends the ready confirmation to billingd once; a Sandbox gets
  `expires_at` = `ready_at` + 30 days.
  `purchase_key` is `org:<id>`, a stand-in: no purchase key reaches the worker (C-W4-18).
- **Stop owed at ready (T3 row 2b):** decided and executed by the lifetime modules (`decide`, `apply`), so it has the
  effects of any stop: machine stop, add-ons dormant, gateway answer `stopped`, stop notice. The machine stop
  (`src/provision/quiesce.ts`, as the Console's `quiesceMachine`) turns proxy autostart off, stops, waits and reads
  back twice. The other effects go through `StopEffectsPort`. Any failure, a lost lease, or a lifetime record written
  meanwhile leaves the record unmoved (never `running`, never overwritten); the next `resume` decides it again.
  No ready confirmation is owed for it.
- **Final failure (T3 row 3):** once no automatic retry is pending, the machine (if one was made) is stopped with the
  same durable stop, then the lifetime record is marked `provision-failed` (the clock never starts), then the job is
  closed. A failed stop alerts and leaves the record `provisioning` and the job open for the next settle.
- **`WORKER_PROVISIONING` stays off** until all of this is live: the ready confirmation to billingd (the C-W4-27
  sweeper and its signer), the stop path and the failure path, each with its real adapter. Until then no estate is
  provisioned by the worker.

### Jobs and refusals

`provision` and `status` only. Refused, before any Fly call, with `job_type_not_built` (`set-customer-key`, `upgrade`,
`resume`), `record_missing`, `record_mismatch`, `fly_unconfigured`, `profile_unset`, `profile_not_enabled` (`team`,
`enterprise`: C-W4-56), `profile_unknown`, `grantor_unset`, `grantor_unsafe` (not safe identity text, as the Console's signer rule), `estate_exists`, `lease_lost`, `estate_unknown`,
`estate_not_bound`. Intake records a refused hand-off as `job_handoff_failed`; the code is in the job's own row.

### Status projection

`ProjectionPort.post({epoch, seq, estate})`, after each step that changed something and for each `status` job. `epoch`
and `seq` are the D5d pair of C5 section 3; each post writes one audit row, so `seq` rises. `estate` holds
`organisation_id`, `estate_id`, `profile`, `app`, `region`, `status`, `step`, `steps`, `attempts`, `error`, `url`,
`fingerprints`, `public_keys`, `self_agents`, `posture`, `image`, `created_at`, `updated_at`, `ready_at`, `log` (last
20). C5 names no field list: these are the Console's `publicEstate` fields that the worker holds. Left out because the
worker does not hold or check them: `grantor`, `roster`, `worker_active`, `health`, `anthropic_key_set_at`,
`upgrade_failed_image`, `suspended_at`, `suspend_pending`, `resume_pending`. A failed post is an alert and does not
stop provisioning. The projection is never authority.

### Trace and audit

Each job handed over gets one `provision_job` audit row (ids, outcome, code, number of calls, cost), written at its
end (for `provision`: ready, or a failure that no automatic retry will pick up), and a trace
(`jobTrace`): inputs (ids; record sequence, status, product, plan), every call (name, app and ids, secret names; no
values, arguments, output or error text), cost and outcome. Cost is always `not computable`: no exact figure has a
source here. Calls of a later automatic retry are added to the trace of the job that created the estate. State changes
and projection posts have their own audit rows.

### Open values and ports (each fails closed)

| Value | From | Unset means |
|---|---|---|
| on/off | `WORKER_PROVISIONING` | off |
| Fly organisation, estate image | `WORKER_FLY_ORG_SLUG`, `WORKER_FLY_ESTATE_IMAGE` | `fly_unconfigured` |
| region, memory | `WORKER_FLY_REGION`, `WORKER_FLY_ESTATE_MEMORY_MB` | the source defaults `yyz`, 2048 |
| profile and grantor of a new estate | `EstateInputsPort`: neither the job (C5 section 1) nor the record (C1) carries them | `profile_unset` |
| estate shared secret | `SecretPort` (C-W4-20 gives each estate a sealed random one) | required port |
| dormant add-ons, gateway answer, stop notice | `StopEffectsPort` | a stop owed at ready stops the machine but is not recorded; alert |

### Not built

- The live Fly adapter (and its token), the health fetch wiring, and any adapter for the ports above.
- The Console's projection receiver and reader, and the `FF-Worker-Request` signing.
- Removing an estate: there is no destroy job type and none of the 13 steps removes anything. Destruction is the
  worker's own scheduled act (ADR-0170; C-W4-38).
- Retry by an operator, image upgrade, token renewal, health checks, suspend and resume, key placement, roster edits.
- Deletion of the Console's copy (C-W4-21).
- The item's gate: one end-to-end provision in the customer organisation.

## C-W4-53: the lifetime reconciler's Fly-backed ports (built on fakes; default off)

`src/lifetime/fly-ports.ts` (`flyLifetimePorts(deps)`) is the `ports` of `ReconcileDeps`. It acts only on the machine the
estate's provisioning row names, after the organisation, volume and machine tags match; it has no create or delete call.
Fly calls go through the provisioning machine's lease guard and trace. Not wired into `main.ts`.

- **Stop:** `quiesce` (autostart off, stop, wait, two agreeing reads). The volume is kept.
- **Start (`normal`):** the public services are written back with proxy autostart **off**, as the Console leaves a
  resumed estate (`ensureMachineRunning`), the machine is started and read back, and registry, ledger and delegation
  health must answer.
- **Start (`export-only`):** every service is removed from the config and read back before the start, so the proxy has
  no route to the machine. The gateway answer is not touched. The next sweep stops the machine.
- **Self-agent tokens:** as the Console's renewal (`RENEW_PY`): three mints, one secrets write, one restart, then
  `self_agents.*.provisioned_at` restarts the renewal clock.
- **Health:** the armed posture and the bootstrap ledger-key fingerprint, at most `MAX_POLLS` looks, `POLL_MS` apart.
- **Stop owed:** `stop_owed` on the lifetime record (in its JSON body; no schema change) is written before a resume
  starts the machine and cleared when the resume succeeds or a durable stop is confirmed. While set, every sweep
  retries the stop and alerts, and nothing is started (no resume, no export window). A resume whose start-side call
  failed or was given up on by its bound also leaves the stop owed: that call may still land.
- **Machine found running:** every sweep reads the machine of each stopped-like estate (`machineRunning`); one that is
  anything but `stopped` owes a stop (`machine_found_running`) and is stopped again in the same sweep. The token
  restart launches only a machine that is started (`skipLaunch` otherwise), so a late mint cannot start a stopped one.
- **Port bounds:** `startMachine`, `remintSelfAgentTokens` and `waitHealthy` declare their own bounds
  (`FLY_PORT_BOUNDS_MS`, from `MAX_POLLS`, `POLL_MS`, `HEALTH_FETCH_MS`, `WAIT_S`, `READBACK`, `MINT_EXEC_S`, plus one
  ordinary port bound); capped at 1 h each. One resume can hold the sweep lock about 36 minutes at worst.
- **Residual: a late gateway `open`.** A resume's `open` given up on by its bound fails the resume (stop owed) and the
  sweep ends by answering `stopped`; if the abandoned call lands after that, `open` stands until the next sweep
  re-sends `stopped`. The machine is stopped with autostart off throughout, so no request reaches it. Closing the window
  fully needs the gateway adapter to order answers (e.g. a sequence it refuses to go back on); owed to that adapter.
- A successful resume lifts the `resume failed` destroy hold the worker set; any other hold stays.

Open:

- **Serial sweep:** one slow resume delays the estates after it by up to the health bound (boot and armed waits are
  separate).
- **Export job transport (C-W4-28):** the export-only machine has no public route, so the job must use exec, the
  private network or outbound calls.
- The live `FlyPort` adapter (it now also needs `startMachine` and a `started` wait), the stop-effects and export-job
  adapters, and a record feed for the reconciler are not built.

## Owed (not in this slice)

- **Deployer (live):** create the app, its own private network and the encrypted volume, with no public and no Flycast
  address (D4a); set the secrets; pin the image to Node 22.23.5; run the restore
  rehearsal from a real backup onto a fresh volume with audit continuity checked (the item's Gate). Blocked on the
  class G credentials D3b, D3d and D5c (not minted) and on the D3c cost showing.
- **[placeholder] values:** backup storage product and its create-only write (C-W4-16 checks (j), (m)), backup schedule,
  RPO and RTO, region, machine and volume size.
- **D5d writer fencing, worker side: slice 2a (built).** Choices to know: each renewal first appends a `lease_renew`
  audit row so its sequence rises above the last; the store keeps the epoch it last claimed in `meta.lease_epoch` and
  start refuses when it differs from the receiver's; every start claims epoch + 1 (it never joins the current
  epoch), so a restart waits for the old lease's expiry + margin; a refused claim does not create `epochs/<n>`
  (receiver first, then the create-only object); a manager renews only after it has claimed an epoch in this
  process; re-seed refuses a store whose epoch is below the backup store's highest, and compares sequences only
  within one epoch.
- **Known weaker check (review NIT):** `restore` job validation compares the job's key with its (epoch, seq), that the
  object exists and the store head; it does not decrypt the backup or compare its chain head (the restore function does).
- **Stuck state, fail closed (owed to 2b / the receiver):** if the receiver granted epoch n and the worker crashed
  before `epochs/<n>` or the store's epoch was written, every later start refuses `stale_epoch` (or the fence holds
  n). The receiver still holds its record, so re-seed refuses (`reseed_not_needed`): the only way out is a restore
  job. A failed claim transaction rethrows the SQLite error without an alert (fail closed, silent): alert owed.
  Recovery is a receiver question and is not built.
- **PR 69 review notes, recorded (owed to 2b):** (2) `backup(db, key, target, epoch, ...)` takes its epoch from the
  caller and checks no lease; when the manager is wired into `main.ts`, every backup write must call `guardAct()`
  first and take its epoch from `LeaseManager.currentEpoch`, never from elsewhere. (6) Re-seed under epoch n with no
  backup written under n compares against sequence 0, so any store at epoch n passes, an older copy of the holder's
  volume included; this follows failure (f) to the letter and rests on backups existing. The receiver (2b) or an
  ADR-0165 delta states it as a residual. Built from the same review: a stored epoch that is not a non-negative
  integer refuses (`epoch_unreadable`), and every failed renewal alerts (`receiver_unreachable`,
  `receiver_epoch_behind`, `receiver_renew_refused`, `receiver_bad_answer`).
- **D5d, slice 2b (not built):** the Console receiver (durable record, atomic compare-and-set across Netlify instances,
  signed `FF-Worker-Request` JWS; it must hold a lost-record claim until loss time + `WORKER_LEASE_S` + margin, as the
  reference receiver does), the receiver store's name, the concurrent-instance claim and renewal test that gates
  every customer estate, the receiver's check of the `restore` audit row (it accepts a lower sequence only with it), and signing that row with
  the result key (D5d "Restore"; not built: the row is unsigned here),
  the HTTP `Receiver` the worker uses, wiring of the lease manager into `main.ts`, the `auto_stop_machines`
  configuration test, and C-W4-40's reconciliation sweeper before a restored worker takes a job.
- **Production constants:** `WORKER_LEASE_S`, `WORKER_LEASE_MARGIN_S`, `DESTRUCTIVE_ACK_S` and the real
  `constants_version` are `[placeholder]` by ADR delta; the protocol-constants file path is C-W7-08's. Tests use
  `[fixture]` numbers only.
- **Eligibility (built, default off):** `src/eligibility/` carries every `elig-*` test of ADR-0182 and ADR-0166, the
  ADR-0184 K4 tests, Amendment 1 (v) and `worker-deploy-stale-policy` (`tests/worker-service/eligibility.test.ts`,
  titles are the ADR test names). Choices to know: the trust-policy file format (`ff.estate-trust-policy.v1`, keys
  listed in the order added) is this module's, and the release job must read the same one; the A8 record (pin and
  withdrawn set) is its own file (`FilePinStore`), apart from the audit log in the store, so the store schema does not
  change; the effective pin is the higher of that file and the audit log (`elig_pin`, `elig_withdrawn_seen` rows);
  every verified index that passes K4 and the pair and floor rules grows the withdrawn set and then advances the pin,
  even when it is expired, future-issued or over `max_ttl` or the R6 clock check is unset (ADR-0182 D2: "empty store
  for eligibility only, never for pinning"); the clock and freshness gate eligibility only; two verified indexes in
  the store with one pair and different payloads refuse (`elig-seq-fork`); any exception inside a decision is a
  refusal and is audited; `floor` and `floor_version` are integers; refusals not named by an ADR test are
  `elig-malformed`, `elig-pin-record-unreadable`, `elig-not-open` and `elig-internal-error`.
- **Eligibility and backup (for the backup owner):** the pin file is not in the backup. After a store restore with the
  pin file lost, the pin falls back to the audit maximum at backup time and is restored from the next verified index at
  or above it, with an `elig-pin-restored` alert (A8 permits this; a lower store refuses every image).
- **Eligibility (not built):** wiring into `main.ts` and the job path (C-W4-51/52, C-W4-39); the registry reader
  (c4, not minted, ADR-0182 D8); the Fly API reader for the live image and private addresses; the R6 clock check
  (open value: until set every image is refused, `elig-clock-unset`); the trust policy and floor record with
  `floor_ceiling` built into the image (paths `[placeholder]`); the deploy path that calls
  `checkWorkerDeployPolicy`, the K3 history walk and the `reattest_c0` descent check; the C-W4-40 alert route for
  `elig-pin-restored`, `elig-seq-fork`, `elig-floor-above-image` and `elig-floor-no-target`. Residuals RR14 (forged
  entries can satisfy `elig-floor-no-target`) and RR23 (no recovery lowers a pinned floor; the lift is a fresh pin
  store by reviewed runbook step) stand.
- **Open question for C-W4-16 check (k):** the item row asks for health "reachable only on the worker's own network",
  while D4a asks that nothing on that network can open the port. The bind here is the private address; which reading
  holds is for that check. The same check must confirm that Fly's `[checks]` probe reaches a port bound only to
  the private (6PN) address; if it does not, the check fails and the deploy stops (fails closed, nothing exposed).
- **Image build:** the Dockerfile and the CI digest pin (D3a) come with the image release path.

## C-W4-27 (Sandbox expiry): behaviour and what is owed

The code is built and tested against fakes only (the store is the real one). Cases c1 and c2 of
`contracts/C4-estate-records.json` drive the tests. The task's Gate (a test estate walks purchase to stop under a
compressed clock) is met only as a rehearsal against fakes here; the live walk is C-W4-31.

- **One owner each.** `src/expiry.ts` decides when a Sandbox is due and sends the export-window notice. The stop
  itself, the stop notice and the gateway answer are `src/lifetime/`.
- **The day-30 stop does not wait for any notice.** The stop and export-window notices are informational (ADR-0170 T7);
  only destroy is gated on recorded notices. A notice counts as sent only when its stamp and the mail sender's accepted
  record for that request are both stored (C4 section 0, correction 5); otherwise it is asked again. The stop notice is
  retried by the lifetime reconciler (`WORKER_LIFETIME_RECONCILER`), the export-window notice by the sweeper.
- **No stale writes.** Each estate is read again before it is acted on, and every write is compare-and-swap.
- **One loop at a time.** The sweeper and the lifetime reconciler both hold one in-process lock (`src/serial.ts`) for a
  whole sweep, so neither sends effects for an estate while the other has effects out on it; the reconciler also runs no
  effect for a record that changed while the record port was out. Across processes this rests on the lease
  (ADR-0165 D5d). The lock does not cover a call given up on after its time limit: it can still land later.
- **Gateway answer is level-triggered.** At the end of every sweep, either loop re-sends each estate's answer from its
  stored record (`open` for `running`; `stopped` with the reason for `stopped`, `destroy-eligible`,
  `awaiting-protected-act`, `export-only` and `resuming`), under a live lease. So a late gateway call stands only until
  the next sweep. This costs one idempotent call per estate per sweep. A failing re-send alerts once per estate.
- **Lost stop answer.** A `stop_intent` is stored before the machine is stopped. A later sweep finishes the stop if it is
  still due, or starts the machine again and alerts (`stop_unconfirmed_restarting`) if the estate was upgraded.
  Add-ons made dormant by the lost stop have no wake port: the alert asks for a check.
- **Clock.** A new process does nothing until `Ports.trustedTime()` agrees with the wall clock within the skew tolerance
  (`clock_unverified`). The wall time of the last good sweep is stored, so an earlier clock is refused after a restart
  too (`clock_backward`). That value gets an audit row on a process's first good sweep only, so later updates of it do
  not move the store sequence. Within a process the wall clock is checked against the boot clock; a skew refusal
  (`clock_skew`) is not re-baselined and repeats until the two agree again. To recover, correct the host clock; a
  restart is accepted only if the corrected clock agrees with the time reference. The lifetime reconciler has no time
  reference of its own: it acts only on integer epoch seconds that are not below the sweeper's stored high-water mark,
  its own (`reconcile_high_water`, raised on every time it accepts under the lease, so it works with the sweeper off and
  across restarts) nor an earlier read in the same sweep; otherwise it alerts and acts on nothing (the gateway re-send
  still runs). A forward jump is not detected there. Its mark is separate so that an unverified time never moves the
  sweeper's. The first sweep on a store with neither mark has nothing to compare with.
- **Alerts.** A stop notice or ready assertion that keeps failing is asked for every sweep and alerted once (again
  after a restart, or for a new stop). An estate made ready before `ready_asserted` was recorded is not asserted again.
- **Ports.** Each port call, in both loops, is bounded (30 s by default; the export job 1 h; both chosen values). The
  sweeper waits while an export job runs, and refuses further sweeps (`sweep_overlap`) until it has had its turn. A paid-state answer that is neither known
  value stops nothing (`paid_state_unknown`); a paid-state read that fails or times out stops anyway (row 7).
- **Residual risks.** A call given up on can still complete later.
  - A late notice request can send a second mail. It is not cancelled here. De-duplication is owed to the mail adapter
    and sender (C-W2-30 / C-W4-53). Each retry carries a new request id, so de-duplicating by request id alone does not
    remove this second mail: the sender also needs to know which estate, notice and stop a request is for.
  - A late machine stop arriving after the machine was started again is not detected.
  - A store restored from a backup would re-send answers from old records. The restore wiring must hold the re-send
    until the fresh record pull (ADR-0170 T2).
  - A high-water mark stored from a wrong time needs operator correction. After a forward jump the reconciler refuses
    every sweep, alerting each time, until the clock passes `reconcile_high_water` or an operator corrects that row.

| Owed | Owner |
|---|---|
| Adapters behind `Ports.effects` (machine stop and start, gateway, add-ons, stop notice) | C-W4-53 |
| Notice signer behind `Ports.notice`. The two templates, `estate_export_window_open` and `estate_sandbox_expired`, are in FFE PR 233; their wording is `[placeholder]`. The other stop reasons have no template | C-W2-30 / FFE |
| Ready-assertion signer behind `Ports.assertReady` (row 2; withheld, billingd refunds under E8b (a)) | billingd / C-W3-17 owner |
| The time reference behind `Ports.trustedTime` | the wiring item |
| Starting the sweeper from `main.ts` with the lease manager's `guardAct` | after slice 2b |
| Row 2a (branch 1b, `capture_failed`) | not built: ADR-0170 row 1b is not decided |
| C4 section 1 table: the accepted notice records, request ids, `ready_asserted` and `stop_intent` are worker extensions | C4 owner (FFE) |

Sweep values: `WORKER_SWEEP_INTERVAL_S` = 300 and `WORKER_SWEEP_SKEW_TOLERANCE_S` = 30 in `fly.toml` (FFE ADR-0170
Revision 11, accepted in Revision 12). `main.ts` validates them at start-up only when `WORKER_EXPIRY_SWEEPER` is `on`
(default off). Overlapping sweeps are refused (`sweep_overlap`).
