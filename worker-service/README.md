# ff-estate-worker (C-W4-17, slices 1, 2a and image eligibility: files only)

The worker that will own the customer-estate records of truth (ADR-0165 D3-D6). This slice is the skeleton only:
no job intake, no Fly call, no business logic. It has no runtime dependencies: the store uses Node's built-in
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
| `src/main.ts` | process skeleton (the lease manager is not wired into it yet: no receiver to talk to until slice 2b) | - |
| `src/eligibility/` | image-eligibility gate applied before `provision` and `upgrade`: DSSE release-index verifier (Ed25519, `node:crypto`), trust policy, A8 pin and withdrawn set, K4 floor ceiling, D6 rollback rule, deploy-path stale-policy check; not wired into `main.ts` | ADR-0182 D1, D2, D4, D6; ADR-0184 K4, K3b (g), Amendment 1 (v); ADR-0166 D2, A8 |
| `fly.toml` | no service block, one volume, the health check under `[checks]` | D4a, D5d "Suspend" |

The store sequence is the audit head: every write appends its audit row in the same transaction, so each backup of a
changed store gets a new (epoch, sequence) key. Cutting rows off the end of the audit chain cannot be seen locally; the
D5d receiver, which records the highest sequence it has accepted, is what detects it (receiver: slice 2b).

Tests: `tests/worker-service/` (run by the repository's `npx vitest run`). `tests/worker-service/receiver-ref.ts` is an in-memory reference receiver for those tests only (D5d "Clocks", "Acts"); it is not the Console implementation and a test fails if anything under `src/` imports it.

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
