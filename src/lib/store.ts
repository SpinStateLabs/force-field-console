// Force-Field Console — storage + environment access.
//
// A minimal KV abstraction over Netlify Blobs so tests can swap in an
// in-memory store via setStoreForTesting(). The KV surface is deliberately
// restricted to the store methods this codebase uses:
//   get(key, {type}), setJSON(key, value), delete(key), list({prefix}).

export type KV = {
  get(key: string, opts?: { type?: "json" | "text" | "arrayBuffer" }): Promise<any>;
  setJSON(key: string, value: any): Promise<void>;
  /**
   * Create-only write (the store's own compare-and-set, `onlyIfNew` in
   * @netlify/blobs >= 10): true when the key was written, false when it
   * already existed — the caller then knows another writer got there first.
   */
  setJSONIfNew(key: string, value: any): Promise<boolean>;
  /** Read a JSON value together with its etag (null when the key is absent). */
  getWithEtag(key: string): Promise<{ data: any; etag: string } | null>;
  /**
   * Conditional write (the store's `onlyIfMatch`): true when the key still had
   * `etag` and was overwritten, false when another writer changed it first.
   */
  setJSONIfMatch(key: string, value: any, etag: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(opts?: { prefix?: string }): Promise<{ blobs: { key: string }[] }>;
};

/** A conditional write that storage did not confirm. Nothing may be assumed about the record. */
export class StorageWriteError extends Error {}

/** What the requests of ONE conditional write were answered. */
type Answers = { sent: number; last?: number };

function isConditional(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return headers.has("if-match") || headers.has("if-none-match");
}

/** `fetch`, noting the status of every conditional request. It returns what it got: the library keeps its retries. */
function noting(answers: Answers): typeof fetch {
  return async (input, init) => {
    const conditional = isConditional(input, init);
    if (conditional) {
      answers.sent++;
      answers.last = undefined;
    }
    const response = await globalThis.fetch(input, init);
    if (conditional) answers.last = response.status;
    return response;
  };
}

type Writer = { setJSON(key: string, value: any, options: any): Promise<{ modified: boolean }> };
type Reader = { get(key: string, options: any): Promise<any> };

/**
 * One conditional write, believed only on a confirmed answer: a 2xx is written (true), a 412 is refused (false), and
 * ANYTHING else throws. The library itself reports every status but 412 as written.
 * When it retried and then got 412, the first try may have been the one that wrote: a record carrying our own token
 * (locks, checkout claims) is read back and counts; any other value stays false.
 */
async function confirmedWrite(open: (fetcher?: typeof fetch) => Writer & Reader, key: string, value: any, options: object): Promise<boolean> {
  const answers: Answers = { sent: 0 };
  const result = await open(noting(answers)).setJSON(key, value, options);
  const status = answers.last;
  if (status !== undefined && status >= 200 && status < 300 && result.modified) return true;
  if (status === 412) {
    if (answers.sent < 2 || typeof value?.token !== "string") return false;
    const stored = await open().get(key, { type: "json" });
    return stored?.token === value.token;
  }
  console.error("ALERT storage_write_unconfirmed", JSON.stringify({ key: "storage_write_unconfirmed", status: status ?? null }));
  throw new StorageWriteError("storage did not confirm a write (status " + (status ?? "none") + ")");
}

let testStore: KV | null = null;

/** Install (or clear, with null) a substitute store for tests. */
export function setStoreForTesting(s: KV | null): void {
  testStore = s;
}

/**
 * Read an environment variable. Prefers the Netlify runtime global
 * (Netlify.env.get) and falls back to process.env so tests and plain
 * Node tooling work unchanged.
 */
export function env(name: string): string | undefined {
  return (globalThis as any).Netlify?.env?.get?.(name) ?? process.env[name];
}

/**
 * The deploy context of the running code ("production", "deploy-preview",
 * "branch-deploy", "dev"). Netlify does NOT expose the build-time CONTEXT
 * variable to functions at runtime (only URL, SITE_NAME and SITE_ID:
 * docs.netlify.com/build/functions/environment-variables), so up to v0.2.1
 * production silently used a deploy-scoped store and every deploy started
 * with an empty one (found 2026-10-04: site store 0 keys, live deploy store 3).
 * The runtime source is the invocation's context, Netlify.context.deploy.context;
 * CONTEXT stays as the fallback for tests and local tooling.
 */
export function deployContext(): string | undefined {
  const ctx = (globalThis as any).Netlify?.context?.deploy?.context;
  return typeof ctx === "string" && ctx !== "" ? ctx : env("CONTEXT");
}

/** "site": the site-wide store (production deploys); "deploy": a deploy-scoped one (everything else). */
export function storeScope(): "site" | "deploy" {
  return deployContext() === "production" ? "site" : "deploy";
}

/**
 * The console's blob store (the store keeps its original name, "portal":
 * renaming it would orphan every record).
 * - testStore when installed (unit tests);
 * - the site-wide "portal" store in the production deploy context;
 * - a deploy-scoped "portal" store elsewhere (previews / branch deploys),
 *   so non-production deploys never touch production data.
 * @netlify/blobs is lazily imported so importing this module never requires
 * the Netlify runtime.
 */
export async function portalStore(): Promise<KV> {
  if (testStore) return testStore;
  const { getStore, getDeployStore } = await import("@netlify/blobs");
  // STRONG consistency: reads go to the origin, never a stale edge copy. The
  // default ("eventual") let a registration's own follow-up read miss the user
  // for ~13 s in production (measured 2026-09-14), and would let the estate
  // worker read a record older than the one it just saved. Latency is the price.
  const scope = storeScope();
  const open = (fetcher?: typeof fetch) => {
    const options = { name: "portal", consistency: "strong" as const, ...(fetcher ? { fetch: fetcher } : {}) };
    return scope === "site" ? getStore(options) : getDeployStore(options);
  };
  const store = open();
  return {
    get: (key, opts) => store.get(key, opts as any),
    setJSON: async (key, value) => {
      await store.setJSON(key, value);
    },
    setJSONIfNew: (key, value) => confirmedWrite(open, key, value, { onlyIfNew: true }),
    getWithEtag: async (key) => {
      const r = await store.getWithMetadata(key, { type: "json" });
      if (!r) return null;
      // A value without an etag must never read as "absent": callers would then try a
      // create-only write that fails forever. Fail loudly instead.
      if (!r.etag) throw new Error(`blob store returned "${key}" without an etag; conditional writes are unavailable`);
      return { data: r.data, etag: r.etag };
    },
    setJSONIfMatch: (key, value, etag) => confirmedWrite(open, key, value, { onlyIfMatch: etag }),
    delete: (key) => store.delete(key),
    list: (opts) => store.list(opts),
  };
}
