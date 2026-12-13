/**
 * Typed storage / sandbox errors. Every provider maps its native failures onto these so callers can
 * branch on `code` without knowing which provider is underneath.
 *
 * `Transient` is the ONLY code the retry helper retries (and only for idempotent operations).
 */

export type StorageErrorCode =
  | "NotFound"
  | "AlreadyExists"
  | "Conflict"
  | "Unsupported"
  | "Transient"
  | "Auth"
  | "QuotaExceeded"
  | "Invalid"
  | "Timeout"
  | "Aborted"
  | "LimitExceeded"
  | "Integrity"
  | "Forbidden"
  /** Unclassified provider failure (not retried). */
  | "Internal";

export interface StorageErrorOptions {
  /** Provider status (HTTP status for Archil). */
  status?: number;
  /** Provider error code (Archil `code`, S3 `<Code>`, errno). */
  providerCode?: string;
  provider?: "local" | "archil";
  cause?: unknown;
  /**
   * Archil returns 409 for several distinct situations (branch name exists vs. checkpoint not yet
   * committed; S3 write against an active mount delegation). When a 409 could not be disambiguated
   * this is true.
   */
  ambiguous?: boolean;
}

export class StorageError extends Error {
  override readonly name: string = "StorageError";
  readonly code: StorageErrorCode;
  readonly status?: number;
  readonly providerCode?: string;
  readonly provider?: "local" | "archil";
  readonly ambiguous: boolean;

  constructor(code: StorageErrorCode, message: string, opts: StorageErrorOptions = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.code = code;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.providerCode !== undefined) this.providerCode = opts.providerCode;
    if (opts.provider !== undefined) this.provider = opts.provider;
    this.ambiguous = opts.ambiguous ?? false;
  }
}

/* Named subclasses for `instanceof` checks. */
export class NotFoundError extends StorageError {
  override readonly name: string = "NotFoundError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("NotFound", message, opts);
  }
}
export class AlreadyExistsError extends StorageError {
  override readonly name: string = "AlreadyExistsError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("AlreadyExists", message, opts);
  }
}
export class ConflictError extends StorageError {
  override readonly name: string = "ConflictError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Conflict", message, opts);
  }
}
export class UnsupportedError extends StorageError {
  override readonly name: string = "UnsupportedError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Unsupported", message, opts);
  }
}
export class TransientError extends StorageError {
  override readonly name: string = "TransientError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Transient", message, opts);
  }
}
export class AuthError extends StorageError {
  override readonly name: string = "AuthError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Auth", message, opts);
  }
}
export class QuotaExceededError extends StorageError {
  override readonly name: string = "QuotaExceededError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("QuotaExceeded", message, opts);
  }
}
export class InvalidError extends StorageError {
  override readonly name: string = "InvalidError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Invalid", message, opts);
  }
}
export class TimeoutError extends StorageError {
  override readonly name: string = "TimeoutError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Timeout", message, opts);
  }
}
export class AbortedError extends StorageError {
  override readonly name: string = "AbortedError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Aborted", message, opts);
  }
}
export class LimitExceededError extends StorageError {
  override readonly name: string = "LimitExceededError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("LimitExceeded", message, opts);
  }
}
export class IntegrityError extends StorageError {
  override readonly name: string = "IntegrityError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Integrity", message, opts);
  }
}
export class ForbiddenError extends StorageError {
  override readonly name: string = "ForbiddenError";
  constructor(message: string, opts?: StorageErrorOptions) {
    super("Forbidden", message, opts);
  }
}

export function isStorageError(e: unknown, code?: StorageErrorCode): e is StorageError {
  return e instanceof StorageError && (code === undefined || e.code === code);
}

/** Message of an unknown thrown value, never including secrets (callers scrub separately). */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
