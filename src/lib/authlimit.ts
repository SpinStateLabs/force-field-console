// Force-Field Console — attempt limits for login and registration.
//
// Fixed windows in the portal blob store, one counter per rule per window, incremented with the store's conditional
// writes. A counter that cannot be written after a few tries refuses the attempt (fail closed); a store that cannot be
// read throws, so the request fails rather than passing unlimited. Counter keys hold an HMAC of the address or e-mail
// under SESSION_SECRET, never the value. Pre-login attempts also count against one global cap (PRELOGIN_GLOBAL_CAP, required). Counter records are not deleted (a few bytes per window used).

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

export const PRELOGIN_CAP_VAR = "PRELOGIN_GLOBAL_CAP";
/** Same fixed window as every other rule. */
export const PRELOGIN_CAP_WINDOW_S = 900;
/** The attempt kinds made BEFORE a session exists; each also counts once against the global pre-login cap. (`locked_event` is internal, not an entry point.) */
const PRELOGIN_KINDS: ReadonlySet<AttemptKind> = new Set<AttemptKind>(["login", "register", "claim", "oidc_start"]);

/**
 * The global pre-login cap: attempts allowed per PRELOGIN_CAP_WINDOW_S across ALL sources and all pre-login kinds.
 * REQUIRED config with NO built-in default: ASCII digits, canonical (no sign, no space, no leading zero), 1 to 999999999
 * (nine digits at most, so it is an exact integer). Anything else (unset, empty, zero, negative, fractional, text) is
 * null and every pre-login entry point refuses (fail closed; see `takeAttempt`).
 */
export function preloginGlobalCap(): number | null {
  const raw = env(PRELOGIN_CAP_VAR);
  return raw !== undefined && /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : null;
}

/**
 * One counted attempt against `key`: "ok", "full" (the counter is at its limit), or "contended" (not written after a few
 * tries). `add` is what one write adds (1 for an attempt; 1 plus the instance's pending admissions for the global counter).
 */
async function count(store: Awaited<ReturnType<typeof portalStore>>, key: string, max: number, add = 1): Promise<"ok" | "full" | "contended"> {
  for (let i = 0; i < WRITE_TRIES; i++) {
    const cur = await store.getWithEtag(key);
    if (!cur) {
      if (await store.setJSONIfNew(key, { count: add })) return "ok";
      continue;
    }
    const n = Number((cur.data as { count?: number }).count);
    if (!Number.isFinite(n) || n >= max) return "full";
    if (await store.setJSONIfMatch(key, { count: n + add }, cur.etag)) return "ok";
  }
  return "contended";
}

/**
 * ALERT lines that can be hit by every request are limited to one per ALERT_EVERY_MS per instance (module-level state);
 * the line carries the number of events since the previous line (including this one). Uses the caller's `now`.
 */
const ALERT_EVERY_MS = 60_000;
const alertState = new Map<string, { last: number | null; n: number }>();
function limitedAlert(name: string, detail: string, now: Date): void {
  const st = alertState.get(name) ?? { last: null, n: 0 };
  st.n++;
  alertState.set(name, st);
  const t = now.getTime();
  if (st.last !== null && t - st.last >= 0 && t - st.last < ALERT_EVERY_MS) return;
  console.error("ALERT " + name, detail, "count=" + st.n);
  st.last = t;
  st.n = 0;
}
/** Same limiter for other entry points (claim.mts uses it for the unset pending lifetime). */
export function limitedAlertLine(name: string, detail: string, now: Date = new Date()): void { limitedAlert(name, detail, now); }

/**
 * Per-instance state for GLOBAL pre-login admissions made while the shared counter could not be written (contention), for
 * the window `window`. `admitted` is the budget used (never above the cap); `pending` is the part not yet added to the
 * shared counter (added with the next successful global write in the same window; dropped when the window ends).
 */
const contention = { window: -1, admitted: 0, pending: 0 };
/** Contended, uncounted admissions made by this instance in the last window it served (the `contended_admitted` metric). */
export function contendedAdmitted(): number { return contention.admitted; }
/** Test hook: forget the alert rate-limit state and the per-instance contention state. */
export function _resetAlertState(): void { alertState.clear(); contention.window = -1; contention.admitted = 0; contention.pending = 0; }

