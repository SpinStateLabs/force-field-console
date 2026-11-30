// account.mts — Force-Field Console
// Signed-in account actions. Every route here changes state, so each requires a JSON request from this site's own
// pages. Never log emails, passwords, or tokens.
import type { Context, Config } from "@netlify/functions";
import { clearSessionCookie, readSession } from "../../src/lib/session";
import { endAllSessions } from "../../src/lib/account-sessions";

function err(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const url = new URL(req.url);

  if (req.method !== "POST") {
    return err(405, "method_not_allowed", "Use POST for this endpoint.");
  }
  if (req.headers.get("origin") !== url.origin) {
    return err(403, "bad_origin", "This request must come from the console's own pages.");
  }
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return err(415, "json_required", "Send this request as application/json.");
  }
  const userId = await readSession(req);
  if (!userId) {
    return err(401, "unauthenticated", "Sign in to access this endpoint.");
  }

  if (url.pathname === "/api/account/logout-all") {
    await endAllSessions(userId);
    return new Response(null, { status: 204, headers: { "set-cookie": clearSessionCookie() } });
  }

  return err(404, "not_found", "Unknown account endpoint.");
};

export const config: Config = {
  path: ["/api/account/logout-all"],
};
