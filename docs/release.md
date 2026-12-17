# Console release path and the conditions of its hold (C-W7-20)

Status: written, not yet exercised. The proof at the end is to run after merge. Facts read at origin `main`
`9e61187` on 2026-12-17 (the plan read them at `6016cee9`).

## 1. What publishes, as the repository shows it

`netlify.toml` (read first): `[build] publish = "public"`, `[functions] directory = "netlify/functions"`,
`NODE_VERSION = "22"`. There is no build command and no deploy workflow: `.github/workflows/test.yml` says
"no deploy step, nothing that calls Netlify" and `secret-scan.yml` is read-only. So nothing in this repository
publishes production.

NOT IN THE REPOSITORY, and not verified here: whether the Netlify site is linked to this repo and publishes
`main` on push, or publishes only on a manual action, and whether auto-publishing is locked. The release
engineer reads this once in the Netlify site settings (read only) and writes the answer into section 6 before the first
release. Until then the rule is: treat a merge to `main` as possibly live.

## 2. Merge proof

A change merges only when both workflows pass on its pull request: `test` (`npx tsc --noEmit -p .` and
`npx vitest run` on Node 22) and `secret-scan` (pinned gitleaks over the history that lands). Changes under
`.github/`, `.gitleaksignore` and `.gitleaks.toml` need the owner's review (`.github/CODEOWNERS`). Both
workflows hold no secret and never reach Netlify, Fly, Stripe or an estate.

## 3. Publishing production

Publish the merge commit of `main` after both workflows pass on it. The deploy must come from that commit and
from no local tree. After it is live, read `GET /api/health` on the production URL and check, in the release record:
`commit` equals the merge commit (see section 7 for its limit), `version`, `store_scope` is `site`, and
`checkout_open`, `signup_open` and `test_mode_provisioning` are as the flags below require.

## 4. No live secret on previews or old deploys

Until a live Stripe key or live Fly token exists, no deploy holds a live secret, so a preview or an old
deploy cannot leak one (payment blocker B10, C-W0-22). Before any live secret is set: scope it to the
Production context only in Netlify, confirm that deploy previews and branch deploys do not receive it, and
record the check. Previews already use a deploy-scoped blob store (`src/lib/store.ts`, `storeScope`), so
they never touch production data.

## 5. Rollback

Republish the previous production deploy (Netlify "publish deploy" on the earlier deploy; no rebuild).
Check `/api/health`: `commit` is the earlier commit and the flags in section 6 are unchanged. A rollback does not undo
blob records written by the newer code; a release that changes a record format ships its reader one
release before its writer. Rolling back across the `__Host-` cookie rename (section 6) signs users out once.

## 6. Release state, recorded in each release record

Closed by their flags and left closed by any release that does not say otherwise:

- `checkout_open`: false in `/api/health`. It opens only with a live restricted key (`rk_live_`) or
  `TEST_CHECKOUT_VAR` set to `true` (`src/lib/stripe.ts`), so a release must not set either.
- `signup_open`: false. Opens only when the `SIGNUP` setting is `open` (`src/lib/signup.ts`).
- Provisioning: `test_mode_provisioning` false (`STRIPE_TEST_MODE_PROVISIONING` not exactly `true`).

Every release record states the value of each flag read from `/api/health` after the publish, and the site's
publish mechanism (section 1 answer).

The session cookie rename from `ff_session` to a `__Host-` name (P69; `src/lib/session.ts:11`) is a Console
release. It is its own release, recorded in the order, because it signs out every current session once.

## 7. The hold (blocker B1)

The hold is owner-held. Ruled 2026-12-10 (D-02): it is lifted for changes that do not open checkout or
sign-up; those two stay closed by their flags. Any change that would open either needs the owner's written
decision and is not covered here. This applies when execution starts; execution has not started.

Limit of the `commit` field: it reads Netlify's `COMMIT_REF` build variable. Netlify does not expose all
build variables to functions at runtime (the repository already found this for `CONTEXT`, `src/lib/store.ts:93-104`).
If production reports `"unknown"`, the field is not usable as proof; the follow-up is a build step that writes the
SHA into a file the function reads, which changes `netlify.toml` and is a separate release.

## 8. Proof: to run after merge (not run in this change)

1. Merge this change on green `test` and `secret-scan`; publish per section 3.
2. `GET /api/health`: record `commit` (expect the merge SHA; if `unknown`, see the limit above and stop).
3. Release one no-behaviour change (for example a comment-only edit) through sections 2 and 3; confirm health
   shows its commit and the flags are unchanged.
4. Roll it back per section 5; confirm health shows the earlier commit and the flags are unchanged.
5. Write the results, with the three commits, in the release record.
