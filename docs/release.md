# Console release path and the conditions of its hold (Force-Field plan ref C-W7-20)

Status: written, not yet exercised. The proof at the end is to run after merge. Facts read at origin `main`
`9e61187` on 2026-12-17; publish facts from the Netlify record in section 1 (the plan read them at `6016cee9`).

## 1. What publishes

`netlify.toml` (read first): `[build] publish = "public"`, `[functions] directory = "netlify/functions"`,
`NODE_VERSION = "22"`. There is no build command and no deploy workflow in the repository: `test.yml` says
"no deploy step, nothing that calls Netlify" and `secret-scan.yml` is read-only.

Production is published by Netlify's Git-linked continuous deployment. Source: the Netlify API record of the
production deploy `6b20db59300760221bd7719a` of site force-field-console, read read-only by the coordinator on
2026-12-17: context "production", branch "main", commit_ref `9e6118777a0de4764685b7474fa7f23be0a09b14` (the
merge of PR #65), manual_deploy false, published 2026-12-15T06:17:08Z. Every push to `main` publishes to
production, so merging a pull request is the release. Netlify also ran its own secret scan on that deploy: the deploy record's
`deploy_validations_report.secret_scan_result` shows scannedFilesCount 132 and no matches
(`secretsScanMatches` and `enhancedSecretsScanMatches` both empty), read 2026-12-17 through the Netlify API
(get-deploy-for-site). Non-production deploys require Netlify team SSO login (requiresSSOTeamLogin:
non_production).

One check before each release: auto-publishing is not locked (see section 5). A locked site ignores merges (MEDIUM: Netlify behaviour as relayed; confirmed by the first proof rollback, section 8).

## 2. Merge proof

A change merges only when both workflows pass on its pull request: `test` (`npx tsc --noEmit -p .` and
`npx vitest run` on Node 22) and `secret-scan` (pinned gitleaks over the history that lands). Changes under
`.github/`, `.gitleaksignore` and `.gitleaks.toml` need the owner's review (`.github/CODEOWNERS`). Both
workflows hold no secret and never reach Netlify, Fly, Stripe or an estate.

Enforced, not only written: GitHub branch protection on `main` requires the status checks `test` and
`secret-scan`, applies to administrators (`enforce_admins` true), and disallows force-pushes and deletions.
Source: `gh api repos/SpinStateLabs/force-field-console/branches/main/protection`, read-only, 2026-12-17.
That response has no required-pull-request-review setting, so no approving review is required by protection
(0 required reviews); "up to date with main" (`strict`) is false. The owner's review of `.github/` changes
rests on `CODEOWNERS` alone, which protection does not enforce without a required code-owner review.

## 3. Publishing production

Merge the pull request after both workflows pass on it; Netlify then publishes the merge commit of `main`
(section 1). No one publishes from a local tree. After it is live, read `GET /api/health` on the production URL and check, in the release record:
`commit` equals the merge commit (see section 7 for its limit), `version`, `store_scope` is `site`, and
`checkout_open`, `signup_open` and `test_mode_provisioning` are as the flags below require.

## 4. No live secret on previews or old deploys

Until a live Stripe key or live Fly token exists, no deploy holds a live secret, so a preview or an old
deploy cannot leak one (Force-Field plan refs B10, C-W0-22). Isolation of secrets by deploy context is NOT yet
verified in this repository. The mechanism is Netlify's per-context environment-variable scoping. Before any
live secret is set, the release engineer lists, read-only, which environment variables exist today and the
contexts each applies to (names only, never values), and records the list in the release record; this
document does not claim what is set today. A live secret is then scoped to the Production context only, and
the check that previews and branch deploys do not receive it is recorded. Previews already use a
deploy-scoped blob store (`src/lib/store.ts`, `storeScope`), so they never touch production data.

## 5. Rollback

In Netlify, open the earlier production deploy and choose "Publish deploy". This republishes it without a
rebuild and LOCKS auto-publishing: while locked, a merge to `main` builds but does not go live, and the
earlier deploy stays live. To resume releases, choose "Unlock publishing" (the site's Deploys page) once the
fix has merged; Netlify then publishes the latest `main`. Record the lock and the unlock in the release
record. Check `/api/health`: `commit` is the earlier commit and the flags in section 6 are unchanged.
A rollback does not undo blob records written by the newer code; a release that changes a record format ships
its reader one release before its writer. Rolling back across the `__Host-` cookie rename (section 6) signs
users out once. The lock and unlock steps are from Netlify's documented behaviour as relayed by the
coordinator (MEDIUM); the first rollback in the proof confirms them.

## 6. Release state, recorded in each release record

Closed by their flags and left closed by any release that does not say otherwise:

- `checkout_open`: false in `/api/health`. It opens only with a live restricted key (`rk_live_`) or
  `TEST_CHECKOUT_VAR` set to `true` (`src/lib/stripe.ts`), so a release must not set either.
- `signup_open`: false. Opens only when the `SIGNUP` setting is `open` (`src/lib/signup.ts`).
- Provisioning: `test_mode_provisioning` false (`STRIPE_TEST_MODE_PROVISIONING` not exactly `true`).

Every release record states the value of each flag read from `/api/health` after the publish, and the site's
publish mechanism (section 1 answer).

The session cookie rename from `ff_session` to `__Host-ff_session` (Force-Field plan ref P69; `src/lib/cookies.ts`) with a server-side session
record (C-W2-21a) is a Console release. It is its own release, recorded in the order, because it signs out every current session once
(the old JWT cookie is no longer read). It changes no flag: `CONSOLE_OIDC` stays unset (off), checkout and sign-up stay closed.
Before it, the deployer runs `npx vite-node scripts/legacy-counts.ts` against the live store and records the counts.

## 7. The release hold (Force-Field plan ref B1)

The hold is owner-held. Ruled 2026-12-10 (Force-Field plan ref D-02): it is lifted for changes that do not open checkout or
sign-up; those two stay closed by their flags. Any change that would open either needs the owner's written
decision and is not covered here. This applies when execution starts; execution has not started.

Limit of the `commit` field: it reads Netlify's `COMMIT_REF` build variable. COMMIT_REF will likely read
"unknown" at function runtime: `src/lib/store.ts:93-104` quotes Netlify as exposing only URL, SITE_NAME and
SITE_ID to functions, and the repository already hit this for `CONTEXT`. The fallback stays. If production reports `"unknown"`, the field is not usable as proof; the follow-up is a build step that writes the
SHA into a file the function reads, which changes `netlify.toml` and is a separate release.

## 8. Proof: to run after merge (not run in this change)

1. Merge this change on green `test` and `secret-scan`; Netlify publishes it (section 3).
2. `GET /api/health`: record `commit`. Expect `unknown` (see the limit in section 7); if so, STOP and take the
   build-step follow-up there. Continue only if it shows the merge SHA.
3. Release one no-behaviour change (for example a comment-only edit) through sections 2 and 3; confirm health
   shows its commit and the flags are unchanged.
4. Roll it back per section 5 (then unlock publishing); confirm health shows the earlier commit and the flags are unchanged.
5. Write the results, with the three commits, in the release record.
