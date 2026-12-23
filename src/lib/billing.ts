// Force-Field Console — billing state transitions driven by Stripe webhooks.
//
// The webhook is the ONLY writer of user.tier for paid tiers. A subscription
// in a granting status (active / past_due) with a known price sets
// the tier and queues a dedicated estate; anything else drops the tier back to
// sandbox and suspends the estate (stopped, data kept — never destroyed here).
// Every event id is recorded after successful handling so redeliveries are no-ops.

import { createHash, randomUUID } from "node:crypto";
import { env, portalStore } from "./store";
import { saveEstate } from "./estates";
import { withUserLock } from "./locks";
import { getUserById, saveUser, type User, type Tier } from "./users";
import {
  GRANTING_STATUSES,
  KEEP_ON_UNKNOWN_PRICE_STATUSES,
  getCheckoutSession,
  getSubscription,
  isOurs,
  listCustomerSubscriptions,
  liveKey,
  subscriptionPeriodEnd,
  subscriptionPriceId,
  tierForPrice,
  type FetchLike,
  type StripeConfig,
  type StripeSubscription,
} from "./stripe";
import { getEstate, holdForTestMode, markResumePending, queueEstate, recordResumeFailure, recordReverifyFailure, releaseTestHold, resumeEstate, reverifyBackoffUntil, reviveEstate, settleConfigWrite, suspendEstate, type Estate } from "./estates";
import type { FlyClient } from "./fly";

export type WebhookDeps = {
  cfg: StripeConfig;
  fly: FlyClient | null;
  fetchImpl?: FetchLike;
  now?: () => Date;
  /**
   * May this event's grant provision, resume or start anything on Fly? Set by handleStripeEvent from the event's
   * livemode (provisioningAllowed); anything other than true holds (fail closed).
   */
  provision?: boolean;
  /** The event's livemode, stored on the billing record. Set by handleStripeEvent. */
  livemode?: boolean;
};

/** Opt-in for Fly provisioning on Stripe TEST-mode events. Only the exact value "true" enables it; default off. */
export const TEST_MODE_PROVISIONING_VAR = "STRIPE_TEST_MODE_PROVISIONING";

/**
 * A Stripe test-mode event must never cause Fly spend unless explicitly opted in. livemode true: allowed.
 * livemode false: allowed only with STRIPE_TEST_MODE_PROVISIONING === "true". Missing or not a boolean: never.
 */
export function provisioningAllowed(livemode: unknown): boolean {
  if (livemode === true) return true;
  if (livemode === false) return env(TEST_MODE_PROVISIONING_VAR) === "true";
  return false;
}

/** The user's grant came from a held (test-mode) event: nothing may be started, resumed or provisioned on Fly. */
export function flyHeld(u: User | null): boolean {
  return u?.billing?.test_mode === true;
}

export type WebhookOutcome = { handled: boolean; note: string };

/** Audit H3: "ops/unmatched_events/<event id>" for each verified event that matched no portal user (an operator clears it). */
export const UNMATCHED_EVENTS_PREFIX = "ops/unmatched_events/";
/**
 * One small record the public health endpoint reads (it never lists or scans): the users whose subscription is on an
 * unmatched price (audit H1; maintained by the webhook) and the ids of unmatched events (audit H3; an operator
 * removes them once resolved, together with their ops/unmatched_events/<id> records).
 */
export const BILLING_FLAGS_KEY = "ops/billing_flags";
/** The id list is bounded: the newest MAX_UNMATCHED_EVENT_IDS ids stay; older ones are counted in unmatched_events_dropped (their ops/unmatched_events/<id> records are kept). */
export const MAX_UNMATCHED_EVENT_IDS = 200;
export type BillingFlags = { unmatched_price_users: string[]; unmatched_events: string[]; unmatched_events_dropped?: number };

/** Read-modify-write of BILLING_FLAGS_KEY under the store's etag compare-and-set; `mutate` returns false for "no change". */
export async function updateBillingFlags(mutate: (f: BillingFlags) => boolean): Promise<void> {
  const store = await portalStore();
  for (let i = 0; i < 8; i++) {
    const read = await store.getWithEtag(BILLING_FLAGS_KEY);
    const f: BillingFlags = { unmatched_price_users: [...(read?.data?.unmatched_price_users ?? [])], unmatched_events: [...(read?.data?.unmatched_events ?? [])] };
    if (Number(read?.data?.unmatched_events_dropped) > 0) f.unmatched_events_dropped = Number(read!.data.unmatched_events_dropped);
    if (!mutate(f)) return;
    if (read ? await store.setJSONIfMatch(BILLING_FLAGS_KEY, f, read.etag) : await store.setJSONIfNew(BILLING_FLAGS_KEY, f)) return;
  }
  throw new Error("billing flags record kept changing; the event will be redelivered");
}

/**
 * Audit H3: a verified subscription/checkout event that matches no portal user is still acknowledged (a retry
 * would not find the user either), but never silently: one ALERT line (event id, type, subscription id; no email,
 * no customer id), a create-only record an operator can find, and its id in BILLING_FLAGS_KEY. Persisting is best
 * effort: a store failure is logged and does not fail the event (the ALERT line has already been written).
 */
