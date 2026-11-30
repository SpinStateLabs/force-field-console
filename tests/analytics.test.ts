import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { runInNewContext } from "node:vm";

const publicDir = new URL("../public/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, publicDir), "utf8");
const pages = readdirSync(publicDir).filter((f) => f.endsWith(".html"));
const source = read("ga.js");

class El {
  children: El[] = [];
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, () => void> = {};
  textContent = "";
  src = "";
  href = "";
  type = "";
  async = false;
  constructor(public tag: string) {}
  appendChild(c: El) { this.children.push(c); return c; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener(k: string, fn: () => void) { this.listeners[k] = fn; }
  remove() { this.attrs.removed = "yes"; }
}

function run({ notice = true, search = "", hash = "", choice = null as string | null } = {}) {
  const head = new El("head");
  const body = new El("body");
  const link = new El("a");
  link.setAttribute("href", "privacy.html");
  const store: Record<string, string> = choice ? { "analytics-consent": choice } : {};
  const window: any = {};
  const context: any = {
    window,
    URL,
    URLSearchParams,
    location: { search, hash, origin: "https://example.test", pathname: "/" },
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
    document: {
      referrer: "",
      cookie: "",
      head,
      body,
      querySelector: () => (notice ? link : null),
      createElement: (t: string) => new El(t),
      addEventListener: () => {},
    },
  };
  // in a browser the window's properties are globals
  Object.defineProperty(context, "dataLayer", { get: () => window.dataLayer });
  runInNewContext(source, context);
  return { head, body, store, window };
}

const press = (body: El, label: string) =>
  body.children[0].children.find((c) => c.textContent === label)!.listeners.click();

describe("analytics", () => {
  it("does nothing until a privacy notice is linked", () => {
    const r = run({ notice: false, choice: "granted" });
    expect(r.head.children).toEqual([]);
    expect(r.body.children).toEqual([]);
  });

  it("asks first and requests nothing", () => {
    const r = run();
    expect(r.head.children).toEqual([]);
    expect(r.body.children.length).toBe(1);
    expect(r.window.dataLayer).toBeUndefined();
  });

  it("Decline is remembered and requests nothing", () => {
    const r = run();
    press(r.body, "Decline");
    expect(r.store["analytics-consent"]).toBe("denied");
    expect(r.head.children).toEqual([]);
    expect(run({ choice: "denied" }).body.children).toEqual([]);
  });

  it("Accept sets denied defaults, grants analytics storage only, then loads the tag", () => {
    const r = run();
    press(r.body, "Accept");
    expect(r.head.children.map((s) => s.src)).toEqual(["https://www.googletagmanager.com/gtag/js?id=G-F2G1NSX5S5"]);
    const calls = JSON.parse(JSON.stringify(r.window.dataLayer.map((a: ArrayLike<unknown>) => Array.from(a))));
    expect(calls[0].slice(0, 2)).toEqual(["consent", "default"]);
    expect(Object.values(calls[0][2])).toEqual(["denied", "denied", "denied", "denied"]);
    expect(calls[1]).toEqual(["consent", "update", { analytics_storage: "granted" }]);
  });

  it.each([{ search: "?session_id=cs_1" }, { search: "?code=x&utm_source=a" }, { hash: "#token=x" }])(
    "stays off on an address with more than campaign tags: %o",
    (where) => {
      const r = run({ ...where, choice: "granted" });
      expect(r.head.children).toEqual([]);
      expect(r.body.children).toEqual([]);
    },
  );

  it("runs with campaign tags", () => {
    expect(run({ search: "?utm_source=a", choice: "granted" }).head.children.length).toBe(1);
  });

  it("only the public page loads the tag", () => {
    expect(pages.filter((f) => /ga\.js/.test(read(f)))).toEqual(["index.html"]);
  });

  it("a page that turns the tag on links a privacy page naming Google Analytics", () => {
    for (const f of pages) {
      for (const m of read(f).matchAll(/<a\b[^>]*\bdata-analytics-privacy\b[^>]*>/g)) {
        const target = /href="\/?([^"#?]+)/.exec(m[0])?.[1] ?? "";
        expect(existsSync(new URL(target, publicDir)), `${f} -> ${target}`).toBe(true);
        expect(read(target), target).toContain("Google Analytics");
      }
    }
  });
});
