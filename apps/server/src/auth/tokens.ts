import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createId, type IdKind } from "@buildparty/protocol";

/** Opaque secret kinds and their prefixes (recognised by the log redactor). */
export const TOKEN_PREFIX = { session: "bps_", invite: "bpi_", recovery: "bpr_" } as const;
export type TokenKind = keyof typeof TOKEN_PREFIX;

/** 256-bit random secret, e.g. `bpi_<43 base64url chars>`. */
export function generateToken(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(32).toString("base64url");
}

/**
 * SHA-256 of a high-entropy token. Only this is stored. (A plain hash is sufficient for 256-bit random
 * secrets: there is nothing to brute-force, and lookups stay index-friendly.)
 */
export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function tokenHasKind(token: string, kind: TokenKind): boolean {
  return token.startsWith(TOKEN_PREFIX[kind]) && /^[A-Za-z0-9_-]+$/.test(token.slice(4)) && token.length <= 128;
}

/** Constant-time comparison of two byte strings (false on length mismatch). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

/** Derive an independent 32-byte key for one purpose from the session secret (HKDF-SHA256). */
export function deriveKey(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("buildparty/v1"), Buffer.from(purpose), 32));
}

export function hmac(key: Buffer, data: string | Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** Server-side ids for rows that are not protocol id kinds (sessions, recovery links, members...). */
export function newId(kind: IdKind | "session" | "recovery" | "checkpoint" | "audit" | "chat" | "sandbox" | "task"): string {
  const prefixes: Record<string, string> = {
    session: "ses",
    recovery: "rcv",
    checkpoint: "chk",
    audit: "aud",
    chat: "msg",
    sandbox: "sbx",
    task: "tsk",
  };
  const p = prefixes[kind];
  if (!p) return createId(kind as IdKind);
  return `${p}_${createId("entity").slice(4)}`;
}
