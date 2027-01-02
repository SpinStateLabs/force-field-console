# Force-Field Console

**Force-Field Protocol** governance platform by Spin State Labs
("Force-Field as a Service", v0.2.2).

> Renamed 2026-10-04: formerly Force-Field Portal (`force-field-portal`, then
> `force-field-sandbox`). Live at https://force-field-console.netlify.app, the console of the
> **Sandbox** environment; the two old `*.netlify.app` names are held by stub sites that
> `301` there. The Netlify Blobs store keeps its original name, `portal`.

The console provides user registration/login, API key management, tiered rate limits, Stripe
billing for the paid tiers, automatic provisioning of one dedicated engine estate per paying
account on Fly.io, and an authenticated API gateway that proxies `/api/v1/*` to the caller's
estate (a Force-Field Protocol engine: thirteen FastAPI services behind one reverse-proxy origin
with path prefixes such as `/registry`, `/ledger`, `/delegation`, `/sentinel`, `/killswitch`,
`/governor`, `/replay`, `/gateway`, `/federation`, `/lifecycle`, `/attest`, `/crosswalk`).

Every capability is **configuration-gated and reports itself honestly**: `/api/health` exposes
`billing_configured` and `provisioning_configured` (plus, since 0.2.3,
`stripe_mode` = `test` | `live` | `null` from the Stripe key prefix only, and
`test_mode_provisioning`, true only when `STRIPE_TEST_MODE_PROVISIONING` is exactly `true`); an endpoint whose
configuration is absent answers `501` with a named error code, and the landing page renders its
pricing note from those flags (see "Honest state of this deployment" below).

## Tiers

| Tier | Requests/min | Requests/day | Price (USD/mo) | Estate |
| --- | --- | --- | --- | --- |
| Sandbox | 10 | 200 | 0 | none: the gateway refuses the key (`403 no_estate_record`) until the account has a ready dedicated estate |
| Operator | 60 | 5,000 | 49 | dedicated estate on Fly.io |
| Estate | 300 | 50,000 | 249 | dedicated estate on Fly.io |

The prices in `src/lib/tiers.ts` are display copy; what is actually billed is the Stripe Price
referenced by `STRIPE_PRICE_OPERATOR` / `STRIPE_PRICE_SOVEREIGN`. Only the Stripe webhook writes
a paid tier: a subscription in a granting status (`active`, `trialing`, `past_due`) with a known
price sets the tier; anything else drops the account to Sandbox.

## Local development

```sh
npm install
netlify dev
```

- `npm test` runs the vitest suite (unit tests; Stripe and Fly are mocked at the fetch level).
- `FF_LIVE_FLY=1 npx vitest run tests/live/provision.live.test.ts` runs the LIVE provisioning
  rehearsal: it creates a real `ff-est-*` app in the Fly org, drives the whole state machine
  against the real estate image, verifies the armed posture off-box, and destroys the app
  (`FF_LIVE_KEEP=1` keeps it). It needs `FLY_API_TOKEN` (or a `fly auth login` on the machine)
  and costs a few cents. It is skipped otherwise.
- Requires Node >= 20 and the Netlify CLI (`npm i -g netlify-cli`).
- Set `SESSION_SECRET` in your environment (or a `.env` used by `netlify dev`) before
  exercising auth locally.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | Yes | HMAC key of the attempt counters (`src/lib/authlimit.ts`). Sessions are server-side records and no longer use it. Auth endpoints fail without it. |
