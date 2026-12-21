# ff-estate-worker (C-W4-17, slices 1 and 2a: files only)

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
| `src/expiry.ts` | C-W4-27: Sandbox clock set once at ready (`expires_at = ready_at + 30 d`, Sandbox only; row 2b and a final provisioning failure never start it), level-triggered sweeper with an injectable wall clock cross-checked against the boot clock, export-window notice at `ready_at + 22 d`, day-30 stop through a `stop` port with its notice, gateway answer "expired, upgrade to resume"; one audit row per transition; sweep interval and skew tolerance are open values that refuse unset | ADR-0170 T4, T7, T15, rows 2, 2b, 3, 7; FFE C4 |
| `src/main.ts` | process skeleton (the lease manager is not wired into it yet: no receiver to talk to until slice 2b) | - |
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
- **Image eligibility** (`elig-*` tests of ADR-0182 and ADR-0166; ADR-0184 K4, K3b (g), Amendment 1 (v)): C-W4-19,
  which the W4 row lets carry them ("C-W4-17 or C-W4-19").
- **ADR-0182 D2, D4 and D6**, which the W4 row also lays on the worker: not in this slice (no image or deploy logic
  here); owed with the image eligibility work.
- **Open question for C-W4-16 check (k):** the item row asks for health "reachable only on the worker's own network",
  while D4a asks that nothing on that network can open the port. The bind here is the private address; which reading
  holds is for that check. The same check must confirm that Fly's `[checks]` probe reaches a port bound only to
  the private (6PN) address; if it does not, the check fails and the deploy stops (fails closed, nothing exposed).
- **Image build:** the Dockerfile and the CI digest pin (D3a) come with the image release path.

## C-W4-27 (Sandbox expiry): owed, not in this change

The code is built and tested against fakes only. `vendor/C4-estate-records.json` is FFE's C4 fixture at FFE
`51bcb27`, pinned by `vendor/C4-estate-records.json.sha256`; cases c1 and c2 drive the tests. The task's Gate
(a test estate walks purchase to stop under a compressed clock) is met only as a rehearsal against fakes here; the live
walk is C-W4-31.

| Owed | Owner |
|---|---|
| SQLite estate table and an `EstateRepo` whose `commit` writes the record and its audit row in one transaction | C-W4-18 |
| The real stop path behind `Ports.stop` (idempotent: stopping a stopped machine succeeds) | C-W4-53 |
| Notice signer behind `Ports.notice`. The two templates, `estate_export_window_open` and `estate_sandbox_expired`, are in FFE PR 233 (draft); their wording is `[placeholder]` | C-W2-30 / FFE |
| Ready-assertion signer behind `Ports.assertReady` (row 2; withheld, billingd refunds under E8b (a)) | billingd / C-W3-17 owner |
| Wiring the sweeper into `main.ts` with the lease manager's `guardAct` | after slice 2b |
| Row 2a (branch 1b, `capture_failed`) | not built: row 1b does not exist until Don rules |
| Merge of the C4 corrections in FFE PR 233. Correction 5: the accepted record is stored beside each stamp. Addition 6: the export notice is sent only inside `[ready+22d, ready+29d)`, which is built here, so c2 holds for the whole record | C4 owner (FFE) |

Sweep values: `WORKER_SWEEP_INTERVAL_S` = 300 and `WORKER_SWEEP_SKEW_TOLERANCE_S` = 30 in `fly.toml`, FFE ADR-0170
Revision 11, accepted by Don 2026-12-20T22:47:25Z. A skew refusal is not re-baselined: it repeats (alerting each sweep)
until the wall clock agrees with the boot clock again (fail closed). To recover, correct the host clock and
restart the worker: a new process takes a new baseline on its first sweep. Do not restart before the clock is
corrected, or the new baseline takes the wrong clock and can stop a Sandbox early. Overlapping sweeps are refused (`sweep_overlap`).

Residual risks: a wall-clock jump while the worker is down is not seen by the boot-clock cross-check (the first sweep
after start has no baseline; the backward high-water mark is per process); a crash between the stop call and the
record write repeats the stop next sweep, so `stopped_at` and `destroy_after` move later (the safe direction).