export async function recordUnmatchedEvent(eventId: string, eventType: string, subscriptionId: string | null, now: Date = new Date()): Promise<void> {
  console.error("ALERT unmatched_payment", JSON.stringify({ key: "unmatched_payment", event_id: eventId, event_type: eventType, subscription_id: subscriptionId }));
  try {
    const store = await portalStore();
    await store.setJSONIfNew(UNMATCHED_EVENTS_PREFIX + eventId, { event_id: eventId, event_type: eventType, subscription_id: subscriptionId, at: now.toISOString() });
  } catch (err: any) {
    console.error("billing: could not persist the unmatched-event record for", eventId, "-", String(err?.message ?? err).slice(0, 200));
  }
  try {
    await updateBillingFlags((f) => {
      if (f.unmatched_events.includes(eventId)) return false;
      f.unmatched_events.push(eventId);
      const over = f.unmatched_events.length - MAX_UNMATCHED_EVENT_IDS;
      if (over > 0) {
        f.unmatched_events.splice(0, over);
        f.unmatched_events_dropped = (f.unmatched_events_dropped ?? 0) + over;
      }
      return true;
    });
  } catch (err: any) {
    console.error("billing: could not flag the unmatched event", eventId, "for /api/health -", String(err?.message ?? err).slice(0, 200));
  }
}

export async function alreadyProcessed(eventId: string): Promise<boolean> {
  const store = await portalStore();
  return Boolean(await store.get("stripe_events/" + eventId, { type: "json" }));
}

/**
 * True only when the event was handled to completion (status "done"). A claim still
 * "processing" is NOT done: its delivery may have been killed, so a redelivery must not be
 * acknowledged as a duplicate (Stripe stops retrying on any 2xx and the event would be lost).
 */
export async function eventDone(eventId: string): Promise<boolean> {
  const store = await portalStore();
  const rec = (await store.get("stripe_events/" + eventId, { type: "json" })) as { status?: string } | null;
  return rec?.status === "done";
}

/**
 * Claim a Stripe event id BEFORE handling it, with a create-only write: false
 * when another delivery of the same event already claimed or processed it, so
 * two concurrent deliveries can never both apply. A claim that fails to handle
 * is released again (releaseEvent) so Stripe's retry can succeed.
 */
export const STALE_CLAIM_MS = 10 * 60 * 1000;

export async function claimEvent(eventId: string, type: string, now: Date = new Date()): Promise<boolean> {
  const store = await portalStore();
  const key = "stripe_events/" + eventId;
  const claim = { type, status: "processing", claimed_at: now.toISOString() };
  if (await store.setJSONIfNew(key, claim)) return true;
  // A claim left "processing" for longer than any webhook invocation can live (the
  // function died, or the release after a failure itself failed) must not strand the
  // event: Stripe's retry takes it over. A "done" record is never taken over.
  // The takeover is a CONDITIONAL write (etag match): of two retries racing to take
  // over the same stale claim exactly one wins; the loser sees the winner's fresh claim.
  const read = await store.getWithEtag(key);
  const existing = read?.data as { status?: string; claimed_at?: string } | undefined;
  if (read && existing?.status === "processing" && existing.claimed_at && now.getTime() - new Date(existing.claimed_at).getTime() > STALE_CLAIM_MS) {
    if (await store.setJSONIfMatch(key, claim, read.etag)) {
      console.warn("billing webhook: took over a stale claim for event", eventId, "claimed at", existing.claimed_at);
      return true;
    }
  }
  return false;
}

/**
 * Per-subscription ordering. Stripe does not guarantee delivery order, and a late
 * 'active' that arrives after 'deleted' must not resume a cancelled estate.
 *
 * Two parts, both required:
 *  1. a HIGH-WATER MARK (newest event.created applied for the subscription) advanced
 *     by an etag-conditional compare-and-set BEFORE anything is applied; an event
 *     older than the mark is stale and ignored, and in the same second a recorded
 *     cancellation wins (a cancelled subscription is final in Stripe). A redelivery of
 *     the very event that set the mark (its apply failed) is not stale.
 *  2. a short per-subscription lock held across mark + apply, so two events for one
 *     subscription can never apply concurrently in arbitrary order. A delivery that
 *     cannot get the lock waits briefly, then fails (5xx) and Stripe redelivers it.
 *
 * Two OTHER events in the same second cannot be ordered by `created` (G2). When the caller passes
 * resolveTie, such a tie is resolved from Stripe's live subscription instead of the payload that
 * happened to arrive last: resolveTie fetches it (the caller then applies that object) and returns
 * its status, which the mark records (with tie: true). A failing fetch throws, so the event is redelivered.
 * A redelivery of the event that set a live-resolved mark (its apply failed after the mark CAS) is resolved
 * from the live subscription again, never from its payload: the mark's tie flag (or a recorded status that
 * differs from the payload) says the payload was not what was applied.
 * Cost: ties are routine at checkout (checkout.session.completed and customer.subscription.created/updated
 * often share a second), so expect one or two extra subscription GETs per new subscription, each bounded
 * by the Stripe client's request timeout, inside the user lock and before anything is persisted.
 *
 * Events without a numeric `created` (never from Stripe) are applied unordered.
 */
export type SubMark = { created: number; status: string; event_id: string; tie?: true };

export async function advanceSubscriptionMark(
  subId: string,
  created: unknown,
  status: string,
  eventId: string,
  resolveTie?: () => Promise<string>,
): Promise<boolean> {
  if (typeof created !== "number") return true;
  const store = await portalStore();
  const key = "stripe_subs/" + subId;
  let liveStatus: string | null = null;
  for (let i = 0; i < 8; i++) {
    const read = await store.getWithEtag(key);
    const mark = read?.data as SubMark | undefined;
    if (mark && mark.event_id !== eventId) {
      if (created < mark.created) return false;
      if (created === mark.created && mark.status === "canceled") return false;
    }
    // A tie with another event, or a redelivery of the event that set a live-resolved mark. The status
    // clause covers a mark without the tie flag (none is written by this code; kept as a guard, pinned by a test).
    const tied = !!mark && created === mark.created && (mark.event_id !== eventId || mark.tie === true || mark.status !== status);
    if (tied && resolveTie && liveStatus === null) liveStatus = await resolveTie();
    const next: SubMark = liveStatus === null ? { created, status, event_id: eventId } : { created, status: liveStatus, event_id: eventId, tie: true };
    if (read ? await store.setJSONIfMatch(key, next, read.etag) : await store.setJSONIfNew(key, next)) return true;
  }
  throw new Error("subscription mark kept changing; the event will be redelivered");
}