| `CONSOLE_OIDC` | No (default off) | Only the exact value `on` mounts the OIDC client (`/auth/start`, `/auth/callback`) and the claim start (`/api/auth/claim`); anything else answers 404 and the legacy login works as before. |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | With `CONSOLE_OIDC=on` | The `ff-console` client of the account plane's tenant (`infra/auth0/clients.yaml`), `client_secret_post`. Set by name in Netlify; never committed. |
| `OIDC_REDIRECT_URI` | No | Must equal `https://ops-console.force-field.ai/auth/callback`; any other value refuses to start. |
| `PRELOGIN_GLOBAL_CAP` | Yes | Attempts allowed per 900 s window across ALL sources, counted together over every pre-login entry point: `POST /api/auth/login`, `POST /api/auth/register`, `POST /api/auth/claim` and `GET /auth/start`. REQUIRED, no built-in default: canonical ASCII digits, 1 to 999999999. Unset or invalid refuses these four entry points with `503` (`sign_in_unavailable`, "Sign-in is unavailable.", naming no setting; `/auth/start` answers a bare 503) and logs `ALERT prelogin_global_cap_unset`; over the cap they answer `429` with `retry-after`. An attempt already refused by a per-source rule does not count against the cap, so one source cannot use it up. `GET /auth/callback` is not counted against the cap: it needs a `state` that matches the cookie and a live pre-login record, which only the guarded `/auth/start` creates (src/lib/oidc.ts:238-242). The per-source rules run first by design, so a refusal by the global cap has still spent the caller's per-source budgets (register's window is 3600 s). Residual: if the compare-and-set on the global counter cannot be written after its retries (contention), the attempt is admitted against a per-instance budget of at most the cap per window; past it the attempt is refused (`429`, as over the cap). Those admissions are uncounted in the shared counter until a later global write in the same window succeeds and adds them (the counter may then exceed the cap and answer full); pending from a past window is dropped. An instance's budget state only moves forward in time, and pending admissions are taken by one write at a time, so a late request from an earlier window cannot reset the budget and concurrent writes cannot count the same admissions twice. The real bound per window is therefore: admissions ≤ instances × cap (contended, uncounted) + the counter. The per-source limits run first and still apply and stay hard. Contention logs `ALERT prelogin_global_cap_contention` (at most one per 60 s per instance, with the count of events since the last line and `contended_admitted=<n>`, this instance's contended admissions in the window; also readable as `contendedAdmitted()` in src/lib/authlimit.ts, as the Console has no metrics endpoint). The unset-cap answer is a generic 503 `sign_in_unavailable` that names no setting; `ALERT prelogin_global_cap_unset` is limited the same way. The 503 for an unset cap applies only once the route is reached; earlier answers come first: 404 when `CONSOLE_OIDC` is off, 400 for a body that is not JSON (claim), and 403 when sign-ups are closed (register). On the claim start an unset or invalid `CLAIM_PENDING_TTL_S` answers at the same point as the unset cap, after the attempt is counted, with the same 503 `sign_in_unavailable` (logs `ALERT claim_pending_ttl_unset`, limited like the others); `/auth/start` does not read that setting, so the two answers together can still tell which of the two is unset (accepted: no setting is named). Recommended value: 600 per 900 s (coordinator ruling 2026-12-20, LOW; 20x the per-source oidc_start limit (30/900, src/lib/authlimit.ts:30), same 900 s window). The tests set their own value in `tests/setup-env.ts`; set one in local dev too. |
| `CLAIM_PENDING_TTL_S` | With `CONSOLE_OIDC=on` | Lifetime of a pending claim, whole seconds. REQUIRED: canonical digits, 3600 to 7776000; unset or outside refuses claim starts with the generic `503` `sign_in_unavailable` (`ALERT claim_pending_ttl_unset`) and later claim steps with `open_value_unset`. The value to set is `[placeholder]` for Don. |
| `OIDC_TOKEN_TIMEOUT_MS` | No | Timeout of the token exchange; `[placeholder]` default 10000. |
| `OIDC_IAT_SKEW_S` | No (default 0) | How far an ID token's `iat` may be ahead of the clock (open value `IAT_SKEW_S` of `specs/handoff-protocol.md`). |
| `STRIPE_SECRET_KEY` | For billing | Stripe secret key. Billing is configured only when all four `STRIPE_*` variables are set. |
| `STRIPE_WEBHOOK_SECRET` | For billing | Signing secret of the `/api/billing/webhook` endpoint (`whsec_…`). |
| `STRIPE_PRICE_OPERATOR` | For billing | Stripe Price id billed for Operator. |
| `STRIPE_PRICE_SOVEREIGN` | For billing | Stripe Price id billed for Estate. |
| `STRIPE_PRICE_OPERATOR_ACCEPTED` / `STRIPE_PRICE_SOVEREIGN_ACCEPTED` | No | Further Price ids (comma separated) that map to the tier, e.g. the old Price after a price change or another interval. Never used for Checkout. An id listed for both tiers (sale or accepted) maps to neither: billing stays on, one `ALERT price_config_shared` line is logged, `/api/health` shows `price_config_shared: true`, and Checkout answers `501` for a tier whose own sale Price is shared, until the variables are fixed. |
| `STRIPE_TEST_MODE_PROVISIONING` | No (default off) | Only the exact value `true` lets a Stripe **test-mode** event (`livemode: false`) provision, resume or start a Fly estate. Unset (or any other value): a test-mode grant sets the tier but queues the estate as `pending_manual` with `test_hold`, which is never promoted, and makes no Fly call; an event whose `livemode` is missing or not a boolean is held the same way even with the opt-in. A later live-mode grant releases the hold. An existing estate that is not yet running (`pending_manual`, `provisioning`, `error`) is held as well; an estate that is already `ready` keeps its maintenance (renewal, image upgrade, health read) but is never started or resumed by a test-mode grant, and a pending suspension is still carried out. |
| `ENTITLEMENT_RECORD` | No (default off) | Only `enforce` (any case) takes tier and estate entitlement from a signed record instead of the billing fields. Read [docs/entitlement-record.md](docs/entitlement-record.md) before setting it: without a record feed and configuration every account is refused. |
| `ENTITLEMENT_CONFIG` | With `ENTITLEMENT_RECORD=enforce` | Public keys, time limits and the plan map of the record, as one JSON value (same document). |
| `FLY_API_TOKEN` | For provisioning | Org-scoped Fly token (apps, volumes, machines, IPs, secrets). Provisioning is configured only when this, `FLY_ORG_SLUG`, `FLY_ESTATE_IMAGE` and `ESTATE_SECRET_MASTER` are all set. |
| `FLY_ORG_SLUG` | For provisioning | The Fly organization that owns customer estates. |
| `FLY_ESTATE_IMAGE` | For provisioning | The estate image to launch, e.g. `registry.fly.io/force-field-sandbox:<label>` — a label that was smoked and deployed on the sandbox first. Changing it (and redeploying) starts the rollout to existing estates, one per tick. |
| `ESTATE_SECRET_MASTER` | For provisioning | HMAC master; each estate's `FIELD_SHARED_SECRET` is derived from it and the app name, so no per-estate secret is stored. Changing it orphans existing estates. |
| `FLY_REGION` | No | Region for new estates (default `yyz`). |
| `FLY_ESTATE_MEMORY_MB` | No | Machine memory (default 2048; the thirteen services need it). |
| `URL` | Set by Netlify | Used for the Stripe success/cancel/return URLs; falls back to the request origin. |

## Sign-in and claim (C-W2-21a; ADR-0159 I3, I8, I9, I10)

- The Console is an OIDC client of `https://login.force-field.ai/` (authorization code, PKCE S256, state in a
  `__Host-ff_prelogin` cookie, nonce, exact issuer, audience = our client id, RS256 only; `src/lib/oidc.ts`).
  Behind `CONSOLE_OIDC`, default off. Only `(issuer, subject)` is taken; the subject must be one of the three frozen
  shapes (`infra/auth0/ISSUER.md`). Organisation and seat from the account plane are not read yet (owed, below).
- **Claim** of a legacy account (`POST /api/auth/claim`, then the callback): needs a live legacy password session AND
  a live `ff_live_` key of the SAME account in one flow. Under the account's lock it writes the claim marker
  (`pending`), binds the account to the subject, ends EVERY session of the account (a session floor plus the records),
  revokes EVERY key record owned by the account (by the owner field of each `keys/*` record, from a fresh read, not
  only the list on the user record) except the proving key, writes a revocation event to a local outbox, and only then
  marks the claim `done`. From the moment the marker exists (pending or done) the account has no password sign-in
  (login answers 401, the same as a wrong password) and no legacy session is honoured. Key issue and revoke take the
  same lock.
