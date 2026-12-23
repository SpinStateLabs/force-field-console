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
| `src/expiry.ts` | C-W4-27, the Sandbox timers: clock set once at ready (`expires_at = ready_at + 30 d`, Sandbox only; row 2b and a final provisioning failure never start it), level-triggered sweeper over the lifetime store, export-window notice at `ready_at + 22 d`, day-30 expiry (row 7); sweep interval and skew tolerance are open values that refuse unset. Not started by `main.ts` | ADR-0170 T4, T7, T15, rows 2, 2b, 3, 7; FFE C4 |
| `src/lifetime/` | the stop transition (rows 7, 8, 8a, 8b, 9, 10, 12, 13), the stop notice and the gateway answer ("expired, upgrade to resume" for `expired`, otherwise "stopped, reason") | ADR-0170 T3; FFE C4 section 2 |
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
  restart is accepted only if the corrected clock agrees with the time reference.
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
  - A high-water mark stored from a wrong time needs operator correction.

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
