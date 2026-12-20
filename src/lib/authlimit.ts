// Force-Field Console — attempt limits for login and registration.
//
// Fixed windows in the portal blob store, one counter per rule per window, incremented with the store's conditional
// writes. A counter that cannot be written after a few tries refuses the attempt (fail closed); a store that cannot be
// read throws, so the request fails rather than passing unlimited. Counter keys hold an HMAC of the address or e-mail
// under SESSION_SECRET, never the value. Counter records are not deleted (a few bytes per window used).

import { createHmac } from "node:crypto";
import { env, portalStore } from "./store";

export type AttemptKind = "login" | "register" | "claim" | "oidc_start" | "locked_event";
type Rule = { name: string; max: number; windowS: number; value: (ip: string, email: string) => string };

export const ATTEMPT_RULES: Record<AttemptKind, Rule[]> = {
  login: [
    { name: "ip", max: 30, windowS: 900, value: (ip) => ip },
    // per caller and account
    { name: "ip_email", max: 10, windowS: 900, value: (ip, email) => ip + "\n" + email },
    // per account, higher
    { name: "email", max: 50, windowS: 900, value: (_ip, email) => email },
  ],
  // Cap on `claim_subject_locked` outbox events per subject hash (RT6-7): the SAME numbers as the login per-account rule
  // below (50 per 900 s), reused from login, not ruled separately. The second argument is the subject hash.
  locked_event: [{ name: "subject", max: 50, windowS: 900, value: (_ip, subject) => subject }],
  register: [{ name: "ip", max: 5, windowS: 3600, value: (ip) => ip }],
  // Claim start (ADR-0159 I3): per source, per source and key, per key. ADR-0159 requires limits only for I3 (c); (b) is
  // proof-by-session-plus-key, so these are a defence in depth. The numbers are COPIED from the login rules, not ruled:
  // open value "claim attempt limits" ([placeholder] in ADR-0159 Open values for (c)). The second argument is the key hash.
  // /auth/start writes one pre-login record per call: per source only. Same number as the login source rule (open value).
  oidc_start: [{ name: "ip", max: 30, windowS: 900, value: (ip) => ip }],
  claim: [
    { name: "ip", max: 30, windowS: 900, value: (ip) => ip },
    { name: "ip_key", max: 10, windowS: 900, value: (ip, key) => ip + "\n" + key },
    { name: "key", max: 50, windowS: 900, value: (_ip, key) => key },
  ],
};

const WRITE_TRIES = 5;

/**
 * What the per-address rules count: an IPv4 address as it is; an IPv6 address by its first 64 bits; an IPv4-mapped
 * IPv6 address as its IPv4.
 * Anything else is counted as the text given.
 */
export function addressGroup(ip: string): string {
  const text = ip.trim().toLowerCase().split("%")[0];
  if (!text.includes(":")) return text;
  const mapped = /^(?:0*:)*:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) return mapped[1];
  const halves = text.split("::");
  if (halves.length > 2) return text;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  // a trailing dotted IPv4 takes the place of two groups
  const width = (g: string[]) => g.length + (g.length && g[g.length - 1].includes(".") ? 1 : 0);
  const fill = halves.length === 2 ? 8 - width(head) - width(tail) : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill("0"), ...tail];
  if (width(groups) !== 8 || !groups.slice(0, 4).every((g) => /^[0-9a-f]{1,4}$/.test(g))) return text;
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

function counterKey(kind: AttemptKind, rule: Rule, ip: string, email: string, window: number): string {
  const secret = env("SESSION_SECRET");
  if (!secret) throw new Error("SESSION_SECRET is not set");
  const mac = createHmac("sha256", secret).update("authlimit\n" + rule.value(ip, email)).digest("hex");
  return `authlimit/${kind}/${rule.name}/${mac}/${window}`;
}

/**
 * Count one attempt against every rule of `kind`, in order; the first full rule refuses and the later ones are not
 * counted. `retry_after_s` is the time to the end of that rule's window.
 */
export async function takeAttempt(
  kind: AttemptKind,
  ip: string,
  email: string,
  now: Date = new Date(),
): Promise<{ allowed: true } | { allowed: false; retry_after_s: number }> {
  const store = await portalStore();
  const seconds = Math.floor(now.getTime() / 1000);
  const who = email.trim().toLowerCase().normalize("NFC");
  const from = addressGroup(ip);
  for (const rule of ATTEMPT_RULES[kind]) {
    const window = Math.floor(seconds / rule.windowS);
    const key = counterKey(kind, rule, from, who, window);
    const refused = { allowed: false as const, retry_after_s: Math.max(1, (window + 1) * rule.windowS - seconds) };
    let counted = false;
    for (let i = 0; i < WRITE_TRIES && !counted; i++) {
      const cur = await store.getWithEtag(key);
      if (!cur) {
        counted = await store.setJSONIfNew(key, { count: 1 });
        continue;
      }
      const count = Number((cur.data as { count?: number }).count);
      if (!Number.isFinite(count) || count >= rule.max) return refused;
      counted = await store.setJSONIfMatch(key, { count: count + 1 }, cur.etag);
    }
    if (!counted) return refused;
  }
  return { allowed: true };
}