- A claim cut short (for example the feed cannot be written) stays `pending`; the SAME subject finishes it by signing in
  again (`/auth/start`). It lapses after `CLAIM_PENDING_TTL_S` with a `claim_expired` audit event, frees the subject's
  seat row, and the account can then be claimed again with the same proof as a first claim. The value is required: unset
  or invalid refuses every claim step: the claim start (`POST /api/auth/claim`) with the generic `sign_in_unavailable`,
  the later steps (callback, resume) with `open_value_unset`. The value is canonical ASCII digits within 3600 to 7776000
  (1 hour to 90 days; coordinator ruling 2026-12-20, same bounds as the cost-optimizer claim TTL); the value to set is
  `[placeholder]` for Don. A lapsed claim keeps the account closed until it is processed (login does it, audit first).
  The FIRST subject to open a claim on an account keeps priority for good: after a lapse only that subject may claim
  it; any other gets the neutral `key_unknown`, with `claim_subject_locked` in the audit and log. An audited operator reset of
  that priority exists (C-W2-40; "Operator reset", below).
  The first-claimant record is written only once the claim stays (after the estate and seat checks), so a refused first
  claim locks nothing. A resume refused for estate secrets ENDS the claim at once (a `claim_ended` audit event first; if
  it cannot be written the claim stays pending): the marker and seat row go, the password login reopens, and the
  first-claimant record stays. Markers and outbox events carry `subject_hash` (sha256 of issuer, newline, subject), never
  the raw subject; outbox keys are unique and create-only. A lock timeout in the callback redirects with
  `claim_error=busy` (the pre-login record is spent), not a retryable 503; login still answers 503 and checks the password first.
  The pending marker itself also binds the first claimant (a store error can cut a claim before the record is written): a
  different subject is refused with the neutral answer and the audit, and every path that keeps or ends a claim that STAYED (resume,
  the first path once its checks pass, the end on estate secrets at resume) writes the record first, after a
  `claim_subject_recorded` outbox event; if either write fails nothing proceeds and the marker stays. A first-path refusal
  before its checks pass (estate secrets, a seat held elsewhere) drops its marker and writes no record. A lapse writes the record only under the round-8 rule below. A lapse or an end on estate secrets also raises the session
  floor before the marker goes, so a session minted before a cut claim does not return. OIDC session records store
  `subject_hash`, never the raw subject. The marker format before round 4 (raw `subject`) never shipped (C-W2-21a was never
  pushed or deployed, and `CONSOLE_OIDC` is off), so no migration is needed.
  A subject that already holds a seat in another account is refused in the callback BEFORE the marker is written (neutral
  `key_unknown` outside; a `claim_refused` event and log, hashed subject; no marker, no record). A lapse writes no
  first-claimant record for a subject whose claim is DONE on another account (`claim_subject_not_recorded`, reason
  `subject_done_elsewhere`); a subject only PENDING elsewhere is recorded. A lost record race writes a compensating
  `claim_subject_record_lost` event. `claim_subject_locked` and `claim_refused` events are capped per subject hash AND account
  (the login per-account numbers, reused); over the cap the refusal and the log line stand and no event is written.
  A lapse is NEVER blocked by the first-claimant record (round 8): audit event, floor, seat freed, marker deleted, whatever the
  record says. The record decides only whether the lapse WRITES one for the marker's subject (none exists, the subject is not
  released and not DONE on another account; otherwise a `claim_subject_not_recorded` event says why); an existing record is left
  untouched. Only a store or feed FAULT stops a lapse (the marker stays, access stays closed, retry).
  RUNBOOK: the stuck state "record and marker name different subjects" is no longer reachable from ordinary operation plus
  faults (a stale record is voided or refused BEFORE a marker is written, and a lapse ignores it). The operator reset (C-W2-40, below) is for
  CORRUPTION only (a hand-edited or damaged `claim_subject/<uid>` or `claims/<uid>`); a release is never undone by it.
  READ-TIME N2 (coordinator, rounds 7 and 8): a first-claimant record, or a pending marker, whose subject is DONE on a DIFFERENT
  account does not bind. "Done" is read from the authoritative state: the seat row `identity/<hash>` names the other account and
  THAT account's marker `claims/<other>` is `done` for this subject (the seat row carries no status). A subject only PENDING
  elsewhere still binds (its seat can still be freed). The read is under the account lock, in the same critical section as the
  void. A stale record is evaluated BEFORE the marker is written (and in a resume before anything is written): if it binds the
  caller is refused (neutral, audited); if not, the void runs now: the `claim_subject_released` event (hashed subject), then the
  create-only tombstone `claim_subject_released/<uid>/<hash>`, then the delete. If the void cannot complete (event, tombstone
  or delete fails) the caller is refused and nothing is written for it (no marker, no seat); a tombstone failure also writes a
  compensating `claim_subject_release_failed` event and a log line. A crash after the tombstone leaves a record that the next
  claim voids; a subject with a tombstone never gains priority on that account again (refused neutrally and audited), even
  after it frees its other seat. If the seat lookup throws the record binds; if the lookup throws where a record would be written
  (the defence check) no record is written and the failure is retryable.
  Race between the two reads (residual accepted by coordinator ruling 2026-12-20; narrowed in round 9): the seat row and the other account's marker are read
  separately, outside that account's lock. A DONE marker is terminal (only `finalize` writes `done`; every delete of `claims/`
  is of a pending marker), so a done read cannot be undone afterwards; the operator reset refuses it too (a DONE marker is out of its scope). The
  remaining window is a pending claim that lapses, or is replaced, between the two reads: "done elsewhere" therefore requires the
  marker to be present, `done`, AND name this subject; otherwise the record binds (tests "S-1 guard"). A stale read can only
  err toward binding.
  Outbox consumers: a void retried after a tombstone failure emits `claim_subject_released` again (released, release_failed,
  released), so consumers de-duplicate on (account, subject_hash, type). Outbox keys embed the type name, so within one
  millisecond they do not sort in event order: order by the event's `at` and arrival, never by key (events from one request share `at`; arrival sequencing is owed by
  C-W2-16, the signed and sequenced feed).
  Every refusal logs its TRUE code (`claim_subject_locked`, `claim_refused`, ...); the person sees only `key_unknown`. A subject
  seated elsewhere that loses the race at the seat write gets the same neutral answer and `claim_refused` event as the pre-marker
  check. `claim_refused` and `claim_subject_locked` events share one cap, keyed by subject hash plus account.
- First claim path, order of writes (`finalize`, `first`): the marker (create-only), then the subject's seat row, then
  (after both first-path checks) the first-claimant record, then sessions and keys. A claim that LOSES the record race
  (`claim_subject_locked` at the record write) drops the seat row it created in that call and its marker, and writes
  nothing else, except the audit of the refusal itself: the `claim_subject_locked` event (through `refuseLocked`, capped by
  the `locked_event` counter) and its log line. The seat row is written BEFORE the record, so a cut between them leaves a marker and a seat row without a
  record (the pending claim, which resume finishes or a lapse clears).