export { SUB_LOCK_TRIES, SUB_LOCK_TTL_MS, SUB_LOCK_WAIT_MS, withSubscriptionLock, withUserLock } from "./locks";

export async function releaseEvent(eventId: string): Promise<void> {
  const store = await portalStore();
  await store.delete("stripe_events/" + eventId);
}

export async function markProcessed(eventId: string, type: string, now: Date = new Date()): Promise<void> {
  const store = await portalStore();
  await store.setJSON("stripe_events/" + eventId, { type, status: "done", processed_at: now.toISOString() });
}

/**
 * Per-user checkout-in-progress claim: a create-only write with a short TTL. Returns
 * the claim's token, or null while another checkout request holds a live claim. An
 * expired claim is taken over with a conditional (etag) write. It is kept after a
 * successful session creation until the TTL ends, so a double click gets the 409.
 */
export const CHECKOUT_CLAIM_TTL_MS = 60_000;

export async function claimCheckout(userId: string, now: Date = new Date()): Promise<string | null> {
  const store = await portalStore();
  const key = "checkout_claims/" + userId;
  const token = randomUUID();
  const claim = { token, expires_at: new Date(now.getTime() + CHECKOUT_CLAIM_TTL_MS).toISOString() };
  if (await store.setJSONIfNew(key, claim)) return token;
  const read = await store.getWithEtag(key);
  if (!read) return (await store.setJSONIfNew(key, claim)) ? token : null; // released between the two calls
  if (new Date(read.data?.expires_at ?? 0).getTime() > now.getTime()) return null;
  return (await store.setJSONIfMatch(key, claim, read.etag)) ? token : null;
}

/** The user's last Checkout Session: "checkout_sessions/<user id>". At most one session may be payable. */
export type CheckoutRecord = { id: string; livemode: boolean; created_at: string };

export async function lastCheckout(userId: string): Promise<CheckoutRecord | null> {
  const store = await portalStore();
  return (await store.get("checkout_sessions/" + userId, { type: "json" })) as CheckoutRecord | null;
}

/** The version of the stored record, read before a new session is made; null when there is none. */
export async function checkoutVersion(userId: string): Promise<string | null> {
  const store = await portalStore();
  return (await store.getWithEtag("checkout_sessions/" + userId))?.etag ?? null;
}

/** Record the new session only if the record is still the version this request read: false when another wrote first. */
export async function rememberCheckout(userId: string, id: string, livemode: boolean, version: string | null, now: Date = new Date()): Promise<boolean> {
  const store = await portalStore();
  const key = "checkout_sessions/" + userId;
  const record = { id, livemode, created_at: now.toISOString() };
  return version === null ? store.setJSONIfNew(key, record) : store.setJSONIfMatch(key, record, version);
}

/** Whether the checkout claim is still this request's: another checkout or an account deletion takes it over. */
export async function holdsCheckout(userId: string, token: string): Promise<boolean> {
  const store = await portalStore();
  const read = await store.getWithEtag("checkout_claims/" + userId);
  return read?.data?.token === token;
}

/** "ops/unapplied_purchases/<session id>": paid purchases that ended without ever being applied; a person settles each. */
export const UNAPPLIED_PURCHASES_PREFIX = "ops/unapplied_purchases/";

/** Alert and list such a purchase. A store failure throws: the next sale is not allowed without the record. */
export async function recordUnappliedPurchase(userId: string, sessionId: string, subscriptionId: string, now: Date = new Date()): Promise<void> {
  console.error("ALERT purchase_ended_unapplied", JSON.stringify({ key: "purchase_ended_unapplied", user_id: userId, session_id: sessionId, subscription_id: subscriptionId }));
  const store = await portalStore();
  await store.setJSONIfNew(UNAPPLIED_PURCHASES_PREFIX + sessionId, { user_id: userId, session_id: sessionId, subscription_id: subscriptionId, at: now.toISOString() });
}

export async function releaseCheckout(userId: string, token: string): Promise<void> {
  const store = await portalStore();
  const key = "checkout_claims/" + userId;
  const read = await store.getWithEtag(key);
  // Blobs has no conditional delete: the token check narrows the window to read-to-delete.
  // Losing it only drops a claim early; the subscribed-check and the Stripe idempotency key bound the harm.
  if (read?.data?.token === token) await store.delete(key); // only our own claim
}

/**
 * Resolve the portal user for a subscription: metadata.user_id first, then the customer pointer.
 * The pointer exists only after a first APPLIED event of the customer, and Stripe does not order
 * deliveries: a subscription WITHOUT metadata (created outside Checkout) whose event arrives before
 * any of the customer's other events was applied would otherwise be dropped for good (200, no retry).
 * With `deps`, that case asks Stripe live for the customer's subscriptions and takes the user named
 * by their metadata.user_id: same customer by construction, and exactly one existing portal user
 * (two different users named on one customer is ambiguous and resolves to nobody). A Stripe failure
 * throws, so the webhook answers 5xx and Stripe redelivers the event.
 */
export async function userForSubscription(sub: StripeSubscription, deps?: Pick<WebhookDeps, "cfg" | "fetchImpl">): Promise<User | null> {
  const metaUser = sub.metadata?.user_id;
  if (metaUser) {
    const u = await getUserById(metaUser);
    if (u) return u;
  }
  const store = await portalStore();
  const ptr = (await store.get("stripe_customers/" + sub.customer, { type: "json" })) as { user_id: string } | null;
  if (ptr?.user_id) return await getUserById(ptr.user_id);
  if (metaUser || !deps) return null;
  const siblings = await listCustomerSubscriptions(deps.cfg, String(sub.customer), deps.fetchImpl);
  const named = new Set<string>();
  for (const s of siblings) {
    if (isOurs(s) && String(s.customer) === String(sub.customer) && s.metadata?.user_id) named.add(s.metadata.user_id);
  }
  if (named.size !== 1) {
    if (named.size > 1) console.warn("billing: customer", sub.customer, "names more than one portal user; subscription", sub.id, "not resolved");
    return null;
  }
  return await getUserById([...named][0]);
}

