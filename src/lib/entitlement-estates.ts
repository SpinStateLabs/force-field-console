// Force-Field Console — what the scheduled tick does with the entitlement records while they are enforced.
//
// Stop: a record that removes access (dormant, hold, ended), or a current plan without an estate, suspends the estate
// the same way a lapsed subscription does (suspendEstate): the machine is stopped and the data kept. suspended_at is
// the start of the hold; a later "ended" record does not restart it. Nothing is destroyed here. No record, a stale one
// or one that cannot be verified stops nothing (it only refuses access and provisioning).
// Queue: a current record with an estate and no estate record yet queues one.
// Resume: the tick's own retry pass, asking mayRunEstate.
import { flyConfig, type FlyClient } from "./fly";
import { ENTITLEMENT_PREFIX, entitlementConfig, recordFeed, refreshRecords } from "./entitlement-store";
import { getEstate, listEstates, queueEstate, releaseTestHold, suspendEstate, type Estate } from "./estates";
import { withUserLock } from "./locks";
import { mayRunEstate, standingOf, stopReason, traceStop } from "./paid";
import { portalStore } from "./store";
import { getUserById } from "./users";

/** Pull once from the feed. A failure is logged and does not stop the tick: what is already known still applies. */
export async function refreshFromFeed(now: Date): Promise<void> {
  const cfg = entitlementConfig();
  const feed = recordFeed();
  if (!cfg || !feed) {
    console.error("ALERT entitlement_feed_unavailable", JSON.stringify({ key: "entitlement_feed_unavailable", configured: Boolean(cfg), feed: Boolean(feed) }));
    return;
  }
  try {
    console.log("entitlement_refresh", JSON.stringify(await refreshRecords(cfg, feed, now)));
  } catch (err: any) {
    console.error("ALERT entitlement_refresh_failed", JSON.stringify({ key: "entitlement_refresh_failed" }), String(err?.message ?? err).slice(0, 200));
  }
}

const running = (e: Estate) => (e.status === "ready" || e.status === "provisioning" || e.status === "error") && !e.suspend_pending;

export async function reconcileFromRecords(fly: FlyClient, now: Date, deadline: number): Promise<{ stopped: number; queued: number }> {
  const out = { stopped: 0, queued: 0 };
  const failed = (userId: string, err: unknown) =>
    console.error("entitlement reconcile: failed for one account:", userId, String((err as any)?.message ?? err).slice(0, 200));

  for (const listed of (await listEstates()).filter(running)) {
    if (Date.now() > deadline) break;
    try {
      if (!stopReason(await standingOf(listed.user_id, now))) continue;
      // Under the account's lock, on fresh reads: a record accepted meanwhile decides.
      await withUserLock(listed.user_id, async () => {
        const e = await getEstate(listed.user_id);
        const standing = await standingOf(listed.user_id, now);
        const reason = stopReason(standing);
        if (!e || !running(e) || !reason) return;
        await traceStop(e.user_id, standing, now);
        await suspendEstate(e, fly, now, "entitlement record: " + reason);
        out.stopped++;
      });
    } catch (err) {
      failed(listed.user_id, err);
    }
  }

  const cfg = entitlementConfig();
  if (!cfg) return out;
  const prefix = ENTITLEMENT_PREFIX + cfg.audience + "/";
  for (const b of (await (await portalStore()).list({ prefix })).blobs) {
    if (Date.now() > deadline) break;
    const userId = b.key.slice(prefix.length);
    try {
      const standing = await standingOf(userId, now);
      if (standing.state !== "entitled" || !standing.estate) continue;
      const user = await getUserById(userId);
      const estate = await getEstate(userId);
      if (!user || (estate && !estate.test_hold)) continue;
      if (!flyConfig() || !(await mayRunEstate(userId, "queue", now))) continue;
      if (estate) await releaseTestHold(estate, now);
      else await queueEstate(user, now);
      out.queued++;
    } catch (err) {
      failed(userId, err);
    }
  }
  return out;
}