- Indexes (follow-ups to C-W2-21a). Keys: `keys-by-user/<user_id>/<key hash>` rows, written by `issueKey` before the key
  record, so a claim lists ONE account's keys, not every `keys/` record. Revoking a key keeps its row. No code path deletes
  a key record; a row whose record is gone or is another account's is pruned when the claim reads it. LEGACY: an account
  without `keys-by-user-complete/<user_id>` is read by the full `keys/` scan once (under the account lock), which writes the
  missing rows and then the marker (lazy backfill). Once the marker exists the index is trusted, so the claim also revokes
  every hash in the account's `user.keys` whose `keys/<hash>` record names the account (and repairs its row): a key from the
  pre-index `issueKey`, a rollback or an old deploy is still revoked. Residual: a writer that updates neither the index nor `user.keys`. Claims:
  `claims-by-subject/<subject hash>` -> `{ user_id }`, written after the marker, removed with it (lapse, end, first-path
  drop, operator reset); `pendingClaimOf` reads it, checks it against the marker, and on a missing, stale or mismatched
  row falls back to the scan of `claims/` and rewrites the row. The session floor is `max(stored floor, now)`: a revoke
  with an earlier `now` never lowers it.
- Unreadable claim state (`claim_subject/<uid>` or `claims/<uid>` that is not JSON, not an object, or has a `subject_hash`
  that is not 64 hex) fails closed: the record binds every claim (a lapse still goes ahead and leaves it); an unreadable
  marker is an active claim (no password login, no legacy session, no claim, no lapse, no seat). Each read logs
  `ALERT claim_state_unreadable` and writes a `claim_state_unreadable` outbox event, capped per key, blob bytes and account
  (the `locked_event` limit; the log line is not capped). The person sees at most `key_unknown`. Nothing is deleted; repair
  is the operator reset below (`--expect-subject-hash unreadable`). `scripts/legacy-counts.ts` counts unreadable markers in
  `unreadable_claims`.
- Refusal reason codes: `no_password_session`, `key_unknown`, `key_revoked`, `key_other_account`, `already_claimed`,
  `subject_shape_invalid`, `estate_secrets`, `too_many_attempts`, `revocation_feed_failed`,
  `open_value_unset`; each is logged by code, nothing else. An account with per-estate secrets derived for it (any
  estate record, or a released-estate copy) is refused and stays on the legacy login until C-W2-21b.
- The password login stays, as claim proof only; it is not closed here (C-W6-37..39). Only `auth.mts` reads a
  password (`tests/password-route-guard.test.ts`).
- Counts before the change: `npx vite-node scripts/legacy-counts.ts` (read-only, counts only, no personal data); the
  deployer runs it against the live store.