/**
 * Apply a subscription's state to the user: tier, billing mirror, estate
 * queue/suspend. Returns the tier now in force.
 */
export async function applySubscription(user: User, sub: StripeSubscription, deps: WebhookDeps): Promise<Tier> {
  const now = deps.now ? deps.now() : new Date();
  const priceId = subscriptionPriceId(sub, deps.cfg);
  const paidTier = tierForPrice(deps.cfg, priceId);
  const granting = paidTier !== null && GRANTING_STATUSES.has(sub.status);
  // Audit H1: a subscription in a granting status on a price id no tier maps to (a price changed in env, another
  // interval, a Portal plan switch) is flagged and alerted. If it is the subscription that already gives this user
  // a paid tier and it is active, that tier is KEPT and the estate is left alone: a paying customer is never
  // suspended because of our configuration. An unknown price never GRANTS a tier (fail closed).
  const unmatched = paidTier === null && GRANTING_STATUSES.has(sub.status);
  const prior = user.billing;
  const keep =
    unmatched && KEEP_ON_UNKNOWN_PRICE_STATUSES.has(sub.status) && user.tier !== "sandbox" && prior?.subscription_id === sub.id ? user.tier : null;
  const tier: Tier = granting ? paidTier! : keep ?? "sandbox";
  const periodEnd = subscriptionPeriodEnd(sub);

  // Deduped per (subscription, price, status, resulting tier): a status change on the same unknown price (e.g. past_due
  // -> active, which leaves a now-paying customer at sandbox: an unknown price never re-grants) alerts again.
  if (unmatched && !(prior?.price_unmatched && prior.subscription_id === sub.id && prior.price_id === priceId && prior.status === sub.status && prior.tier === tier)) {
    console.error("ALERT unmatched_price", JSON.stringify({ key: "unmatched_price", user_id: user.id, subscription_id: sub.id, price_id: priceId, status: sub.status, tier_kept: keep }));
  }

  // The flagged user is listed in the one ops/billing_flags record the public health endpoint reads (it never scans).
  // Written BEFORE the user record: if the user write then fails the event is redelivered and this is redone, so the
  // record and the mirror's flag cannot drift apart for good.
  if (unmatched) await updateBillingFlags((f) => (f.unmatched_price_users.includes(user.id) ? false : (f.unmatched_price_users.push(user.id), true)));
  else if (prior?.price_unmatched) await updateBillingFlags((f) => {
    const i = f.unmatched_price_users.indexOf(user.id);
    return i >= 0 ? (f.unmatched_price_users.splice(i, 1), true) : false;
  });
  const store = await portalStore();

  const carried = { ...(user.billing?.other_subs ?? {}) };
  delete carried[sub.id];
  user.tier = tier;
  user.billing = {
    customer_id: String(sub.customer),
    subscription_id: sub.id,
    status: sub.status,
    price_id: priceId,
    tier,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    updated_at: now.toISOString(),
    livemode: (sub.livemode ?? deps.livemode) === true,
    ...(Object.keys(carried).length ? { other_subs: carried } : {}),
    ...(unmatched ? { price_unmatched: true as const } : {}),
    ...(deps.provision === true ? {} : { test_mode: true as const }),
  };
  await saveUser(user);
  await store.setJSON("stripe_customers/" + sub.customer, { user_id: user.id });

  if (keep) return tier; // the estate stays exactly as it is: nothing queued, resumed or suspended on an unknown price

  // Fly calls that stay INLINE in the webhook (Netlify's function limit is unverified; one Fly call was
  // observed at ~20 s, so nothing slow may sit between the event and a persisted decision):
  //  - GRANTING: none. A paying customer's estate is only MARKED resume_pending (store writes); the
  //    scheduled tick (every 2 minutes) starts the machine. Worst case inline: a few blob writes.
  //  - CANCEL: suspendEstate. The pending flag is persisted BEFORE the first Fly call, then at most
  //    getMachine + [config update] + stop + wait (<= WAIT_S) + up to 4 read-backs, under a 20 s time
  //    budget (quiesceBudget) checked between calls (a 404's confirming machine-list call included; an already-suspended
  //    record's re-verify shares the same budget); a call in flight can add up to its own 20 s Fly
  //    timeout. If the function limit cuts it off, the state is a retryable suspend_pending, never lost.
  if (granting && deps.provision !== true) {
    // Stripe test mode (or an event without a boolean livemode) and no opt-in: record the estate as held and make
    // no Fly call. A NEW record is created held. An EXISTING record that is not yet running (pending_manual,
    // provisioning, error) is held too (review r1 C1), so no driver creates anything more for it; a ready or
    // suspended estate is never resumed or started from a test event (its maintenance is unchanged).
    const estate = await queueEstate(user, now, { testHold: true });
    if (!estate.test_hold && (estate.status === "pending_manual" || estate.status === "provisioning" || estate.status === "error")) {
      await holdForTestMode(estate, now);
    }
  } else if (granting) {
    let estate = await queueEstate(user, now);
    if (estate.test_hold) estate = await releaseTestHold(estate, now);
    if (estate.status === "suspended" || estate.suspend_pending) {
      if (deps.fly && estate.machine_id) await markResumePending(estate, now, "the subscription is active again");
      else if (estate.status === "suspended") await resumeEstate(estate, deps.fly, now); // nothing on Fly to start
    }
  } else {
    const estate = await getEstate(user.id);
    // "suspended" is included: suspendEstate verifies the machine really is stopped instead of trusting the record
    if (estate && (estate.status === "ready" || estate.status === "provisioning" || estate.status === "error" || estate.status === "suspended")) {
      await suspendEstate(estate, deps.fly, now, `subscription ${sub.status}`);
    }
  }
  return tier;
}

