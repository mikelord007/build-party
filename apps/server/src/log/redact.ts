/**
 * Redaction for anything that may reach a log line. Secrets, session tokens, invite codes, recovery
 * links, room tickets, provider keys and launch URLs are removed both by key name and by value shape.
 */

export const REDACTED = "[REDACTED]";

/** Keys whose values are always dropped, whatever they contain. */
const SENSITIVE_KEY =
  /^(?:.*(?:pass(?:word)?|secret|token|api[-_]?key|apikey|authorization|cookie|ticket|credential|signature|private[-_]?key|launch[-_]?url|recovery[-_]?(?:url|link)|invite[-_]?(?:url|link|code)|database[-_]?url|connection[-_]?string|dsn).*|code|url|link|set-cookie)$/i;

/** Keys that look sensitive by name but are not secrets (counters / fencing numbers). */
const SAFE_KEYS = new Set(["fencingToken", "leaseToken", "inputTokens", "outputTokens", "tokenCount", "errorCode"]);

export function isSensitiveKey(key: string): boolean {
  return !SAFE_KEYS.has(key) && SENSITIVE_KEY.test(key);
}

/** Value shapes that are secrets regardless of their key. */
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  // Build Party opaque tokens: session (bps_), invite (bpi_), recovery (bpr_).
  [/\bbp[sir]_[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Room tickets: v1.<payload>.<sig>
  [/\bv1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Provider keys.
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bmsy_[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Authorization headers.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Connection strings with credentials.
  [/\b(postgres(?:ql)?|redis|mysql|mongodb(?:\+srv)?):\/\/[^\s'"]+/gi, `$1://${REDACTED}`],
  // Any URL carrying a query or fragment (invite / recovery / launch links put secrets there).
  [/\b(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/gi, `$1?${REDACTED}`],
  // Cookie assignments.
  [/\b((?:__Host-)?bp_session)=[^;\s]+/g, `$1=${REDACTED}`],
];

export interface Redactor {
  /** Deep-copy `value` with secrets removed. Handles cycles, Errors, Buffers. */
  redact(value: unknown): unknown;
  redactString(value: string): string;
}

export function createRedactor(options: { secrets?: readonly string[] } = {}): Redactor {
  // Longest first so overlapping secrets are fully removed.
  const secrets = [...new Set((options.secrets ?? []).filter((s) => s.length >= 8))].sort((a, b) => b.length - a.length);

  function redactString(input: string): string {
    let out = input;
    for (const s of secrets) if (out.includes(s)) out = out.split(s).join(REDACTED);
    for (const [re, replacement] of VALUE_PATTERNS) out = out.replace(re, replacement);
    return out;
  }

  function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return typeof value === "bigint" ? value.toString() : value;
    if (seen.has(value)) return "[Circular]";
    if (depth > 8) return "[Truncated]";
    seen.add(value);
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: redactString(value.message) };
      const code = (value as { code?: unknown }).code;
      if (typeof code === "string" || typeof code === "number") out.code = code;
      if (value.stack) out.stack = redactString(value.stack);
      if (value.cause !== undefined) out.cause = walk(value.cause, depth + 1, seen);
      return out;
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.slice(0, 100).map((v) => walk(v, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) && v !== null && v !== undefined && v !== "" ? REDACTED : walk(v, depth + 1, seen);
    }
    return out;
  }

  return { redact: (v) => walk(v, 0, new WeakSet()), redactString };
}