- Operator reset of the first-claimant priority (C-W2-40; CLI only, no route, no UI; run by the deployer). Use it for
  corruption of `claim_subject/<uid>` or of a pending `claims/<uid>`. A RELEASE CANNOT BE UNDONE, not even by this reset: the
  release tombstones `claim_subject_released/<uid>/*` are never read, deleted or touched (accepted ADR-0159 I3.P1: "A released
  subject never regains priority on that account"). A real case for undoing a release goes to Don as an ADR-0159 Delta.
  ALWAYS dry run first (no `--confirm`: reads, prints hashes and the plan, writes nothing; it needs no git commit):
  `CONTEXT=production npx vite-node scripts/claim-reset.ts --account-id ID --operator-name NAME --reason TEXT --expect-subject-hash HASH|none|unreadable`
  then repeat the same line with `--confirm`. STORE: set `CONTEXT=production` to reach the production store. `storeScope()` (`src/lib/store.ts`)
  reads `Netlify.context.deploy.context` inside Netlify and otherwise the `CONTEXT` environment variable; only the exact value `production`
  selects the site-wide store, anything else (including unset) selects a deploy-scoped store, which is not the production data. The JSON
  output carries `store_scope` (`site` or `deploy`): check it before `--confirm`. The commit (needed only with `--confirm`) is `git rev-parse HEAD`
  of the current directory, so run from the clean checkout of the deployed code; if it cannot be read, `--confirm` is refused.
  Under the account lock, in order: the `claim_priority_reset` event (operator, reason, before-state, git commit; an AUDIT line
  too), delete `claim_subject/<uid>`, then a pending marker is cleared with the steps of a lapse (session floor raised, this
  account's seat row freed, marker deleted; NO `claim_expired` event and NO priority record is written). A DONE marker is never
  reset (refused). With a record, `--expect-subject-hash` is the record's `subject_hash`; with no record but a marker (a pending
  marker binds priority before the record exists), it is the marker's; when there is neither a record nor a marker there
  is nothing to reset and the run is a NO-OP whatever the hash (exit 0, no event, nothing written; chosen over a refusal so that
  a re-run after success is safe); `none` is accepted as a placeholder for "no record" and never matches an existing record. A record AND a pending marker naming
  different subjects are refused (`record_marker_differ`, exit 1, fail closed; repair by hand).
  UNREADABLE state: a record or marker whose `subject_hash` is not 64 lowercase hex (missing, null, wrong type, malformed), or whose
  blob is not valid JSON, is read as unreadable and never faults the run. `--expect-subject-hash unreadable` matches ONLY such a
  record (or, with no record, such a marker); a 64-hex value or `none` never matches it, and `unreadable` against a readable one is
  `subject_mismatch`. Both blobs unreadable: `unreadable` covers both. One readable and one not: a readable record plus an unreadable marker gives `subject_mismatch` with expect `unreadable` and
  `record_marker_differ` with expect equal to the record's hash; an unreadable record plus a readable marker gives `record_marker_differ`.
  With neither record nor marker, `unreadable` is a no-op (exit 0, nothing written), like every other expect value. The
  audit event records `subject_hash` `unreadable` and `unreadable_sha256` (sha256 of the raw stored BYTES of each unreadable blob, before any decoding), so
  what was deleted stays identifiable. An unreadable marker is cleared by raising the floor and deleting it; its seat row is skipped
  (it is keyed by the marker's hash, which is unreadable; a lapse cannot reach it either). Consistent with ADR-0159 I3.P1: the deleted
  state names no subject, so nothing is released and nothing is regained (coordinator ruling 2026-12-20). Tombstones stay untouched.
  `--operator-name` and `--reason` are refused (`bad_text`, exit 1, with a message naming the field) when empty after trimming, when they
  contain a Unicode control, format or line/paragraph-separator character (Cc, Cf, Zl, Zp: line breaks, U+2028, bidi overrides, zero-width), or when they are longer than
  100 code points (operator) or 500 (reason); the caps bound the audit line, they are not policy. An absent flag is `missing_argument`.
  Exit codes: 0 done, no-op or dry run; 1 refused, nothing written (missing argument, bad text, expect-hash mismatch, record and marker naming
  different subjects, DONE marker, lock busy: retry); 2 store or feed fault: the audit event may exist without the
  change; re-run with the same arguments (the output lists `completed`). Two exceptions to "the same arguments continue it": if the subject
  finishes its claim before the re-run, the marker is DONE and the re-run is refused (`marker_done`); if a pending marker lapses in between,
  the lapse writes the priority record back for the marker's subject, so a re-run with the same arguments is needed to reset it. A second
  identical run after success finds neither record nor marker and is a no-op (exit 0, no event). The next sign-in of a different subject can
  then claim the account. Do not put a raw subject in `--reason`.
  By design (F7): the confirm re-reads the state under the lock and may clear a pending marker of the SAME subject that appeared after the
  dry run, so its plan can exceed the dry run's; the subject is unchanged, so nothing is stolen.
  After resetting a damaged marker, check for other accounts whose record names the subject of the seat row(s) naming the reset
  account (`identity/<hash>` -> `{ user_id }`); reset each one that should be released. Nothing does this by itself: while the
  marker was unreadable such a record was written or kept binding, and the reset writes no `done` marker that would void it.
- Owed (not built): the account plane's signed revocation feed (the outbox is a local stub); organisation and seat from the
  account plane.

## Organisation-keyed estate records (C-W4-18)

`src/lib/org-estate.ts` is the estate record keyed by organisation id (`org_estates/<organisation id>`), with the fields
of the C4 contract. A record that does not validate, a missing or unknown `profile` included, is refused. The running
app does not use it yet: legacy `estates/<user id>` records stay the ones in force, and where an organisation id comes
from is not built (C-W2-11).

- Count: `CONTEXT=production npx vite-node scripts/estate-records.ts count` (read-only, counts only). `gate_met` is
  false while a migrated record's legacy record is gone or no longer matches it (`drift`), or while two organisation
  records share an estate id, while two audit rows name the same legacy record, or while any organisation record or
  audit row cannot be read. It is also false while two organisation records share a host, or a record and its audit row
  do not pair.
- Run one `--apply` at a time. Two concurrent runs can write records that conflict; `count` reports them, but recovery
  is manual, because no tool here removes records.
- Migrate: `... estate-records.ts migrate --mapping <file.json>` is a dry run; `--apply` writes each organisation record
  and one audit row, and leaves the legacy record as it is. The mapping gives, per user id, `organisation_id`,
  `estate_id`, `profile` and `display_name`. A record with no mapping, or one that is not a settled `ready` estate, is
  refused. A migrated record is a copy taken at that moment: run `migrate` again to see whether the legacy one moved on.
- The migrated `export.state`, `purchase_key` and `host` values are provisional: they follow the provisioning work that
  is not merged yet, and the contract leaves `export.state` open.

## Deploy (Netlify)

- Static frontend publishes from `public/`; functions live in `netlify/functions/`
  (Functions v2, `.mts`), per `netlify.toml`. `estate-tick.mts` is a scheduled function
  (`*/2 * * * *`) that advances any provisioning estate; scheduled functions run only on the
  published production deploy.
- Persistence is Netlify Blobs: the site-wide `portal` store in the production deploy
  context, a deploy-scoped store on previews/branch deploys (preview data never touches
  production data). The context is read per invocation from `Netlify.context.deploy.context`
  (`CONTEXT` is a build-time variable and is not set for functions at runtime);
  `/api/health` reports `store_scope`, which must read `site` on the production URL.
- Set `SESSION_SECRET` in the Netlify environment before the first deploy. Add
  the `STRIPE_*` variables to sell the paid tiers, and the `FLY_*` + `ESTATE_SECRET_MASTER`
  variables to provision estates automatically. Each group lights up on its own.

## Architecture

```
Browser ── static pages (public/, Netlify CDN)
   │
   ├─ cookie session ──> Netlify Functions: /api/auth/*  /api/me  /api/keys  /api/health
   │                      /api/billing/{checkout,portal}   /api/estate/{advance,retry,anthropic-key,roster,release}
   │                                        │
   │                                        └── Netlify Blobs "portal" store
   │                                            (users/, uid/, keys/, rate/, estates/, released_estates/, stripe_events/, stripe_customers/)
   │
   ├─ Stripe ── signed webhook ──> /api/billing/webhook  (the only writer of paid tiers)
   │
   ├─ schedule */2 ──> estate-tick ──kick──> estate-worker (BACKGROUND fn, ≤15 min: drives one
   │                    │                     estate's steps, renews self-agent tokens, or moves
   │                    │                     an estate to a new engine image; Fly APIs)
   │                    └── health look at every ready estate (app present? ledger appendable?)
   │                        → a flag on the record and the dashboard; never a stop or a destroy
   │
   └─ x-api-key ───────> Netlify Function: /api/v1/*  (gateway)
                                            │  auth + rate limit, then route:
                                            ├─ ready dedicated estate ─> https://ff-est-<hex>.fly.dev (derived secret)
                                            └─ anything else ──────────> refused (no shared route; 403 / 503)
                          Engine estate: single origin, path-prefixed services, guarded by x-field-auth
```

The gateway forwards only the routes the customer docs promise (`ALLOWED_ROUTES` in
`src/lib/upstream.ts`; the table is in `docs/estate-quickstart.md`, "Which calls the console forwards"), and only
to the caller's own ready dedicated estate. A malformed path answers `400 bad_path` first; after that, any other path
answers `404` and a documented path with another method `405`. A ready estate whose recorded address cannot be verified
answers `502 estate_misconfigured`, and nothing is sent.
It forwards method, query string, body, `content-type`, `accept` and four caller headers (`x-field-agent-id`, `x-field-token`,
`x-field-action`, `x-force-preset`); it sets `x-field-auth` (the estate's secret) and `x-ff-tenant` (the caller's user
id) itself, overriding any caller value, and never forwards client cookies, `Authorization`, `x-api-key` or any other
`x-field-*` / `x-force-*` header. It never follows a redirect from the estate (a 3xx becomes `502`). A provisioning
estate answers `503 estate_provisioning`, a suspended one `403 estate_suspended`, a failed one `503 estate_error`, a
queued one (`pending_manual`) `503 estate_pending`, an account with no estate record (or a record naming an internal
`ff-int-*` estate) `403 no_estate_record` — there is no shared route and no fall back to one: a request is
routed to the caller's own ready estate or refused. The owner can release a suspended estate
(`POST /api/estate/release`, see "Dedicated estates" below); the account's keys are then refused.
A paying customer's provisioning that fails `MAX_ATTEMPTS` (6) times logs one `ALERT provision_failed`
line, `/api/health` shows `provision_failed: true` (counted by the tick for paying users only), and the
tick retries it automatically up to 3 times, 1 h / 2 h / 4 h after each failure (audit H2). After that only
the dashboard retry or an operator moves it; a missing app or machine is flagged but never auto-retried.

## Billing (Stripe)

- `POST /api/billing/checkout {tier}` creates a Stripe Checkout Session (subscription mode,
  the tier's Price, `client_reference_id` = user id, metadata on the session and the
  subscription) and returns its URL. An account with a granting subscription gets
  `409 already_subscribed` (plan changes go through the portal).
- `POST /api/billing/portal` returns a Customer Portal session URL (plan switch, payment
  method, cancel).
- `POST /api/billing/webhook` verifies `Stripe-Signature` by hand (HMAC-SHA256 of
  `<t>.<raw body>`, `v1` schemes only, 300 s tolerance, constant-time compare) BEFORE reading
  the event; rejects with `400 bad_signature`. Handles `checkout.session.completed` (fetches
  the subscription) and `customer.subscription.{created,updated,deleted}`; every other type is
  acknowledged and ignored. Event ids are recorded after successful handling so redeliveries
  are no-ops; a handling failure answers `500` so Stripe retries.
- Stored per user: Stripe customer id, subscription id, status, price id, period end. Never
  card data.
- Unconfigured: every billing endpoint answers `501 billing_not_configured`.
- Unknown price (audit H1): an `active`/`trialing` subscription whose Price maps to no tier keeps
  the tier the user already has from that subscription (the estate is not suspended), the mirror
  records `price_unmatched`, one `ALERT unmatched_price` log line is written and `/api/health`
  shows `unmatched_price: true` until a later event puts it on a configured Price. An unknown
  Price never grants a tier; `past_due` or ended subscriptions on it drop to sandbox. Owner action:
  restrict the Customer Portal's product catalogue to the configured Prices.
- Unmatched user (audit H3): a `checkout.session.completed` or `customer.subscription.*` event
  that matches no portal user is still acknowledged `200`, but logs `ALERT unmatched_payment`
  (event id, type, subscription id; no email or customer id), is recorded under
  `ops/unmatched_events/<event id>` and listed in `ops/billing_flags`; `/api/health` shows
  `unmatched_events: true` until an operator, after resolving it, removes the id from
  `ops/billing_flags`. Health reads that one record only (no listing). The id list keeps the
  newest 200 ids; older ids are counted in `unmatched_events_dropped` in the same record (their
  `ops/unmatched_events/<event id>` records stay and are found by listing that prefix). Nothing
  clears that counter automatically: `unmatched_events` stays `true` until the operator also
  removes `unmatched_events_dropped` (or sets it to 0) after resolving the dropped events.

## Dedicated estates (Fly.io)

One Fly app per paying account, `ff-est-<8 hex>` (a hash of the user id), built by a
resumable state machine (`src/lib/estates.ts`) whose steps are idempotent and short. The slow
work runs in a **background function** (`/.netlify/functions/estate-worker-background`, up to
15 minutes; synchronous functions are limited to seconds, and only the `-background` filename
suffix makes Netlify run a function in the background): the dashboard kicks it and polls the record, the scheduled
tick re-kicks any estate whose worker died, and a retry kicks it again:

1. `create_app` → 2. `allocate_ips` (shared v4 + v6) → 3. `create_volume` (`ff_data`, 1 GB)
→ 4. `set_base_secrets` (`FIELD_SHARED_SECRET`, derived) → 5. `create_machine` (the estate
image, observer posture) → 6. `wait_boot` (public `/registry|/ledger|/delegation` health)
→ 7. `bootstrap` (in-machine: Ed25519 `ledger-anchor`, `ledger-sign`, `attest-sign` keys;
the three platform self-manifests into `/data/manifests`; the DOA roster with the platform
row and the customer's grantor row) → 8–10. `provision_{sentinel,gateway,crosswalk}`
(`lifecycle provision` in-machine; the token id goes straight into a Fly secret) → 11. `arm`
(machine update to the armed posture: `FIELD_LEDGER_SIGN_KEY` + `FIELD_LEDGER_REQUIRE_SIGNING=1`,
`FIELD_ATTEST_SIGNER` + `FIELD_ATTEST_SIGN_KEY`, `FORCE_GATEWAY_ENFORCE=1`,
`FORCE_GATEWAY_TOOL_CHECK=1`) → 12. `wait_armed` (ledger `signing: on`, `require_signing`,
`appendable`; gateway `enforce` + `tool_check`; attest `signing: on`; the ledger's key
fingerprint must equal the one generated at bootstrap) → `ready`.

- The customer brings their own Anthropic key (`POST /api/estate/anthropic-key`): it is set as
  a Fly secret on their estate and the machine restarts; the console stores only the time.
- The customer's DOA roster row (`PUT /api/estate/roster`): allowed scopes, longest token,
  optional spend ceiling; grantor = the account email; rewritten in-machine, read per mint.
  The estate's roster is fail-closed (an invalid file refuses every mint, the platform's own
  included), so the row is written only once it has at least one scope, and every rewrite is
  validated with the estate's own roster loader before it replaces the live file.
- Public keys and fingerprints are kept on the estate record and shown on the dashboard, so
  the customer can verify their ledger and attestation packs off-box.
- Bootstrap also writes the lifecycle owner roster (`/data/owners.csv`: the platform self-agent
  owner and the account email) and the machine env names it (`FIELD_LIFECYCLE_ROSTER`), so the
  estate's daily lifecycle sweep runs (orphan findings escalate only; the scheduler never
  auto-kills).
- **Health.** Every two minutes the tick looks at each ready estate: the Fly app must still exist
  and `/ledger/health` must answer healthy and appendable. The result is a flag on the record and
  the dashboard (`health`), with a log line on every transition. Nothing is stopped, restarted or
  destroyed by the tick. A transient Fly error is counted as `threw`, never as a missing app. The
  look runs in parallel with short timeouts and only while the tick has budget left (a skipped
  look is counted as `health_skipped_budget`), so a slow estate cannot push the scheduled function
  past its 30 s limit. An app that was destroyed outside the console turns the record into an
  honest `error` at step `create_app` with every machine-bound fact cleared (the gateway answers
  `503 estate_error`, not a dead origin); a retry provisions a fresh estate — new keys, empty ledger.
- **Engine image rollout.** The image an estate runs is recorded at launch. When `FLY_ESTATE_IMAGE`
  moves to a new label (one smoked and deployed on the public sandbox first), the tick kicks ONE
  estate per run through the worker's `upgrade` action: a machine update to the new image in the
  armed posture, then the posture and the ledger's signing-key fingerprint are re-verified through
  the public origin. Success records the new image; failure flags the estate (`health`,
  `upgrade_failed_image`) and halts the rollout for every estate while any estate has failed on
  that image. Nothing is destroyed, and the halt is lifted only by a new label.
- A subscription that stops granting suspends the estate: the machine is stopped, the volume
  is kept. Reactivation starts it again. Destroying an estate (its Fly app, machine and volume) is
  a manual operator action; the console never deletes anything on Fly.
- **Release a suspended estate.** A suspended estate keeps its account refused (`403
  estate_suspended`) for as long as its record exists. The signed-in owner can release their own
  suspended estate from the dashboard (`POST /api/estate/release` with `{"confirm":"release"}`; the
  target is always the session's account). It is refused, and nothing changes, unless all of these
  hold under the per-user lock: the record is `suspended` with no suspension and no resume pending,
  no background worker's lease still running and no write in the last 2 minutes (a provisioning
  call that was in flight when the suspension landed may still create something on Fly);
  billing does not grant (sandbox tier, no subscription in a granting status, no other granting
  subscription remembered); and Fly, asked at that moment, has no app for the estate (Fly not
  configured or not answering is a refusal: `501` / `502`). A release writes an audit copy of the
  record to `released_estates/<user id>/<created_at>` (no secrets are on the record), deletes
  `estates/<user id>`, drops the account's config-write mark and logs `estate released`. The
  account's keys are then refused (`403 no_estate_record`): there is no shared route. The dedicated estate's data is not carried
  over. The audit copy is also a tombstone: a stale copy of the released record can never re-create
  it (`409 estate_released`) nor overwrite a record queued after it (`409 estate_replaced`); a
  later granting subscription queues a new record and provisions a fresh estate. Suspension keeps
  the Fly app, so in practice a release succeeds only after an operator has removed the app (or
  when none was ever created); until then the control answers `409 fly_app_exists`.
- Customer-facing usage (register an agent, mint a token, a governed LLM call, an attestation
  pack, off-box verification): [docs/estate-quickstart.md](docs/estate-quickstart.md).
- Unconfigured: estate mutations answer `501 provisioning_not_configured`; a paid account is
  recorded as `pending_manual` (provisioned by hand) and its keys are refused (`503 estate_pending`) until it is provisioned.

### Runbook: a paying customer's provisioning failed (audit H2)

- **The alert.** When a provisioning step has failed `MAX_ATTEMPTS` (6) times the estate goes to
  `status: "error"` and the function logs one line per transition:
  `ALERT provision_failed {"key":"provision_failed","user_id","app","step","attempts","auto_retries_done","next_auto_retry_at"}`
  (no email, no secrets). Watch the function log for `ALERT provision_failed`; the same state
  shows as `provision_failed: true` on `/api/health`, which the scheduled tick recomputes every 2
  minutes from the estates of users whose subscription grants a tier (`null` until a tick has run).
  The customer's gateway answers `503 estate_error` meanwhile.
- **See the state.** The owner's `GET /api/estate` (and the dashboard) shows `status`, `step`,
  `attempts`, `error` (short redacted text; the detail is in the server log under
  `estate provision: step <step> failed`) and the last 20 `log` entries, which say whether an
  automatic retry is scheduled. The retry bookkeeping itself, `provision_retry` (`count` of
  automatic retries done, `next_retry_at` or null), is on the stored record `estates/<user id>`
  and is not in the API output.
- **Automatic retry.** The tick puts an estate whose provisioning exhausted its attempts back to
  `provisioning` (attempts reset, same step) when `next_retry_at` is due: 1 h after the first
  failure, 2 h after the second, 4 h after the third. It does so only for a user whose
  subscription still grants a tier, only while no suspension is pending, and at most once per
  failure. A missing app or machine (`estate_app_missing`, `machine_missing`) is counted but never
  retried automatically.
- **Retry by hand.** Fix the cause (see the server log), then use the dashboard's "Retry
  provisioning" button, shown while the status is `error` (`POST /api/estate/retry`, owner
  session). It resets the attempt counter, keeps the failed step, clears any pending automatic
  retry, and starts the background worker. `409 not_failed` means the stored estate is no longer in
  `error` (already retried); `501` means provisioning is not configured.
