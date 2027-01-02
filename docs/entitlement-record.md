# Entitlement record

The Console can take each account's tier, and whether it may run a dedicated estate, from a signed entitlement record
instead of from the billing fields it keeps itself. This is **off by default**.

## The switch

`ENTITLEMENT_RECORD=enforce` turns it on. Unset, or any other value, leaves it off. `/api/health` reports
`entitlement_enforced` (the switch) and `entitlement_configured` (whether the configuration below parses). Check both
after every change: a mistyped value reads as off.

It is separate from `SIGNUP`, which only decides whether new accounts may be registered.

## What changes when it is on

| Account's record | Gateway and new API keys | Estate |
| --- | --- | --- |
| current grant | allowed, at the plan's tier | queued, provisioned or resumed if the plan includes one |
| current grant, plan without an estate | keys allowed; gateway refused | stopped |
| dormant (for example a failed payment), hold, ended | refused | stopped, data kept |
| none, expired, unverifiable, or restored from a copy | refused | not created or started; **a running one is left running** |

- Listing and revoking API keys stay open in every case. Signing in is not affected.
- Stripe events still update the stored billing fields. They no longer queue, start or stop an estate.
- A stopped estate's `suspended_at` is when its hold began. A later "ended" record does not move it. The Console
  destroys nothing.
- An expired record stops no estate. An estate whose record stops arriving keeps running (and costing) until a record
  removes it or an operator acts.
- Each decision about an estate is logged (`entitlement_decision`) with the record's sequence number, and kept per
  account under `entitlement_trace/`.

## What must exist before the switch is turned on

1. **A live record feed and the client that pulls it.** The client is not written yet: today only tests provide a feed,
   so with the switch on no record would ever arrive and every account would be refused. The client must finish inside
   the scheduled function's time limit; the schedule (every two minutes) must be well inside the grant window.
2. **The production public keys** (the key in use and a standby) and the rest of `ENTITLEMENT_CONFIG` (below). The
   values come from the record's issuer. The test keys under `tests/vectors/` must never be used.
3. **Records issued under the Console account id** as the organisation id, for the audience configured here.
4. **A record for every account that should keep access**, paying or free. An account without one is refused.
5. **The operator check below**, run shortly before the switch is turned on, with the number of accounts that would
   lose access understood and accepted.
6. A dashboard that tells an account why it is refused. Today it shows the free tier.
7. **The production grant-window and skew limits** in `src/lib/entitlement-store.ts` (`MAX_GRANT_WINDOW_CEILING`,
   `SKEW_CEILING`). Today they hold the contract's test policy values (7200 and 600) as placeholders.

## Configuration

`ENTITLEMENT_CONFIG` is one JSON value with exactly these fields. There are no defaults; anything missing, unknown or
malformed leaves every account refused. `<...>` marks a value to be supplied.

```json
{
  "pins_version": 1,
  "schema_version": 2,
  "audience": "<this console's audience>",
  "mode": "<test or live>",
  "max_grant_window": "<seconds: integer>",
  "skew": "<seconds: integer>",
  "products": ["<product>"],
  "trial_products": [],
  "public_keys": ["<64 hex: raw Ed25519 public key>", "<64 hex: standby>"],
  "plans": { "<product>/<plan>": { "tier": "operator", "estate": true } },
  "store_epoch": "1"
}
```

- `tier` is `sandbox`, `operator` or `sovereign`. A record naming a plan that is not listed grants nothing.
- `max_grant_window` may be at most 7200 and `skew` at most 600. Both bounds are fixed in the code. [placeholder]: these
  are the shared contract's test policy values; the production limits are not set yet (see item 7 above).
- The public keys of the test vectors are refused.
- `"mode": "test"` is refused with a live Stripe key or in the production deploy context: the configuration then counts
  as none and every account is refused.
- With `"mode": "test"`, nothing is created on Fly unless `STRIPE_TEST_MODE_PROVISIONING=true`.
- A record's own limits (`meters`, `seats`, flags) are not applied: the tier's limits are.
- `store_epoch`: after restoring the blob store from a copy, set a new value. Stored records are then refused until a
  pull delivers them again, so the feed client must be able to pull from the beginning.

## Operator check

```
CONTEXT=production npx vite-node scripts/entitlement-impact.ts
```

It needs the Netlify blob environment. It only reads, prints counts only, and refuses to run without
`CONTEXT=production`. Accounts are grouped by stored tier, billing state and record. With `ENTITLEMENT_CONFIG` set in
the same shell the records are verified (`"checked": "standing"`); without it only their presence is counted, and
`would_lose_access` is then a lower bound.

## Turning it off again

Unset `ENTITLEMENT_RECORD`. Access then follows the billing fields again. Note:

- The scheduled tick resumes stopped estates whose billing fields still grant. Others stay stopped.
- A purchase made while the switch was on queued no estate from the Stripe event. It needs an estate queued by the next
  Stripe event for that subscription, or by an operator.
- A cancellation received while the switch was on did not stop the estate from the Stripe event, and the tick does not
  stop a running estate on its own. Check for running estates of accounts whose billing no longer grants.
