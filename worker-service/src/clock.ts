// The worker's lease clock (ADR-0165 D5d "Clocks"). It must keep counting while the kernel is suspended, so it is not
// CLOCK_MONOTONIC (which stops in suspend) and never a wall clock. On Linux, /proc/uptime's first field is derived from
// CLOCK_BOOTTIME, which counts suspend: general knowledge, MEDIUM; C-W4-16 check (n) verifies it on the real guest.
// Lease times are only ever compared with other readings of this same clock on this machine; nothing here is compared
// with another machine's time or with Date.

import { readFileSync } from "node:fs";

export interface Clock { /** Seconds since an arbitrary start; never goes back; counts suspend. */ nowS(): number }

export function bootClock(path: string = "/proc/uptime"): Clock {
  const read = (): number => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new Error("no suspend-counting clock on this platform (/proc/uptime unreadable): refusing");
    }
    const n = Number(text.trim().split(/\s+/)[0]);
    if (!Number.isFinite(n) || n < 0) throw new Error("/proc/uptime is not a number: refusing");
    return n;
  };
  read(); // fail at construction, not at the first lease check
  return { nowS: read };
}