- **When automatic retry stops.** After 3 automatic retries (`next_retry_at` becomes null and the
  log says "automatic retries exhausted") or when the user stops paying. From then on only a
  manual retry or an operator moves the estate. A manual retry clears the pending automatic retry
  but keeps the count: if that retry fails too, a new automatic retry is scheduled while fewer
  than 3 have been done. A successful provisioning (`ready`) resets the count, so a later failure
  gets the full three again.

## Honest state of this deployment

Enforced-vs-Declared: this section states what the code actually does and what has been
verified, not what a mature SaaS would do.

- **Billing and provisioning are configuration-gated.** With no `STRIPE_*` / `FLY_*` variables
  the console sells nothing and provisions nothing, and says so (`501` codes, `/api/health`
  flags, the landing note).
- **Verification status (2026-09-14).** Stripe and Fly paths are covered by 102 unit tests with
  the HTTP layer mocked (request shapes, signature scheme, state transitions, idempotency,
  routing), plus the in-machine roster script executed for real under a local Python against a
  stub of the estate's roster validator.
  - **Provisioning: verified live on 2026-09-14 (22:05–22:06Z).** The live rehearsal
    (`tests/live/provision.live.test.ts`) created `ff-est-17bb5104` in the `personal` org from
    `registry.fly.io/force-field-sandbox:v1-2-f-pricing-ec47f2a`, drove all thirteen steps to
    `ready` in 80 s (boot 29 s, bootstrap 3 s, three self-agents 7 s, arm-to-armed 30 s), and
    verified off-box: ledger `signing: on` + `require_signing` with the bootstrap fingerprint,
    gateway `enforce` + `tool_check`, attest `signing: on` with its fingerprint, all four staged
    secrets present in the armed machine, sentinel check 200 with the derived secret and 401
    with a wrong one, gateway 401 without an agent identity, and a roster rewrite; the app was
    destroyed at the end (`fly apps list` shows no `ff-est-*`). Two defects found by the run were
    fixed in the library (shared-IPv4 payload shape; an empty customer roster row invalidating
    the fail-closed roster), never in the assertions. A fourth run the same evening
    (`ff-est-f2e76e3f`, ready in 58 s, 87 s end to end) verified the additions: the lifecycle owner
    roster armed on a customer estate (`/lifecycle/health` `roster_configured: true`), the tick's
    health look answering `ok`, and a forced image re-apply (a real machine update, 27 s to the
    armed posture with the same ledger signing key). **Caveat:** every rehearsal ran with an
    operator's own Fly token, so the org-scoped token placed in Netlify is verified only when the
    first real estate provisions through the site.
  - **Billing: no live Stripe checkout has been performed** (test mode or live). Until an
    operator runs one, treat "sells the paid tiers" as Declared, not Enforced.
