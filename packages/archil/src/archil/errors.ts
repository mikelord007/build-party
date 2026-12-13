/**
 * Map Archil SDK / HTTP failures onto typed StorageErrors.
 * `disk` errors (`ArchilError` and subclasses) carry `status` and optionally `code`. The SDK itself
 * already retries 429/5xx/network errors before it throws; our runner adds a bounded number of
 * further retries for Transient errors on idempotent operations only.
 */
import {
  AuthError,
  ConflictError,
  ForbiddenError,
  InvalidError,
  NotFoundError,
  QuotaExceededError,
  StorageError,
  TransientError,
  UnsupportedError,
  errorMessage,
} from "../core/errors.js";

const TRANSIENT_MSG = /connection_closed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|socket hang up|fetch failed|other side closed|UND_ERR|network/i;

export function mapHttpStatus(status: number, message: string, code?: string, cause?: unknown): StorageError {
  const o = { provider: "archil" as const, status, ...(code ? { providerCode: code } : {}), ...(cause !== undefined ? { cause } : {}) };
  if (code && /quota|limit_exceeded|plan_limit|too_many_(disks|sandboxes)/i.test(code)) return new QuotaExceededError(message, o);
  if (status === 401) return new AuthError(message, o);
  if (status === 403) return new ForbiddenError(message, o);
  if (status === 402) return new QuotaExceededError(message, o);
  if (status === 404) return new NotFoundError(message, o);
  if (status === 409) return new ConflictError(message, { ...o, ambiguous: !code });
  if (status === 412) return new StorageError("AlreadyExists", message, o);
  if (status === 400 || status === 422) return new InvalidError(message, o);
  if (status === 501) return new UnsupportedError(message, o);
  if (status === 408 || status === 425 || status === 429 || status >= 500) return new TransientError(message, o);
  return new StorageError("Internal", message, o);
}

/** Message with anything that looks like a credential removed. */
export function scrubMessage(msg: string, secrets: readonly string[] = []): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("[redacted]");
  return out.replace(/key-[A-Za-z0-9_-]{8,}/g, "key-[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 600);
}

export function archilErrorMapper(secrets: readonly string[] = []) {
  return (e: unknown): StorageError => {
    if (e instanceof StorageError) return e;
    const err = e as { status?: unknown; code?: unknown; name?: unknown };
    const message = scrubMessage(errorMessage(e), secrets);
    if (typeof err.status === "number" && err.status > 0) {
      return mapHttpStatus(err.status, message, typeof err.code === "string" ? err.code : undefined, e);
    }
    if (TRANSIENT_MSG.test(message)) return new TransientError(message, { provider: "archil", cause: e });
    if (/Unknown region/i.test(message)) return new InvalidError(message, { provider: "archil", cause: e });
    if (/not found|does not exist/i.test(message)) return new NotFoundError(message, { provider: "archil", cause: e });
    return new StorageError("Internal", message, { provider: "archil", cause: e });
  };
}
