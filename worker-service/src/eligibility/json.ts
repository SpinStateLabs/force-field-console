// Strict JSON for signed records (ADR-0182 D1). JSON.parse keeps the last of two equal keys, so a duplicate would pass
// unseen; this parser refuses it. It also reports numbers outside the integers 0..2^53-1 and lone surrogates (I-JSON),
// and `canonical` writes RFC 8785 bytes for the value shapes these records use (no fractions, no exponents).

export class JsonDupKey extends Error {}
export class JsonSyntax extends Error {}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

/** Parse `text` strictly. Throws JsonDupKey on a repeated key in one object, JsonSyntax on anything else not JSON. */
export function parseStrict(text: string): Json {
  let i = 0;
  const fail = (what: string): never => { throw new JsonSyntax(`${what} at ${i}`); };
  const ws = () => { while (i < text.length && WS.has(text.charCodeAt(i))) i++; };
  const value = (depth: number): Json => {
    if (depth > 64) fail("nesting too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const out: Record<string, Json> = Object.create(null);
      ws();
      if (text[i] === "}") { i++; return out; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("expected key");
        const k = string();
        if (Object.prototype.hasOwnProperty.call(out, k)) throw new JsonDupKey(`duplicate key ${JSON.stringify(k)}`);
        ws();
        if (text[i++] !== ":") fail("expected colon");
        out[k] = value(depth + 1);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return out; }
        fail("expected , or }");
      }
    }
    if (c === "[") {
      i++;
      const out: Json[] = [];
      ws();
      if (text[i] === "]") { i++; return out; }
      for (;;) {
        out.push(value(depth + 1));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return out; }
        fail("expected , or ]");
      }
    }
    if (c === '"') return string();
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("null", i)) { i += 4; return null; }
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!m) return fail("unexpected token");
    i += m[0].length;
    return Number(m[0]);
  };
  const string = (): string => {
    const m = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(i));
    if (!m) return fail("bad string");
    i += m[0].length;
    const s = JSON.parse(m[0]) as string;
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)) fail("lone surrogate");
    return s;
  };
  const v = value(0);
  ws();
  if (i !== text.length) fail("trailing data");
  return v;
}

/** True when every number in `v` is an integer in 0..2^53-1 (ADR-0182 D1, `elig-seq-range`). */
export function integersInRange(v: Json): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0;
  if (Array.isArray(v)) return v.every(integersInRange);
  if (v && typeof v === "object") return Object.values(v).every(integersInRange);
  return true;
}

/** RFC 8785 serialization for values whose numbers are safe non-negative integers. */
export function canonical(v: Json): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new JsonSyntax("non-integer number has no canonical form here");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const keys = Object.keys(v).sort(); // UTF-16 code unit order, as RFC 8785 3.2.3 requires
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k]!)}`).join(",")}}`;
}

/** Decode UTF-8 strictly (an invalid sequence throws). */
export function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

export const isObject = (v: Json | undefined): v is { [k: string]: Json } =>
  !!v && typeof v === "object" && !Array.isArray(v);