- **Suspension re-verify window is inferred.** After a suspension the tick re-reads an estate
  that had a recent machine-config write until `CONFIG_WRITE_SETTLE_MS` (30 min) has passed and
  the machine was found quiet; that window is INFERRED (a ~20 s update was seen live), so an
  abandoned Fly update applied later than that, after a quiet look, escapes until a later Stripe
  event or an operator acts. If the look itself fails (a Fly error other than 404), the tick backs
  off on the same mark: 2, 4, 8, 16, 32, then 60 minutes between reads, instead of every 2 minutes.
- **A terminal `suspend_pending` does not auto-recover.** When a cancelled estate's machine cannot
  be stopped (or, behind a record that already says suspended, cannot be read, or reads as stopped
  with an unreadable config), the estate keeps `suspend_pending`: the gateway refuses it and the
  tick retries with backoff (2, 4, 8, 16, 32, then 60 min). The 10th failed attempt marks it
  `failed` (health note "suspend failed ... operator action needed", one `ALERT suspend_failed`
  log line, `suspend_failed: true` on `/api/health`), then 8 slow retries follow, 6 h apart. After
  the 18th attempt (about 53 h) `next_retry_at` is null and the tick makes no further call, even
  if Fly could answer again: the record stays `suspended` + `suspend_pending`, visible and
  refused, until an operator acts. (A later subscription event for that user also acts on it: a
  cancel event retries the stop once, and a customer who pays again takes the resume path.)
