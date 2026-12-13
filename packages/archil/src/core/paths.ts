/**
 * Object-key and name validation shared by every provider. Keys are relative, forward-slash,
 * S3-style paths. Anything that could address outside the disk (`..`, absolute paths, drive letters,
 * backslashes, NUL, control characters) is rejected before any provider sees it.
 */
import { InvalidError } from "./errors.js";

export const MAX_KEY_LENGTH = 512;
const SEGMENT_BAD = /[\u0000-\u001f\u007f\\:*?"<>|]/;

/** Validate an object key and return it unchanged (posix form). Throws `InvalidError`. */
export function normalizeKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) throw new InvalidError("key must be a non-empty string");
  if (key.length > MAX_KEY_LENGTH) throw new InvalidError(`key longer than ${MAX_KEY_LENGTH} characters`);
  if (key.includes("\0")) throw new InvalidError("key contains NUL");
  if (key.startsWith("/") || /^[A-Za-z]:/.test(key)) throw new InvalidError(`key must be relative: ${JSON.stringify(key)}`);
  const parts = key.split("/");
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") throw new InvalidError(`key has an empty, '.' or '..' segment: ${JSON.stringify(key)}`);
    if (SEGMENT_BAD.test(p)) throw new InvalidError(`key has a forbidden character: ${JSON.stringify(key)}`);
    if (p.endsWith(".") || p.endsWith(" ")) throw new InvalidError(`key segment may not end in '.' or space: ${JSON.stringify(key)}`);
  }
  return key;
}

/** Validate a listing prefix ("" or a key prefix, optionally ending in "/"). */
export function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  normalizeKey(trimmed);
  return prefix;
}

/** Disk / branch / checkpoint names: 1-100 of [A-Za-z0-9_-] (Archil's rule, used everywhere). */
export const NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

export function assertName(kind: string, name: string): string {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new InvalidError(`${kind} name must be 1-100 letters, digits, '-' or '_': ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Guest paths inside a sandbox: absolute POSIX, no `..`, no NUL, conservative character set.
 * Returns the normalised path (duplicate slashes collapsed, no trailing slash).
 */
export function normalizeGuestPath(p: string): string {
  if (typeof p !== "string" || !p.startsWith("/")) throw new InvalidError(`guest path must be absolute: ${JSON.stringify(p)}`);
  if (p.length > 1024) throw new InvalidError("guest path too long");
  const parts = p.split("/").filter((s) => s.length > 0);
  for (const s of parts) {
    if (s === "." || s === "..") throw new InvalidError(`guest path has '.' or '..': ${JSON.stringify(p)}`);
    if (!/^[A-Za-z0-9._@+=,-]+$/.test(s)) throw new InvalidError(`guest path has a forbidden character: ${JSON.stringify(p)}`);
  }
  return `/${parts.join("/")}`;
}

/** Join a validated relative key onto a validated guest directory. */
export function joinGuest(dir: string, rel: string): string {
  return normalizeGuestPath(`${normalizeGuestPath(dir)}/${normalizeKey(rel)}`);
}
