/**
 * Canonical JSON: the one serialisation every process hashes.
 * - object keys sorted by UTF-16 code unit order (`Array.prototype.sort` default), recursively;
 * - `undefined` object members omitted; `undefined` array items rejected;
 * - numbers must be finite; `-0` is written as `0`; otherwise ECMAScript `JSON.stringify` number form;
 * - strings escaped exactly as `JSON.stringify` does;
 * - no whitespace.
 * Only plain JSON values are accepted (no Dates, Maps, typed arrays, class instances, bigint).
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined };

export class CanonicalJsonError extends Error {
  override readonly name = "CanonicalJsonError";
}

export function canonicalJson(value: unknown): string {
  return write(value, "$");
}

function write(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`non-finite number at ${path}`);
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        const parts: string[] = [];
        for (let i = 0; i < value.length; i++) {
          const item: unknown = value[i];
          if (item === undefined) throw new CanonicalJsonError(`undefined array item at ${path}[${i}]`);
          parts.push(write(item, `${path}[${i}]`));
        }
        return `[${parts.join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError(`non-plain object at ${path}`);
      }
      const rec = value as Record<string, unknown>;
      const keys = Object.keys(rec).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = rec[k];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${write(v, `${path}.${k}`)}`);
      }
      return `{${parts.join(",")}}`;
    }
    default:
      throw new CanonicalJsonError(`unsupported ${typeof value} at ${path}`);
  }
}

/** Structural equality under canonical JSON semantics (key order and `undefined` members ignored). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return canonicalJson(a) === canonicalJson(b);
}

/** UTF-8 encode (isomorphic, no TextEncoder dependency). Lone surrogates become U+FFFD. */
export function utf8Encode(str: string): Uint8Array {
  const out = new Uint8Array(utf8ByteLength(str));
  let o = 0;
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      } else c = 0xfffd;
    } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out[o++] = c;
    else if (c < 0x800) {
      out[o++] = 0xc0 | (c >> 6);
      out[o++] = 0x80 | (c & 63);
    } else if (c < 0x10000) {
      out[o++] = 0xe0 | (c >> 12);
      out[o++] = 0x80 | ((c >> 6) & 63);
      out[o++] = 0x80 | (c & 63);
    } else {
      out[o++] = 0xf0 | (c >> 18);
      out[o++] = 0x80 | ((c >> 12) & 63);
      out[o++] = 0x80 | ((c >> 6) & 63);
      out[o++] = 0x80 | (c & 63);
    }
  }
  return out;
}

/** Number of bytes {@link utf8Encode} would produce, without allocating. */
export function utf8ByteLength(str: string): number {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Bytes to hash for a JSON document: UTF-8 of its canonical JSON. */
export function canonicalHashInput(value: unknown): Uint8Array {
  return utf8Encode(canonicalJson(value));
}

interface SubtleLike {
  digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
}

/** SHA-256 as 64 lowercase hex chars, via `globalThis.crypto.subtle` (Node >= 19, browsers, workers). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleLike } }).crypto?.subtle;
  if (!subtle) throw new Error("globalThis.crypto.subtle is unavailable");
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const b of digest) hex += (b < 16 ? "0" : "") + b.toString(16);
  return hex;
}

/** `sha256:<hex>` content hash of raw bytes. */
export async function contentHashOfBytes(bytes: Uint8Array): Promise<`sha256:${string}`> {
  return `sha256:${await sha256Hex(bytes)}`;
}

/** `sha256:<hex>` content hash of a JSON document's canonical form. */
export async function contentHashOfJson(value: unknown): Promise<`sha256:${string}`> {
  return contentHashOfBytes(canonicalHashInput(value));
}