- **One address, one account at registration.** The user record is written create-only
  (`onlyIfNew`): of two concurrent registrations of one address, one gets `201` and the other
  `409 email_taken`, with no session. A `uid/<id>` pointer whose record carries another id resolves to no
  account. If the pointer write fails after the record was created, the address answers `409` and its
  password login reaches no account; an operator repairs it by writing `uid/<id>` =
  `{ "email_key": "users/<hash>" }` for the record's own `id`.
- **Reads are strongly consistent** (`consistency: "strong"` on the store: every read goes to
  the origin). With the client's default eventual reads, a registration's own follow-up read
  missed the new user for about 13 s in production (measured 2026-09-14 after the blobs upgrade;
  the default was the same before it), which would bounce a new user to login, make a fresh API
  key answer 401 for a while, and let the estate worker read a record older than the one it just
  saved. Strong reads cost latency on every request.
- **Store scope: fixed in 0.2.2 (2026-10-04).** Up to 0.2.1 the code chose the site-wide store
  from `CONTEXT`, which Netlify does not set for functions at runtime, so production silently
  used a deploy-scoped store and every deploy started with an empty one (found 2026-10-04: site
  store 0 keys, the live deploy's store 3). 0.2.2 reads the deploy context from the invocation;
  the existing records were copied to the site-wide store before the 0.2.2 deploy. Verified
  through `/api/health` (`store_scope`) for HTTP functions only; the scheduled tick and the
  background worker use the same signal and are not separately verified (Declared).
- **Rate limiting is approximate.** Counters use read-increment-write blob storage with
  last-write-wins semantics, so concurrent requests can under-count. Limits are Declared,
  not Enforced hard caps.
- **Provisioning concurrency is best-effort**: the estate record is CREATED with a create-only
  write (`@netlify/blobs` `onlyIfNew`: two racing creators end up with one record), the Stripe
  webhook CLAIMS each event id the same way before handling it (a concurrent delivery is a no-op;
  a failed handling releases the claim so the retry applies; a claim still "processing" after
  10 minutes — the function died, or the release itself failed — is taken over by the retry and
  logged, so no event is stranded), the worker lease is held by every worker action (advance,
  renew, upgrade never interleave on one estate), a deterministic app name per user,
  and every step checks Fly for what already exists before creating anything. The per-step lease
  and the worker lease are still plain read-then-write on the record (no compare-and-swap on
  UPDATES), so two drivers can, rarely, run the same idempotent step twice.
- **Self-agent tokens expire after 30 days.** The three platform identities minted in each
  estate are renewed automatically by the scheduled tick after 25 days (one machine restart);
  if the tick is not running (previews, a paused site) they lapse and the gateway's own calls
  are refused until the next tick.
- **No email verification.** Any address matching a basic format check can register.
- **Sessions are server-side and revocable** (C-W2-21a). The `__Host-ff_session` cookie holds an opaque id; the
  store holds its hash, a CSRF token and a 7-day expiry. Logout deletes the record; a claim ends every session of the
  account. Every write needs the CSRF token in `x-csrf-token` (returned by login, register and `/api/me`). The
  cookie is `__Host-` prefixed, `HttpOnly`, `Secure`, `Path=/`, no `Domain`, `SameSite=Lax` (Lax, not Strict: the
  claim callback must see the legacy session on the redirect back from the identity provider; CSRF is the token's
  job, not SameSite's). Releasing this signs everyone out once (docs/release.md section 6). The old `ff_session` JWT
  cookie is no longer read.
- **There is no shared estate.** The Sandbox tier has no engine behind it: the gateway refuses its
  keys until the account has a ready dedicated estate of its own.
- **No streaming through the gateway.** Upstream responses are buffered; requests time
  out at 30 seconds.
- **One container per estate.** As on the public sandbox, every process in a customer estate
  can read every key on its volume; per-service caller signatures (F2b) are not deployed there.
