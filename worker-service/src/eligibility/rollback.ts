// Rollback bound and rule (ADR-0182 D6). Pure functions over the verified entries; no floor-crossing path exists.
import type { IndexEntry } from "./types";
import { refuse, pass, type Result } from "./types";

const readsAll = (e: IndexEntry, formats: string[]) => formats.every((f) => e.reads.includes(f));

/**
 * The bound of L: the smallest release_seq s such that every indexed entry from s to L reads all of L's writes.
 * null when L does not read its own writes (no bound exists; the entry is refused).
 */
export function computeBound(L: IndexEntry, entries: IndexEntry[]): number | null {
  const sorted = [...entries].sort((a, b) => a.release_seq - b.release_seq);
  let i = sorted.findIndex((e) => e.digest === L.digest);
  if (i < 0 || !readsAll(L, L.writes)) return null;
  let s = L.release_seq;
  for (i -= 1; i >= 0 && readsAll(sorted[i]!, L.writes); i--) s = sorted[i]!.release_seq;
  return s;
}

/** `elig-bound-mismatch`: the entry's rollback_bound must equal the one recomputed from the entries. */
export function checkBound(e: IndexEntry, entries: IndexEntry[]): Result<number> {
  const b = computeBound(e, entries);
  if (b === null || b !== e.rollback_bound) {
    return refuse("elig-bound-mismatch", `${e.digest} rollback_bound ${e.rollback_bound} differs from recomputed ${String(b)}`);
  }
  return pass(b);
}

/**
 * The D6 rule for moving an estate from its live image L to target T (T has passed D4). `live` is the digest read
 * from the Fly API, or "unreadable", or null for none.
 */
export function rollbackRule(T: IndexEntry, live: string | null | "unreadable", entries: IndexEntry[]): Result<null> {
  const L = live && live !== "unreadable" ? entries.find((e) => e.digest === live) : undefined;
  if (L) {
    if (T.release_seq >= L.release_seq) return pass(null);
    const b = checkBound(L, entries);
    if (!b.ok) return b;
    if (T.release_seq >= b.value) return pass(null);
    return refuse("elig-rollback-bound", `target release_seq ${T.release_seq} is below the live image's bound ${b.value}`);
  }
  // L unknown or unreadable: only the top eligible entry with nothing indexed above it (`elig-fix-forward`).
  const topEligible = Math.max(...entries.filter((e) => e.state === "eligible").map((e) => e.release_seq));
  const topIndexed = Math.max(...entries.map((e) => e.release_seq));
  if (T.release_seq === topEligible && T.release_seq >= topIndexed) return pass(null);
  return refuse("elig-rollback-live-unknown", "live image unknown or unreadable and the target is not the top entry");
}