/** True when the user's subscription currently grants a paid tier. */
export function isGrantingUser(u: User | null): boolean {
  // on a live-mode deployment a record of a test-mode subscription pays for nothing
  if (u?.billing && liveKey(env("STRIPE_SECRET_KEY")) && u.billing.livemode !== true) return false;
  return Boolean(u && u.tier !== "sandbox" && u.billing && GRANTING_STATUSES.has(u.billing.status));
}

/**
 * The tick's reconciliation of one estate, under the same per-USER lock as the webhook, with the
 * estate and the user's billing re-read INSIDE it:
 *  - billing grants: the estate must be RUNNING. Suspended -> resume (autostart on, then start); a
 *    leftover suspension flag -> revive (read the real machine, fix autostart / start it). A flag is
 *    never just cleared. Failures are recorded (resume_pending: backoff, cap, then flagged).
 *  - billing does not grant and a suspension is pending: retry the stop (conditional on it still
 *    being pending in the stored record, see suspendEstate requirePending).
 *  - billing does not grant, the record says suspended and `reverify` is set (a machine-config write
 *    may have landed after the suspension): suspendEstate reads the machine and quiets it down again.
 * NOTE: the lock outlives a killed webhook by up to SUB_LOCK_TTL_MS (5 minutes); until then events
 * for that user are answered 5xx (Stripe redelivers) and the tick reports it as lock_busy/lock_stale.
 */
export async function retryPendingSuspend(
  userId: string,
  fly: FlyClient,
  now: Date = new Date(),
  opts: { reverify?: boolean } = {},
): Promise<{ outcome: "suspended" | "pending" | "cleared" | "resumed" | "resume_failed" | "backoff"; estate: Estate | null }> {
  const run = async () => {
    const fresh = await getEstate(userId);
    if (!fresh || (!fresh.suspend_pending && !fresh.resume_pending && fresh.status !== "suspended")) return { outcome: "cleared" as const, estate: fresh };
    const u = await getUserById(userId);
    // A grant from a held test-mode event never starts or resumes a machine; nothing to do until a live grant. A
    // suspension still pending for that estate is NOT skipped (review r1 C3): it falls through to the stop below.
    if (isGrantingUser(u) && flyHeld(u) && !fresh.suspend_pending) return { outcome: "cleared" as const, estate: fresh };
    if (isGrantingUser(u) && !flyHeld(u)) {
      try {
        if (fresh.status === "suspended") await resumeEstate(fresh, fly, now);
        else await reviveEstate(fresh, fly, now);
      } catch (err) {
        const again = (await getEstate(userId)) ?? fresh;
        await recordResumeFailure(again, now, err);
        return { outcome: "resume_failed" as const, estate: await getEstate(userId) };
      }
      const stored = await getEstate(userId);
      return { outcome: stored?.status === "ready" ? ("resumed" as const) : ("resume_failed" as const), estate: stored };
    }
    if (fresh.resume_pending && !fresh.suspend_pending) {
      // the customer stopped paying while a resume was still queued: the resume intent is stale
      fresh.resume_pending = null;
      if (fresh.health && /^resume (pending|failed)/.test(fresh.health.note)) fresh.health = null;
      await saveEstate(fresh, now, { owns: ["resume_pending", "health"] as any });
    }
    if (!fresh.suspend_pending) {
      if (!opts.reverify || fresh.status !== "suspended") return { outcome: "cleared" as const, estate: fresh };
      // A machine-config write may still be applied by Fly after the suspension (configWriteMarks):
      // suspendEstate reads the machine here, inside the lock, and quiets it down again if it is awake (the
      // flag is persisted before the first slow Fly call; a failure leaves it for the normal retries).
      // A read of the machine that throws (a Fly error other than 404) backs off on the mark instead of
      // repeating every tick (recordReverifyFailure); the error still surfaces, so the tick counts it.
      const until = await reverifyBackoffUntil(userId);
      if (until && until.getTime() > now.getTime()) return { outcome: "backoff" as const, estate: fresh };
      let r: Estate;
      try {
        r = await suspendEstate(fresh, fly, now, "re-verified: a machine-config write may have landed after the suspension");
      } catch (err) {
        await recordReverifyFailure(userId, now).catch(() => {});
        throw err;
      }
      const stored = (await getEstate(userId)) ?? r;
      const quiet = stored.status === "suspended" && !stored.suspend_pending;
      if (quiet) await settleConfigWrite(userId, now);
      return { outcome: quiet ? ("suspended" as const) : ("pending" as const), estate: stored };
    }
    const r = await suspendEstate(fresh, fly, now, fresh.suspend_pending.reason, { requirePending: true });
    const stored = (await getEstate(userId)) ?? r;
    return { outcome: stored.status === "suspended" && !stored.suspend_pending ? ("suspended" as const) : stored.suspend_pending ? ("pending" as const) : ("cleared" as const), estate: stored };
  };
  return withUserLock(userId, run);
}

/**
 * Stripe Idempotency-Key for a checkout intent: stable across retries of the same
 * (user, tier, customer) within one claim-TTL bucket, so a retried request replays the same
 * Checkout Session instead of opening another; a new bucket is a new intent.
 */
