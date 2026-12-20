// Test helpers for the Force-Field Console test suite.
// MemStore is an in-memory stand-in for Netlify Blobs implementing the shared KV contract.

import { setStoreForTesting, type KV } from "../src/lib/store";
import { queueEstate, saveEstate, type Estate } from "../src/lib/estates";
import { estateOrigin } from "../src/lib/fly";
import type { User } from "../src/lib/users";

class RawText {
  constructor(readonly bytes: Uint8Array) {}
  get text(): string {
    return new TextDecoder("utf-8").decode(this.bytes);
  }
}

export class MemStore implements KV {
  private map = new Map<string, unknown>();
  private etags = new Map<string, number>();
  private clock = 0;
  private touch(key: string): void {
    this.etags.set(key, ++this.clock);
  }

  /** Seed a blob whose bytes are not (valid) JSON: `get` with type "json" throws on it, type "text" decodes it, "arrayBuffer" returns the bytes. */
  setRaw(key: string, bytes: string | Uint8Array): void {
    this.map.set(key, new RawText(typeof bytes === "string" ? new TextEncoder().encode(bytes) : Uint8Array.from(bytes)));
    this.touch(key);
  }

  async get(key: string, opts?: { type?: "json" | "text" | "arrayBuffer" }): Promise<any> {
    if (!this.map.has(key)) return null;
    const v = this.map.get(key);
    if (opts?.type === "arrayBuffer") {
      // The stored bytes: raw ones as seeded, a structured value as the UTF-8 of JSON.stringify (what the real setJSON writes).
      const b = v instanceof RawText ? v.bytes : new TextEncoder().encode(JSON.stringify(v));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    }
    if (v instanceof RawText) return opts?.type === "text" ? v.text : JSON.parse(v.text);
    if (opts?.type === "text") return JSON.stringify(v);
    // Deep-cloned JSON so callers can never mutate stored state by reference.
    return structuredClone(this.map.get(key));
  }

  async setJSON(key: string, value: any): Promise<void> {
    // Store a structured clone so later mutation of the caller's object has no effect.
    this.map.set(key, structuredClone(value));
    this.touch(key);
  }

  async setJSONIfNew(key: string, value: any): Promise<boolean> {
    if (this.map.has(key)) return false;
    this.map.set(key, structuredClone(value));
    this.touch(key);
    return true;
  }

  async getWithEtag(key: string): Promise<{ data: any; etag: string } | null> {
    if (!this.map.has(key)) return null;
    // The real store reads the data as JSON and throws on a non-JSON blob.
    if (this.map.get(key) instanceof RawText) throw new SyntaxError("blob is not JSON");
    return { data: structuredClone(this.map.get(key)), etag: String(this.etags.get(key)) };
  }

  async setJSONIfMatch(key: string, value: any, etag: string): Promise<boolean> {
    if (!this.map.has(key) || String(this.etags.get(key)) !== etag) return false;
    this.map.set(key, structuredClone(value));
    this.touch(key);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
    this.etags.delete(key);
  }

  async list(opts?: { prefix?: string }): Promise<{ blobs: { key: string }[] }> {
    const prefix = opts?.prefix ?? "";
    const blobs = [...this.map.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((key) => ({ key }));
    return { blobs };
  }
}

// Installs a fresh in-memory store and a deterministic session secret.
// Returns the store so tests can inspect raw blobs.
export function freshStore(): MemStore {
  const store = new MemStore();
  setStoreForTesting(store);
  process.env.SESSION_SECRET = "test-secret-0123456789";
  return store;
}

/**
 * Give `user` a ready dedicated estate (the only thing the gateway routes to: no shared route exists, C-W0-15).
 * The gateway derives the estate secret from ESTATE_SECRET_MASTER, which the calling test sets.
 */
export async function readyEstate(user: User): Promise<Estate> {
  const e = await queueEstate(user);
  e.status = "ready";
  e.step = "done";
  e.url = estateOrigin(e.app);
  await saveEstate(e);
  return e;
}

/** Headers for a state-changing request made with a session cookie "__Host-ff_session=<id>": the cookie plus its CSRF token. */
export async function csrfHeaders(cookie: string): Promise<Record<string, string>> {
  const { csrfFor } = await import("../src/lib/session");
  const sid = cookie.slice(cookie.indexOf("=") + 1);
  return { cookie, "x-csrf-token": (await csrfFor(sid)) ?? "" };
}
