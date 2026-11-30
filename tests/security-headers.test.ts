import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const all = toml.split("[[headers]]").slice(1).filter((b) => /^\s*for = "\/\*"$/m.test(b));
const value = (name: string) => new RegExp(`^\\s*${name} = "([^"]*)"$`, "m").exec(all[0] ?? "")?.[1];
const publicDir = new URL("../public/", import.meta.url);

describe("headers on every page", () => {
  it("there is one rule for all paths with the five headers", () => {
    expect(all.length).toBe(1);
    expect(value("X-Frame-Options")).toBe("DENY");
    expect(value("X-Content-Type-Options")).toBe("nosniff");
    expect(value("Referrer-Policy")).toBe("no-referrer");
    expect(value("Permissions-Policy")).toContain("camera=()");
  });

  const directives = (policy: string) => Object.fromEntries(policy.split(";").map((d) => d.trim().split(/ (.*)/s)));
  const pages = readdirSync(publicDir).filter((f) => f.endsWith(".html"));
  const metaPolicy = (f: string) => {
    const html = readFileSync(new URL(f, publicDir), "utf8");
    const found = [...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g)];
    expect(found.length, f).toBe(1);
    // a meta policy covers only what follows it
    expect(html.slice(0, found[0].index), f).not.toMatch(/<(script|link|style|img)\b/i);
    return found[0][1];
  };

  it("one content policy header, for every path, with no loading directive", () => {
    expect(toml.match(/Content-Security-Policy =/g)?.length).toBe(1);
    const csp = directives(value("Content-Security-Policy") ?? "");
    expect(csp["frame-ancestors"]).toBe("'none'");
    expect(csp["object-src"]).toBe("'none'");
    expect(csp["base-uri"]).toBe("'none'");
    expect(csp["form-action"]).toBe("'self'");
    // a loading directive here would also bind the public page, which needs wider ones
    expect(Object.keys(csp).sort()).toEqual(["base-uri", "form-action", "frame-ancestors", "object-src"]);
  });

  it("every page but the public one loads only from this site and the font hosts", () => {
    for (const f of pages.filter((f) => f !== "index.html")) {
      const policy = metaPolicy(f);
      const csp = directives(policy);
      expect(csp["default-src"], f).toBe("'self'");
      expect(csp["script-src"], f).toBe("'self'");
      expect(csp["connect-src"], f).toBe("'self'");
      expect(csp["img-src"], f).toBe("'self' data:");
      expect(csp["object-src"], f).toBe("'none'");
      expect(policy, f).not.toMatch(/unsafe|\*|google-analytics|googletagmanager/);
    }
  });

  it("the public page adds Google Analytics hosts and nothing else", () => {
    const csp = directives(metaPolicy("index.html"));
    const ga = "https://*.google-analytics.com";
    const gtm = "https://*.googletagmanager.com";
    expect(csp["default-src"]).toBe("'self'");
    expect(csp["script-src"]).toBe(`'self' ${gtm}`);
    expect(csp["connect-src"]).toBe(`'self' ${ga} https://*.analytics.google.com ${gtm}`);
    expect(csp["img-src"]).toBe(`'self' data: ${ga} ${gtm}`);
    expect(csp["object-src"]).toBe("'none'");
    expect(metaPolicy("index.html")).not.toMatch(/unsafe/);
  });

  // the pages stay within the policy
  it("the pages use only what the policy lists", () => {
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const f of pages) {
      const html = readFileSync(new URL(f, publicDir), "utf8");
      expect(html, f).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(html, f).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
      for (const m of html.matchAll(/<(?:script|img|iframe)[^>]*\bsrc="(https?:[^"]*)"/gi)) expect(m[1], f).toBeUndefined();
      for (const m of html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="(https?:\/\/[^/"]+)/gi)) expect(m[1], f).toBe("https://fonts.googleapis.com");
    }
  });
});