export function checkoutIdempotencyKey(userId: string, tier: string, customerId: string | null, now: Date = new Date(), previousSession: string | null = null): string {
  const bucket = Math.floor(now.getTime() / CHECKOUT_CLAIM_TTL_MS);
  // After a session was made, the next attempt is a new intent: a replayed key would return that earlier session.
  const after = previousSession ? `|${previousSession}` : "";
  return "checkout-" + createHash("sha256").update(`${userId}|${tier}|${customerId ?? ""}|${bucket}${after}`).digest("hex").slice(0, 32);
}

const grantsTier = (deps: WebhookDeps, s: StripeSubscription) => tierForPrice(deps.cfg, subscriptionPriceId(s, deps.cfg)) !== null && GRANTING_STATUSES.has(s.status);

/**
 * Win the subscription's ordering mark, then apply, all under the user's lock (one lock per user,
 * so events for different subscriptions of one customer exclude each other). Rules:
 *  - only the user's CURRENT subscription suspends or resumes the estate;
 *  - an event for another subscription is tracked (granting ones are remembered in billing.other_subs,
 *    others forgotten) and changes nothing else; a granting one is ADOPTED when the current one no
 *    longer grants;
 *  - when the current subscription stops granting, another remembered granting subscription (verified
 *    with Stripe) takes over instead of the estate being suspended.
 * Returns applied=false (reason) for stale or tracked-only events.
 */
async function applyOrdered(
  user: User,
  sub: StripeSubscription,
  event: any,
  deps: WebhookDeps,
  isLive = false,
): Promise<{ applied: boolean; tier?: Tier; status?: string; reason?: "stale" | "other_subscription" }> {
  return withUserLock(user.id, async () => {
    // A test-mode subscription is never applied on a live-mode deployment (before any mark or read).
    if (liveKey(deps.cfg.secret_key) && (sub.livemode ?? deps.livemode) !== true) return { applied: false, reason: "other_subscription" as const };
    // G2: a same-second tie with another event is resolved from the live subscription (sub is already
    // live for checkout.session.completed, so no second read there).
    const tie: { live?: StripeSubscription } = {};
    const resolveTie = isLive
      ? undefined
      : async () => {
          const live = await getSubscription(deps.cfg, sub.id, deps.fetchImpl);
          if (live?.id !== sub.id || String(live.customer) !== String(sub.customer)) throw new Error("live subscription does not match the event; the event will be redelivered");
          if (!live.metadata?.user_id && sub.metadata?.user_id) live.metadata = { ...(live.metadata ?? {}), user_id: sub.metadata.user_id };
          tie.live = live;
          return live.status;
        };
    if (!(await advanceSubscriptionMark(sub.id, event?.created, sub.status, String(event?.id ?? ""), resolveTie))) return { applied: false, reason: "stale" as const };
    if (tie.live) sub = tie.live;
    const stored = (await getUserById(user.id)) ?? user; // the user may have changed while we waited for the lock
    // On a live-mode deployment a stored record of a test-mode subscription (a rehearsal)
    // counts as absent: it never outranks a live subscription and nothing is carried over from it.
    const liveHere = liveKey(deps.cfg.secret_key);
    const fresh: User = liveHere && stored.billing && stored.billing.livemode !== true ? { ...stored, billing: undefined } : stored;
    const cur = fresh.billing;
    if (cur?.subscription_id && cur.subscription_id !== sub.id && !(grantsTier(deps, sub) && !GRANTING_STATUSES.has(cur.status))) {
      const others = { ...(cur.other_subs ?? {}) };
      if (grantsTier(deps, sub)) others[sub.id] = { status: sub.status, price_id: subscriptionPriceId(sub, deps.cfg) };
      else delete others[sub.id];
      fresh.billing = { ...cur, other_subs: Object.keys(others).length ? others : undefined };
      await saveUser(fresh);
      return { applied: false, reason: "other_subscription" as const };
    }
    if (!grantsTier(deps, sub) && cur?.other_subs) {
      const rest = { ...cur.other_subs };
      delete rest[sub.id];
      for (const id of Object.keys(rest)) {
        const cand = await getSubscription(deps.cfg, id, deps.fetchImpl);
        delete rest[id];
        // The candidate must belong to this customer and this user (never adopt a stranger's subscription).
        const sameCustomer = String(cand.customer) === String(cur.customer_id);
        const sameUser = !cand.metadata?.user_id || cand.metadata.user_id === fresh.id;
        if (!(sameCustomer && sameUser && isOurs(cand))) {
          console.warn("billing: hand-over candidate", id, "does not belong to this customer/user; skipped");
          continue;
        }
        if (grantsTier(deps, cand)) {
          if (!cand.metadata?.user_id) cand.metadata = { ...(cand.metadata ?? {}), user_id: fresh.id };
          fresh.billing = { ...cur, other_subs: Object.keys(rest).length ? rest : undefined };
          return { applied: true, tier: await applySubscription(fresh, cand, deps), status: sub.status };
        }
      }
      fresh.billing = { ...cur, other_subs: undefined };
    }
    return { applied: true, tier: await applySubscription(fresh, sub, deps), status: sub.status };
  });
}

/** "ops/foreign_events": how many events of other products in the shared account were acknowledged and ignored. */
export const FOREIGN_EVENTS_KEY = "ops/foreign_events";

/**
 * An event for an object without our tag: acknowledged, counted, nothing read or changed for any user. One carrying
 * one of OUR prices is alerted, because money may have been taken for it outside our checkout.
 */
