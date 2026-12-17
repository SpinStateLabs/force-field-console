// C-W1-12: the Console stylesheet carries the Force-Field brand tokens, and only those colours and fonts.
//
//  1. vendor/force-field-tokens.json is the byte-identical copy of docs/brand/tokens/force-field-tokens.json in the Force-Field
//     Enterprise repository (version 1.0). Its SHA-256 is pinned below and in vendor/force-field-tokens.json.sha256.
//  2. Every colour literal in public/styles.css is a colour of that file; rgb()/hsl()-style functions and CSS colour names fail.
//  3. Every token the stylesheet declares (--spin-mint ...) carries the value the token file gives it.
//  4. The named font families are the token file's sans and mono families (Space Grotesk and the old accent colours are gone).
//  5. Text meets WCAG AA 4.5:1 on the backgrounds it is drawn on (pairs listed in TEXT_PAIRS). Colours are resolved through
//     var() and color-mix(in srgb) from the token values; nothing is assumed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const TOKEN_FILE = resolve(ROOT, "vendor/force-field-tokens.json");
const PIN_FILE = resolve(ROOT, "vendor/force-field-tokens.json.sha256");
const CSS_FILE = resolve(ROOT, "public/styles.css");

// Pinned: sha256 of docs/brand/tokens/force-field-tokens.json, FFE branch claude/force-field-consolidation-2d9121.
const PINNED_SHA256 = "e966a93ab465eb0a59fcfe35a6963c7e56beb39d6eedea788b24808bb4a28b16";

const tokens = JSON.parse(readFileSync(TOKEN_FILE, "utf8")) as {
  version: string;
  color: Record<string, string>;
  font: { sans: string; mono: string };
};
const BY_HEX = new Map(Object.entries(tokens.color).map(([k, v]) => [v.toLowerCase(), k]));
const css = readFileSync(CSS_FILE, "utf8");
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

// ---------------------------------------------------------------- reading the stylesheet
function declarations(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of text.matchAll(/([\w-]+)\s*:\s*((?:[^;{}()]|\([^)]*(?:\([^)]*\)[^)]*)*\))*)(?=;|})/g)) {
    out.push([m[1], m[2].trim()]);
  }
  return out;
}
const decls = declarations(cssNoComments.replace(/@font-face\s*\{[^}]*\}/g, ""));
const COLOUR_PROP = /^(--(?!font)|color$|background|border|outline|fill$|stroke$|box-shadow$|text-shadow$|accent-color$|caret-color$)/;
const colourValues = decls.filter(([n]) => COLOUR_PROP.test(n)).map(([, v]) => v);

