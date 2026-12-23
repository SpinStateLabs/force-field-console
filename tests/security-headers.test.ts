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

  it("the content policy", () => {
    const csp = Object.fromEntries((value("Content-Security-Policy") ?? "").split(";").map((d) => d.trim().split(/ (.*)/s)));
    expect(csp["default-src"]).toBe("'self'");
    expect(csp["script-src"]).toBe("'self'");
    expect(csp["connect-src"]).toBe("'self'");
    expect(csp["frame-ancestors"]).toBe("'none'");
    expect(csp["object-src"]).toBe("'none'");
    expect(value("Content-Security-Policy")).not.toMatch(/unsafe|\*/);
  });

  it("fonts come from this site only", () => {
    expect(toml).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(toml).toContain("style-src 'self';");
    expect(toml).toContain("font-src 'self';");
    const css = readFileSync(new URL("styles.css", publicDir), "utf8");
    expect(css).not.toMatch(/@import|url\(\s*['"]?(https?:)?\/\//);
    const files = [...css.matchAll(/url\('(fonts\/[^']+\.woff2)'\)/g)].map((m) => m[1]);
    expect(files.length).toBe(3); // IBM Plex Mono 400/500/600; Space Grotesk retired by C-W1-12 (IBM Plex Sans is not vendored yet)
    for (const f of files) expect(readFileSync(new URL(f, publicDir)).subarray(0, 4).toString("latin1"), f).toBe("wOF2");
  });

  // Netlify's built-in 404 page carries an inline <style> that this policy blocks (C-W0-26, B21); a 404.html of our own replaces it.
  it("has its own 404 page, with root-relative links so it renders at any path", () => {
    const html = readFileSync(new URL("404.html", publicDir), "utf8");
    expect(html).toContain('<link rel="stylesheet" href="/styles.css">');
    expect(html).not.toMatch(/(?:href|src)="(?!\/|https?:|mailto:|#)/i);
  });

  // the pages stay within the policy
  it("the pages use only what the policy lists", () => {
    const pages = readdirSync(publicDir).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const f of pages) {
      const html = readFileSync(new URL(f, publicDir), "utf8");
      expect(html, f).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(html, f).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
      for (const m of html.matchAll(/<(?:script|img|iframe)[^>]*\bsrc="(https?:[^"]*)"/gi)) expect(m[1], f).toBeUndefined();
      expect(html, f).not.toMatch(/<link[^>]*href="(https?:)?\/\/[^"]*fonts/i);
      for (const m of html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="((?:https?:)?\/\/[^"]*)"/gi)) expect(m[1], f).toBeUndefined();
    }
  });
});