async function ignoreForeign(event: any, type: string, sub: StripeSubscription | null, deps: WebhookDeps): Promise<WebhookOutcome> {
  if (sub && tierForPrice(deps.cfg, subscriptionPriceId(sub, deps.cfg)) !== null) {
    console.error("ALERT untagged_own_price", JSON.stringify({ key: "untagged_own_price", event_id: String(event?.id ?? ""), event_type: type, subscription_id: sub.id }));
  }
  try {
    const store = await portalStore();
    for (let i = 0; i < 4; i++) {
      const read = await store.getWithEtag(FOREIGN_EVENTS_KEY);
      const next = { count: Number(read?.data?.count ?? 0) + 1 };
      if (read ? await store.setJSONIfMatch(FOREIGN_EVENTS_KEY, next, read.etag) : await store.setJSONIfNew(FOREIGN_EVENTS_KEY, next)) break;
    }
  } catch (err: any) {
    console.error("billing: could not count an ignored event -", String(err?.message ?? err).slice(0, 200));
  }
  return { handled: false, note: `ignored ${type}: not an object of this service` };
}

/**
 * "ops/webhook_check": proof for the live check that an event reached this deployment AND passed signature
 * verification: sha-256 of the id of each recent check event (a session expiry), newest last.
 */
export const WEBHOOK_CHECK_KEY = "ops/webhook_check";
export const WEBHOOK_CHECK_TYPE = "checkout.session.expired";

export async function recordWebhookCheck(eventId: string, now: Date = new Date()): Promise<void> {
  const store = await portalStore();
  const hash = createHash("sha256").update(eventId).digest("hex");
  for (let i = 0; i < 8; i++) {
    const read = await store.getWithEtag(WEBHOOK_CHECK_KEY);
    const seen: string[] = Array.isArray(read?.data?.seen) ? read!.data.seen : [];
    if (seen.includes(hash)) return;
    const next = { seen: [...seen, hash].slice(-8), at: now.toISOString() };
    if (read ? await store.setJSONIfMatch(WEBHOOK_CHECK_KEY, next, read.etag) : await store.setJSONIfNew(WEBHOOK_CHECK_KEY, next)) return;
  }
  throw new Error("webhook check record kept changing; the event will be redelivered");
}

/** "ops/reconcile": the run in progress or the last one: where it is and what it did. */
export const RECONCILE_KEY = "ops/reconcile";

export type ReconcileResult = { checked: number; applied: number; failed: number; cursor: string | null };

/** Purchase states that are final in Stripe. */
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);

/**
 * Whether the estate disagrees with the stored plan: a change that was saved on the account and then failed at the
 * estate is not repaired by any later event (the ordering mark has moved) nor visible in the record comparison.
 */
async function estateOutOfStep(user: User): Promise<boolean> {
  const estate = await getEstate(user.id);
  if (isGrantingUser(user)) return !estate || (estate.status === "suspended" && !estate.resume_pending);
  return Boolean(estate && !estate.suspend_pending && (estate.status === "ready" || estate.status === "provisioning" || estate.status === "error"));
}

/**
 * One account against Stripe's live answer: its current subscription, and the subscription of its last Checkout
 * Session. What differs, in the record or at the estate, is applied through the same ordered path as a webhook, and
 * alerted. Only objects of this service, of this deployment's mode, naming this account (or no account) are used.
 * A read that fails changes nothing for that object; the others are still checked and the failure is then thrown.
 */
export async function reconcileUser(userId: string, baseDeps: WebhookDeps): Promise<number> {
  const user = await getUserById(userId);
  if (!user) return 0;
  const liveHere = liveKey(baseDeps.cfg.secret_key);
  const deps: WebhookDeps = { ...baseDeps, provision: provisioningAllowed(liveHere), livemode: liveHere };
  const current = user.billing && (user.billing.livemode === true) === liveHere ? user.billing : null;
  const ids: string[] = [];
  let failure: unknown = null;
  if (current?.subscription_id) ids.push(current.subscription_id);
  const last = await lastCheckout(userId);
  let bought: string | null = null;
  if (last && last.livemode === liveHere) {
    try {
      const session = await getCheckoutSession(deps.cfg, last.id, deps.fetchImpl);
      if (session.status === "complete" && session.subscription) bought = session.subscription;
      if (bought && !ids.includes(bought)) ids.push(bought);
    } catch (err) {
      failure = err; // the current subscription is still checked
    }
  }
  let applied = 0;
  for (const id of ids) {
    try {
      // taken BEFORE the read, one second back: a webhook for anything that happens from the read on is newer and wins
      const readAt = Math.floor((deps.now ? deps.now() : new Date()).getTime() / 1000) - 1;
      const sub = await getSubscription(deps.cfg, id, deps.fetchImpl);
      if (sub?.id !== id || !isOurs(sub) || (sub.metadata?.user_id && sub.metadata.user_id !== userId)) continue;
      const now = (await getUserById(userId)) ?? user;
      const mirror = now.billing && (now.billing.livemode === true) === liveHere ? now.billing : null;
      let kind = "reconcile_applied";
      if (mirror?.subscription_id === id) {
        if (mirror.status === sub.status && mirror.price_id === subscriptionPriceId(sub, deps.cfg)) {
          if (!(await estateOutOfStep(now))) continue;
          kind = "reconcile_repaired";
        }
      } else if (!grantsTier(deps, sub)) {
        // a purchase that ended without ever being applied: nothing to give or take, but a person settles it
        if (id === bought && last && ENDED_STATUSES.has(sub.status) && !(await unappliedRecorded(last.id))) {
          await recordUnappliedPurchase(userId, last.id, id);
        }
        continue;
      }
      if (!sub.metadata?.user_id) sub.metadata = { ...(sub.metadata ?? {}), user_id: userId };
      const r = await applyOrdered(now, sub, { id: `reconcile-${id}-${readAt}`, created: readAt, livemode: liveHere }, deps, true);
      if (r.applied) {
        applied += 1;
        console.error("ALERT " + kind, JSON.stringify({ key: kind, user_id: userId, subscription_id: id, status: sub.status }));
      }
    } catch (err) {
      failure = err;
    }
  }
  if (failure) throw failure;
  return applied;
}