const NAMED = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse
chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta
darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet
deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green
greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral
lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple
mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite
navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink
plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow
yellowgreen`.split(/\s+/),
);

// ---------------------------------------------------------------- colours and contrast
type RGB = [number, number, number];
const rootVars: Record<string, string> = {};
for (const [n, v] of declarations(/:root\s*\{[^}]*\}/.exec(cssNoComments)![0].slice(6))) if (n.startsWith("--")) rootVars[n] = v;

function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function toRgb(hex: string): RGB {
  const h = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}

function resolveColour(value: string, seen: string[] = []): RGB {
  const v = value.trim();
  const ref = /^var\((--[\w-]+)\)$/.exec(v);
  if (ref) {
    if (seen.includes(ref[1]) || !(ref[1] in rootVars)) throw new Error(`unresolvable ${v}`);
    return resolveColour(rootVars[ref[1]], [...seen, ref[1]]);
  }
  if (v.startsWith("#")) return toRgb(v);
  const mix = /^color-mix\((.*)\)$/s.exec(v);
  if (mix) {
    const [space, ...parts] = splitTop(mix[1]);
    if (space.replace(/\s/g, "") !== "insrgb") throw new Error(`only srgb mixes: ${v}`);
    const weighted = parts.map((p) => {
      const m = /^(.*?)\s+(\d+(?:\.\d+)?)%$/s.exec(p);
      return { c: m ? m[1] : p, p: m ? parseFloat(m[2]) : null };
    });
    let [a, b] = weighted;
    if (a.p === null && b.p === null) a.p = b.p = 50;
    else if (a.p === null) a.p = 100 - b.p!;
    else if (b.p === null) b.p = 100 - a.p;
    const ca = resolveColour(a.c, seen);
    const cb = resolveColour(b.c, seen);
    return ca.map((x, i) => Math.round((x * a.p! + cb[i] * b.p!) / (a.p! + b.p!))) as RGB;
  }
  throw new Error(`not an opaque token colour: ${v}`);
}

function luminance(rgb: RGB): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["--bg", "--bg1", "--bg2", "--bg3"];
const tint = (c: string, base: string) => `color-mix(in srgb, var(${c}) 10%, var(${base}))`;
// [foreground, background, label]: text (or a control label) drawn on that background somewhere in public/*.html.
const TEXT_PAIRS: Array<[string, string, string]> = [
  ...["--text", "--text2", "--muted", "--teal", "--purp", "--amber", "--red"].flatMap((fg) =>
    SURFACES.map((bg): [string, string, string] => [`var(${fg})`, `var(${bg})`, `${fg} on ${bg}`]),
  ),
  ["var(--text)", "var(--purp2)", ".btn-primary label (--text on --purp2)"],
  ["var(--bg)", "var(--purp)", ".btn-primary:hover label (--bg on --purp)"],
  ["var(--teal)", tint("--teal", "--bg1"), ".chip-ok text on its tint over --bg1"],
  ["var(--amber)", tint("--amber", "--bg1"), ".chip-warn text on its tint over --bg1"],
  ["var(--red)", tint("--red", "--bg1"), ".chip-err / .error-box text on its tint over --bg1"],
  ["var(--teal)", "color-mix(in srgb, var(--teal) 8%, var(--bg1))", ".btn-secondary:hover text on its tint over --bg1"],
  ["var(--red)", "color-mix(in srgb, var(--red) 10%, var(--bg1))", ".btn-danger:hover text on its tint over --bg1"],
  ["var(--muted)", "color-mix(in srgb, var(--muted) 15%, var(--bg1))", ".chip-muted text on its tint over --bg1"],
];

// ---------------------------------------------------------------- tests
describe("vendored tokens", () => {
  it("the copy matches the pin in this test and the pin file", () => {
    const raw = readFileSync(TOKEN_FILE).toString("latin1").replace(/\r\n/g, "\n"); // a Windows checkout may convert line ends
    const sha = createHash("sha256").update(Buffer.from(raw, "latin1")).digest("hex");
    expect(sha).toBe(PINNED_SHA256);
    expect(readFileSync(PIN_FILE, "ascii").trim().split(/\s+/)).toEqual([PINNED_SHA256, "force-field-tokens.json"]);
  });

  it("is the file this test reads", () => {
    expect(tokens.version).toBe("1.0");
    expect(tokens.color["spin-mint"]).toBe("#1FDB91");
    expect(tokens.color["labs-purple"]).toBe("#8C5CF7");
    expect(tokens.color["deep-space"]).toBe("#04050C");
    expect(tokens.font).toEqual({ sans: "IBM Plex Sans", mono: "IBM Plex Mono" });
  });
});

describe("public/styles.css colours", () => {
  it("uses no colour outside the token set", () => {
    const bad: string[] = [];
    for (const v of colourValues) {
      for (const h of v.match(/#[0-9a-fA-F]{3,8}(?![\w-])/g) ?? []) if (!BY_HEX.has(h.toLowerCase())) bad.push(h);
      for (const f of v.match(/(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/gi) ?? []) bad.push(f);
      const scrubbed = v.replace(/"[^"]*"|'[^']*'|url\([^)]*\)|var\(--[\w-]+\)/g, " ").toLowerCase();
      for (const w of scrubbed.match(/(?<![\w#-])[a-z]+(?![\w(-])/g) ?? []) if (NAMED.has(w)) bad.push(w);
    }
    expect(bad).toEqual([]);
  });

  it("has every token it declares at the value the token file gives it", () => {
    const declared = decls.filter(([n]) => n.startsWith("--") && n.slice(2) in tokens.color);
    expect(declared.length).toBeGreaterThanOrEqual(3);
    for (const [n, v] of declared) expect(v.toLowerCase(), n).toBe(tokens.color[n.slice(2)].toLowerCase());
    const names = new Set(declared.map(([n]) => n.slice(2)));
    for (const needed of ["spin-mint", "labs-purple", "deep-space"]) expect(names.has(needed), needed).toBe(true);
  });

  it("maps the roles to the brand: ground deep-space, accent spin-mint, field labs-purple, warn amber, error signal-red", () => {
    expect(resolveColour("var(--bg)")).toEqual(toRgb(tokens.color["deep-space"]));
    expect(resolveColour("var(--teal)")).toEqual(toRgb(tokens.color["spin-mint"]));
    expect(resolveColour("var(--purp)")).toEqual(toRgb(tokens.color["labs-purple"]));
    expect(resolveColour("var(--amber)")).toEqual(toRgb(tokens.color["amber"]));
    expect(resolveColour("var(--red)")).toEqual(toRgb(tokens.color["signal-red"]));
  });

  it("no longer carries the retired accents", () => {
    const low = css.toLowerCase();
    for (const old of ["#00dba8", "#8b6bff", "#009e7a", "#6b4fdd", "#7c5cff", "#2ecc71", "#04050e"]) expect(low).not.toContain(old);
  });
});

describe("public/styles.css fonts", () => {
  it("names only the token sans and mono families (plus generic fallbacks)", () => {
    const families = new Set<string>();
    for (const [n, v] of decls) if (n === "font-family" || n.startsWith("--font")) for (const q of v.match(/'[^']*'|"[^"]*"/g) ?? []) families.add(q.slice(1, -1));
    for (const f of families) {
      if (["ui-monospace", "Menlo", "Consolas", "Segoe UI"].includes(f)) continue; // system fallbacks, not brand faces
      expect([tokens.font.sans, tokens.font.mono], f).toContain(f);
    }
    expect(families.has(tokens.font.sans)).toBe(true);
    expect(families.has(tokens.font.mono)).toBe(true);
  });

  it("has no Space Grotesk", () => {
    expect(css).not.toMatch(/space[ -]grotesk/i);
  });
});

describe("contrast (WCAG AA 4.5:1 for text)", () => {
  it("meets 4.5:1 for every listed foreground/background pair", () => {
    const low: string[] = [];
    for (const [fg, bg, label] of TEXT_PAIRS) {
      const ratio = contrast(resolveColour(fg), resolveColour(bg));
      if (ratio < 4.5) low.push(`${label}: ${ratio.toFixed(2)}`);
    }
    expect(low).toEqual([]);
    expect(TEXT_PAIRS.length).toBeGreaterThanOrEqual(30);
  });
});

describe("the test catches a hand edit", () => {
  it("finds a stray hex, a colour function and a colour name", () => {
    const sample = ["#2450c8", "rgba(0,0,0,.5)", "1px solid white"];
    const hex = sample.flatMap((v) => (v.match(/#[0-9a-fA-F]{3,8}(?![\w-])/g) ?? []).filter((h) => !BY_HEX.has(h.toLowerCase())));
    const fn = sample.flatMap((v) => v.match(/(?<![\w-])(?:rgba?|hsla?)\(/gi) ?? []);
    const named = sample.flatMap((v) => (v.toLowerCase().match(/(?<![\w#-])[a-z]+(?![\w(-])/g) ?? []).filter((w) => NAMED.has(w)));
    expect([hex, fn, named]).toEqual([["#2450c8"], ["rgba("], ["white"]]);
  });

  it("contrast of known pairs", () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 0);
    expect(contrast(toRgb(tokens.color["signal-red"]), toRgb(tokens.color["light-ground"]))).toBeLessThan(4.5);
  });
});
