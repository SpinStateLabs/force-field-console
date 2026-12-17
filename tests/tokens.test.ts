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
const declsOf = (text: string) => declarations(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@font-face\s*\{[^}]*\}/g, ""));
const decls = declsOf(css);
// Every declaration value, whatever the property is called (scrollbar-color, text-decoration-color ...), except font stacks.
const isFontDecl = ([n]: [string, string]) => n === "font-family" || n === "font" || n.startsWith("--font");
const colourValuesOf = (ds: Array<[string, string]>) => ds.filter((d) => !isFontDecl(d)).map(([, v]) => v);
const colourValues = colourValuesOf(decls);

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

// The real off-token check, used by the test on styles.css and by the negative controls below.
function offTokenColours(values: string[]): string[] {
  const bad: string[] = [];
  for (const v of values) {
    for (const h of v.match(/#[0-9a-fA-F]{3,8}(?![\w-])/g) ?? []) if (!BY_HEX.has(h.toLowerCase())) bad.push(h);
    for (const f of v.match(/(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/gi) ?? []) bad.push(f);
    const scrubbed = v.replace(/"[^"]*"|'[^']*'|url\([^)]*\)|var\(--[\w-]+\)/g, " ").toLowerCase();
    for (const w of scrubbed.match(/(?<![\w#-])[a-z]+(?![\w(-])/g) ?? []) if (NAMED.has(w)) bad.push(w);
  }
  return bad;
}


// ---------------------------------------------------------------- colours and contrast
type RGB = number[];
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
    return ca.map((x, i) => (x * a.p! + cb[i] * b.p!) / (a.p! + b.p!)); // unrounded, as a browser mixes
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
const mixOver = (c: string, pct: number, base: string) => `color-mix(in srgb, var(${c}) ${pct}%, var(${base}))`;
// [foreground, background, label]: text (or a control label) drawn on that background somewhere in public/*.html.
const TEXT_PAIRS: Array<[string, string, string]> = [
  ...["--text", "--text2", "--muted", "--teal", "--purp", "--amber", "--red"].flatMap((fg) =>
    SURFACES.map((bg): [string, string, string] => [`var(${fg})`, `var(${bg})`, `${fg} on ${bg}`]),
  ),
  ["var(--text)", "var(--purp2)", ".btn-primary label (--text on --purp2)"],
  ["var(--bg)", "var(--purp)", ".btn-primary:hover label (--bg on --purp)"],
  // tinted fills (chips, error box, button hovers) over every surface they can sit on
  ...SURFACES.flatMap((base): Array<[string, string, string]> => [
    ["var(--teal)", mixOver("--teal", 10, base), `.chip-ok on its tint over ${base}`],
    ["var(--amber)", mixOver("--amber", 10, base), `.chip-warn on its tint over ${base}`],
    ["var(--red)", mixOver("--red", 10, base), `.chip-err / .btn-danger:hover on its tint over ${base}`],
    ["var(--red)", mixOver("--red", 8, base), `.error-box on its tint over ${base}`],
    ["var(--teal)", mixOver("--teal", 8, base), `.btn-secondary:hover on its tint over ${base}`],
    ["var(--muted)", mixOver("--muted", 15, base), `.chip-muted on its tint over ${base}`],
  ]),
];
// WCAG 1.4.11: the boundary of an input or chip against the surfaces around and inside it, 3:1.
const NON_TEXT_PAIRS: Array<[string, string, string]> = SURFACES.map((bg) => ["var(--ctl)", `var(${bg})`, `--ctl boundary on ${bg}`]);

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
    const bad = offTokenColours(colourValues);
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
    expect(TEXT_PAIRS.length).toBe(54);
  });

  it("the tightest text pair keeps a margin of at least 0.1 over 4.5", () => {
    const min = Math.min(...TEXT_PAIRS.map(([fg, bg]) => contrast(resolveColour(fg), resolveColour(bg))));
    expect(min).toBeGreaterThanOrEqual(4.6);
  });

  it("meets 3:1 for control boundaries (WCAG 1.4.11)", () => {
    const low = NON_TEXT_PAIRS.map(([fg, bg, label]) => [label, contrast(resolveColour(fg), resolveColour(bg))] as const).filter(([, r]) => r < 3);
    expect(low).toEqual([]);
  });

  it("inputs and chips draw their boundary with --ctl", () => {
    const rule = (sel: string) => new RegExp(`${sel}\\s*\\{[^}]*border:\\s*1px solid var\\(--ctl\\)`);
    expect(css).toMatch(rule('input\\[type="text"\\]'));
    expect(css).toMatch(rule("\\.chip"));
  });
});

describe("the test catches a hand edit", () => {
  // Inject off-token values into the REAL stylesheet text and run it through the same helpers the real checks use.
  const injected = (decl: string) => offTokenColours(colourValuesOf(declsOf(`${css}\n.x{${decl}}`)));
  const clean = offTokenColours(colourValues);

  it("the real stylesheet is clean, so a finding below comes from the injection", () => {
    expect(clean).toEqual([]);
  });

  it.each([
    ["scrollbar-color: #123456 red", ["#123456", "red"]],
    ["border: 1px solid rgba(0, 0, 0, 0.5)", ["rgba("]],
    ["color: white", ["white"]],
    ["text-decoration-color: #2450C8", ["#2450C8"]],
    ["--my-grey: hsl(0 0% 50%)", ["hsl("]],
  ])("finds %s", (decl, expected) => {
    expect(injected(decl)).toEqual(expected);
  });

  it("does not flag an injected token colour", () => {
    expect(injected("scrollbar-color: #1FDB91 var(--bg)")).toEqual([]);
  });

  it("a changed surface fails the contrast and boundary checks", () => {
    const saved = rootVars["--bg3"];
    rootVars["--bg3"] = "var(--muted-slate-light)";
    try {
      const textLow = TEXT_PAIRS.filter(([fg, bg]) => contrast(resolveColour(fg), resolveColour(bg)) < 4.5);
      expect(textLow.length).toBeGreaterThan(0);
    } finally {
      rootVars["--bg3"] = saved;
    }
  });

  it("contrast of known pairs", () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 0);
    expect(contrast(toRgb(tokens.color["signal-red"]), toRgb(tokens.color["light-ground"]))).toBeLessThan(4.5);
  });
});