async function unappliedRecorded(sessionId: string): Promise<boolean> {
  const store = await portalStore();
  return Boolean(await store.get(UNAPPLIED_PURCHASES_PREFIX + sessionId, { type: "json" }));
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`not finished within ${ms} ms`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * A bounded round over every Stripe customer pointer and checkout record, starting after the key the last round
 * reached. Progress is saved BEFORE each account, and each account has its own time bound, so a run that is cut off
 * or an account that never answers cannot hold back the others. A run found unfinished is alerted.
 */
export async function reconcileBilling(deps: WebhookDeps, opts: { limit?: number; budgetMs?: number; accountMs?: number } = {}): Promise<ReconcileResult> {
  const started = Date.now();
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();
  const store = await portalStore();
  const prior = (await store.get(RECONCILE_KEY, { type: "json" })) as { cursor?: string | null; running?: boolean; started_at?: string } | null;
  if (prior?.running) console.error("ALERT reconcile_unfinished", JSON.stringify({ key: "reconcile_unfinished", started_at: prior.started_at ?? null }));
  // keys only: nothing is read for an account before its turn
  const all = [
    ...(await store.list({ prefix: "checkout_sessions/" })).blobs,
    ...(await store.list({ prefix: "stripe_customers/" })).blobs,
  ].map((x) => x.key).sort();
  const from = prior?.cursor ? all.findIndex((k) => k > prior.cursor!) : 0;
  const order = from > 0 ? [...all.slice(from), ...all.slice(0, from)] : all;
  const startedAt = nowIso();
  const result: ReconcileResult = { checked: 0, applied: 0, failed: 0, cursor: prior?.cursor ?? null };
  const done = new Set<string>();
  for (const key of order) {
    if (result.checked >= (opts.limit ?? 25) || Date.now() - started > (opts.budgetMs ?? 20_000)) break;
    result.cursor = key;
    await store.setJSON(RECONCILE_KEY, { ...result, running: true, started_at: startedAt, at: nowIso() });
    try {
      const id = key.startsWith("checkout_sessions/")
        ? key.slice("checkout_sessions/".length)
        : ((await store.get(key, { type: "json" })) as { user_id?: string } | null)?.user_id;
      if (!id || done.has(id)) continue;
      done.add(id);
      result.checked += 1;
      result.applied += await within(reconcileUser(id, deps), opts.accountMs ?? 8_000);
    } catch (err: any) {
      result.failed += 1;
      console.error("billing reconcile: an account could not be checked:", String(err?.message ?? err).slice(0, 200));
    }
  }
  if (result.failed) console.error("ALERT reconcile_failed", JSON.stringify({ key: "reconcile_failed", failed: result.failed, checked: result.checked }));
  await store.setJSON(RECONCILE_KEY, { ...result, running: false, started_at: startedAt, at: nowIso() });
  return result;
}

/**
 * Dispatch one verified Stripe event. Unknown types and unknown users are acknowledged, not retried; an unknown
 * user on a checkout/subscription event is alerted and recorded (audit H3, recordUnmatchedEvent).
 */
export async function handleStripeEvent(event: any, baseDeps: WebhookDeps): Promise<WebhookOutcome> {
  // Decided from the EVENT only (a caller cannot widen it): see provisioningAllowed.
  const deps: WebhookDeps = { ...baseDeps, provision: provisioningAllowed(event?.livemode), livemode: event?.livemode === true };
  const type = String(event?.type ?? "");
  const obj = event?.data?.object ?? {};

  if (type === "checkout.session.completed") {
    if (obj.mode !== "subscription" || !obj.subscription) {
      return { handled: false, note: "checkout session is not a subscription" };
    }
    if (!isOurs(obj)) return ignoreForeign(event, type, null, deps);
    const userId = obj.client_reference_id ?? obj.metadata?.user_id;
    const user = userId ? await getUserById(String(userId)) : null;
    if (!user) {
      await recordUnmatchedEvent(String(event?.id ?? ""), type, String(obj.subscription), deps.now ? deps.now() : new Date());
      return { handled: false, note: "no portal user on the session" };
    }
    const sub = await getSubscription(deps.cfg, String(obj.subscription), deps.fetchImpl);
    if (!isOurs(sub)) return ignoreForeign(event, type, sub, deps);
    if (!sub.metadata?.user_id) sub.metadata = { ...(sub.metadata ?? {}), user_id: user.id };
    const r = await applyOrdered(user, sub, event, deps, true);
    if (!r.applied) return { handled: false, note: r.reason === "other_subscription" ? `checkout.session.completed for ${sub.id} ignored (not the user's current subscription)` : `stale checkout.session.completed for ${sub.id} ignored (out of order)` };
    return { handled: true, note: `checkout completed; tier ${r.tier}` };
  }

  if (type === "customer.subscription.created" || type === "customer.subscription.updated" || type === "customer.subscription.deleted") {
    const sub = obj as StripeSubscription;
    if (!sub?.id || !sub?.customer) return { handled: false, note: "subscription event without id/customer" };
    if (!isOurs(sub)) return ignoreForeign(event, type, sub, deps);
    const user = await userForSubscription(sub, deps);
    if (!user) {
      await recordUnmatchedEvent(String(event?.id ?? ""), type, String(sub.id), deps.now ? deps.now() : new Date());
      return { handled: false, note: "no portal user for the subscription" };
    }
    const r = await applyOrdered(user, sub, event, deps);
    if (!r.applied) return { handled: false, note: r.reason === "other_subscription" ? `${type} for ${sub.id} ignored (not the user's current subscription)` : `stale ${type} for ${sub.id} ignored (out of order)` };
    return { handled: true, note: `${type}; status ${r.status ?? sub.status}; tier ${r.tier}` };
  }

  return { handled: false, note: `ignored event type ${type || "(none)"}` };
}