export type AttemptResult =
  | { allowed: true }
  | { allowed: false; retry_after_s: number; reason?: "prelogin_cap_unset" };

/**
 * Count one attempt against every rule of `kind`, in order; the first full rule refuses and the later ones are not
 * counted. `retry_after_s` is the time to the end of that rule's window.
 * A pre-login kind (login, register, claim, oidc_start) that passes every per-source rule is then counted against the
 * GLOBAL pre-login cap (one counter for all sources); an attempt refused by a per-source rule does not spend it. If that cap is not configured (`reason: "prelogin_cap_unset"`) the attempt is refused and an ALERT
 * line is logged: the caller answers 503, not 429.
 */
export async function takeAttempt(
  kind: AttemptKind,
  ip: string,
  email: string,
  now: Date = new Date(),
): Promise<AttemptResult> {
  const store = await portalStore();
  const seconds = Math.floor(now.getTime() / 1000);
  const prelogin = PRELOGIN_KINDS.has(kind);
  const cap = prelogin ? preloginGlobalCap() : null;
  if (prelogin && cap === null) {
    limitedAlert("prelogin_global_cap_unset", PRELOGIN_CAP_VAR + " is missing or invalid; pre-login attempts are refused", now);
    return { allowed: false, retry_after_s: 0, reason: "prelogin_cap_unset" };
  }
  const who = email.trim().toLowerCase().normalize("NFC");
  const from = addressGroup(ip);
  for (const rule of ATTEMPT_RULES[kind]) {
    const window = Math.floor(seconds / rule.windowS);
    const key = counterKey(kind, rule, from, who, window);
    if ((await count(store, key, rule.max)) !== "ok") return { allowed: false, retry_after_s: Math.max(1, (window + 1) * rule.windowS - seconds) };
  }
  // The global counter is taken LAST: an attempt a per-source rule already refused never spends the shared budget, so one
  // source past its own limit cannot exhaust the cap for everyone else.
  if (prelogin && cap !== null) {
    const window = Math.floor(seconds / PRELOGIN_CAP_WINDOW_S);
    const retry = Math.max(1, (window + 1) * PRELOGIN_CAP_WINDOW_S - seconds);
    // The state only moves FORWARD: a request whose `now` is in an earlier window (it finished its per-source reads after a
    // later window began) must not reset the newer window's budget (PR 74 re-review O1 / red-team F1). A past window's
    // pending is dropped when the window advances.
    if (window > contention.window) { contention.window = window; contention.admitted = 0; contention.pending = 0; }
    // The pending admissions are TAKEN before the write (no await in between), so concurrent writes of one instance never
    // carry the same pending twice (red-team F2); a write that does not land gives them back to its window.
    const flush = contention.window === window ? contention.pending : 0;
    contention.pending -= flush;
    let g: "ok" | "full" | "contended" = "contended";
    try {
      g = await count(store, `authlimit/prelogin_global/${window}`, cap, 1 + flush);
    } finally {
      // a write that did not land (including one that threw, e.g. StorageWriteError) gives the pending back to its window.
      // A write that threw may still have landed (store.ts: nothing may be assumed about the record): the pending is then
      // counted twice by the next write. Accepted on purpose: it over-counts, so the cap only gets stricter (fail closed),
      // where dropping the pending could under-count and weaken it.
      if (g !== "ok" && contention.window === window) contention.pending += flush;
    }
    if (g === "full") return { allowed: false, retry_after_s: retry };
    if (g === "contended") {
      // Contention (F2; R1 red-team): the shared counter could not be written after its tries. Each instance admits at most
      // `cap` such attempts per window (the per-source rules above already passed and stay hard); past that, refuse as over-cap.
      // A late request from an earlier window draws on the current window's budget, so the bound per window still holds.
      if (contention.admitted >= cap) {
        limitedAlert("prelogin_global_cap_contention", "global counter not writable; attempt refused (instance budget spent) contended_admitted=" + contention.admitted, now);
        return { allowed: false, retry_after_s: retry };
      }
      contention.admitted++;
      contention.pending++;
      limitedAlert("prelogin_global_cap_contention", "global counter not writable; attempt admitted (per-source limits applied) contended_admitted=" + contention.admitted, now);
    }
  }
  return { allowed: true };
}
