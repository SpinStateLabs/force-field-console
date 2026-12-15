// estate.mts — Force-Field Console v0.2.0
// The account's dedicated estate: status, one synchronous provisioning step
// (a fallback; the dashboard kicks the background worker instead), retry, the customer's
// Anthropic key placement (forwarded to Fly secrets, never stored, never
// logged), the DOA roster row, and the owner's release of a suspended estate
// (its keys are then refused: there is no shared route). Every mutation answers 501 when
// provisioning is not configured on this deployment.
import type { Context, Config } from "@netlify/functions";
import { readSession } from "../../src/lib/session";
import { getUserById } from "../../src/lib/users";
import type { User } from "../../src/lib/users";
import { flyClientOrNull, flyConfig, FlyError } from "../../src/lib/fly";
import {
  EstateError,
  advanceEstate,
  getEstate,
  publicEstate,
  retryEstate,
  setEstateAnthropicKey,
  updateEstateRoster,
} from "../../src/lib/estates";
import { kickWorker } from "../../src/lib/worker";
import { releaseSuspendedEstate } from "../../src/lib/release";
import { mayRunEstate } from "../../src/lib/paid";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function err(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

// Review #29 r5 B1: provisioning (advance, retry) only for an active subscription with its own paid invoice; anything else
// is refused with one fixed code and no Fly call (advanceEstate parks it too, for every other driver). Checked after the
// configuration check, so an unconfigured deployment still answers 501 first.
const PARKED = (): Response => err(409, "estate_parked", "Provisioning waits for an active subscription with a paid invoice.");

const NOT_CONFIGURED = "Dedicated-estate provisioning is not configured on this deployment; paid estates are provisioned by hand until it is.";

async function requireUser(req: Request): Promise<User | null> {
  const userId = await readSession(req);
  return userId ? await getUserById(userId) : null;
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const pathname = new URL(req.url).pathname;
  const user = await requireUser(req);
  if (!user) return err(401, "unauthenticated", "Sign in to manage your estate.");

  const estate = await getEstate(user.id);
  const configured = flyConfig() !== null;

  if (req.method === "GET" && pathname === "/api/estate") {
    return json(200, { estate: estate ? publicEstate(estate) : null, provisioning_configured: configured });
  }

  if (!estate) return err(404, "no_estate", "No dedicated estate on this account; estates come with the Operator and Estate tiers.");

  try {
    if (req.method === "POST" && pathname === "/api/estate/advance") {
      // Like every other mutation: unconfigured is a 501, never a 200 "idle" that reads as success.
      // (Only the dashboard's worker kick and the scheduled tick drive provisioning; both call the
      // library / background function directly and never this endpoint.)
      const fly = flyClientOrNull();
      if (!fly) return err(501, "provisioning_not_configured", NOT_CONFIGURED);
      if (!(await mayRunEstate(user))) return PARKED();
      const r = await advanceEstate(estate, fly);
      return json(200, { outcome: r.outcome, note: r.note, estate: publicEstate(r.estate) });
    }

    if (req.method === "POST" && pathname === "/api/estate/retry") {
      if (!configured) return err(501, "provisioning_not_configured", NOT_CONFIGURED);
      if (!(await mayRunEstate(user))) return PARKED();
      await retryEstate(estate);
      // The background worker does the slow work; fall back to one synchronous step when it cannot be kicked.
      if (await kickWorker(user.id, "advance")) {
        return json(200, { outcome: "kicked", note: "worker started", estate: publicEstate(estate) });
      }
      const r = await advanceEstate(estate, flyClientOrNull());
      return json(200, { outcome: r.outcome, note: r.note, estate: publicEstate(r.estate) });
    }

    if (req.method === "POST" && pathname === "/api/estate/release") {
      // The signed-in owner releases their OWN suspended estate (the account then has no estate record and the gateway refuses its keys); the target is the
      // session's user id, never a request field. Every condition (suspended, billing not active, no Fly app)
      // is checked in the library under the user lock; a refusal changes nothing.
      let body: any;
      try {
        body = await req.json();
      } catch {
        return err(400, "bad_json", "Request body must be valid JSON.");
      }
      if (body?.confirm !== "release") {
        return err(400, "confirmation_required", 'Releasing an estate is permanent for its data; send {"confirm":"release"} to confirm.');
      }
      const r = await releaseSuspendedEstate(user.id, flyClientOrNull());
      return json(200, { released: true, released_at: r.released_at, estate: null });
    }

    if (req.method === "POST" && pathname === "/api/estate/anthropic-key") {
      const fly = flyClientOrNull();
      if (!fly) return err(501, "provisioning_not_configured", NOT_CONFIGURED);
      let body: any;
      try {
        body = await req.json();
      } catch {
        return err(400, "bad_json", "Request body must be valid JSON.");
      }
      await setEstateAnthropicKey(estate, fly, body?.key);
      return json(200, { anthropic_key_set_at: estate.anthropic_key_set_at });
    }

    if (req.method === "PUT" && pathname === "/api/estate/roster") {
      const fly = flyClientOrNull();
      if (!fly) return err(501, "provisioning_not_configured", NOT_CONFIGURED);
      let body: any;
      try {
        body = await req.json();
      } catch {
        return err(400, "bad_json", "Request body must be valid JSON.");
      }
      await updateEstateRoster(estate, fly, body);
      return json(200, { roster: estate.roster, grantor: estate.grantor });
    }
  } catch (e: any) {
    if (e instanceof EstateError) return err(e.status, e.code, e.message);
    if (e instanceof FlyError) {
      console.error("estate endpoint: Fly request failed:", pathname, String(e.message).slice(0, 300)); // detail stays in the server log
      return err(502, "fly_error", "Fly refused or failed the request; try again shortly.");
    }
    throw e;
  }

  return err(404, "not_found", "Unknown estate endpoint.");
};

export const config: Config = {
  path: ["/api/estate", "/api/estate/advance", "/api/estate/retry", "/api/estate/anthropic-key", "/api/estate/roster", "/api/estate/release"],
};
