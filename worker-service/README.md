# ff-estate-worker (C-W4-17, slice 1: files only)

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
| `src/backup.ts` | encrypted snapshot under `WORKER_BACKUP_KEY`, create-only object keyed by (epoch, sequence), restore onto a fresh path with the chain checked | D5a, D5c, D5d |
| `src/health.ts` | `GET /health` for Fly's machine check: no body accepted, fixed answer, no data; wildcard or public bind refused | D4a |
| `src/main.ts` | process skeleton | - |
| `fly.toml` | no service block, one volume, the health check under `[checks]` | D4a, D5d "Suspend" |

The store sequence is the audit head: every write appends its audit row in the same transaction, so each backup of a
changed store gets a new (epoch, sequence) key. Cutting rows off the end of the audit chain cannot be seen locally; the
D5d receiver, which records the highest sequence it has accepted, is what detects it (slice 2).

Tests: `tests/worker-service/` (run by the repository's `npx vitest run`).

## Owed (not in this slice)

- **Deployer (live):** create the app, its own private network and the encrypted volume, with no public and no Flycast
  address (D4a); set the secrets; pin the image to Node 22.23.5; run the restore
  rehearsal from a real backup onto a fresh volume with audit continuity checked (the item's Gate). Blocked on the
  class G credentials D3b, D3d and D5c (not minted) and on the D3c cost showing.
- **[placeholder] values:** backup storage product and its create-only write (C-W4-16 checks (j), (m)), backup schedule,
  RPO and RTO, region, machine and volume size.
- **D5d writer fencing** (lease, epoch, receiver store with compare-and-set, `epochs/<n>` create-only claim, the
  restore job, and the C-W4-17 tests that D5d and failures (d), (f), (h), (l) and (m) name): slice 2.
- **Image eligibility** (`elig-*` tests of ADR-0182 and ADR-0166; ADR-0184 K4, K3b (g), Amendment 1 (v)): C-W4-19,
  which the W4 row lets carry them ("C-W4-17 or C-W4-19").
- **ADR-0182 D2, D4 and D6**, which the W4 row also lays on the worker: not in this slice (no image or deploy logic
  here); owed with the image eligibility work.
- **Open question for C-W4-16 check (k):** the item row asks for health "reachable only on the worker's own network",
  while D4a asks that nothing on that network can open the port. The bind here is the private address; which reading
  holds is for that check. The same check must confirm that Fly's `[checks]` probe reaches a port bound only to
  the private (6PN) address; if it does not, the check fails and the deploy stops (fails closed, nothing exposed).
- **Image build:** the Dockerfile and the CI digest pin (D3a) come with the image release path.
