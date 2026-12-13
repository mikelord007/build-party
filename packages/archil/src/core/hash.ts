import { createHash } from "node:crypto";
import { InvalidError } from "./errors.js";

export type ContentHash = `sha256:${string}`;

const HEX_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function contentHash(bytes: Uint8Array): ContentHash {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Accepts `sha256:<hex>` or bare hex; returns lowercase hex. */
export function hashHex(hash: string): string {
  const hex = (hash.startsWith("sha256:") ? hash.slice(7) : hash).toLowerCase();
  if (!HEX_RE.test(hex)) throw new InvalidError(`not a sha256 hash: ${JSON.stringify(hash.slice(0, 80))}`);
  return hex;
}

export function asContentHash(hash: string): ContentHash {
  return `sha256:${hashHex(hash)}`;
}

export function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

export function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
