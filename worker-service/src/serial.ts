// One effect-running loop at a time in this process. The lifetime reconciler (lifetime/reconcile.ts) and the expiry
// sweeper (expiry.ts) both take this for a whole sweep, so neither can act on an estate while the other has effects
// out on it. The lease (ADR-0165 D5d) is what keeps a second process from acting; this is only for the two loops here.

export class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `fn` after everything queued before it has settled. A failure does not block the next caller. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}

/** The instance both loops use unless one is injected. */
export const sweepSerial = new Serial();
