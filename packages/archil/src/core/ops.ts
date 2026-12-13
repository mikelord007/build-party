/**
 * Operation runner shared by every provider: per-call timeout, AbortSignal, bounded retries with
 * exponential backoff + jitter for `Transient` errors on idempotent operations only, and an
 * operation-log event for every provider call (ok or not) so the "Behind the world" panel can show
 * real operations and real timings.
 *
 * Timeouts/aborts reject the caller's promise immediately. SDK calls that do not accept a signal
 * (most of `disk` 1.20.0) keep running in the background; raw HTTP calls receive the signal.
 */
import { AbortedError, StorageError, TimeoutError, TransientError, errorMessage, type StorageErrorCode } from "./errors.js";

export type ProviderName = "local" | "archil";

export interface OperationEvent {
  /** Operation name, e.g. `storage.write`, `sandbox.exec`, `checkpoint.cli.mount`. */
  op: string;
  /** Sanitised target: shortened disk/sandbox id, branch, relative path. Never a key, token or URL. */
  target: string;
  /** Wall-clock milliseconds including retries. */
  ms: number;
  ok: boolean;
  provider: ProviderName;
  /** Attempts made (1 = no retry). */
  attempts: number;
  /** Error code when `ok` is false. */
  error?: StorageErrorCode | "Unknown";
  /** Small, non-secret facts (byte counts, statuses). */
  detail?: Record<string, string | number | boolean>;
  /** Epoch ms when the operation started. */
  at: number;
}

export type OperationListener = (event: OperationEvent) => void;

export interface OperationLog {
  emit(event: OperationEvent): void;
  subscribe(listener: OperationListener): () => void;
}

export function createOperationLog(): OperationLog {
  const listeners = new Set<OperationListener>();
  return {
    emit(event) {
      for (const l of listeners) {
        try {
          l(event);
        } catch {
          /* a broken listener must never break storage */
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** In-memory ring buffer listener, handy for tests and the panel. */
export function recordOperations(log: OperationLog, max = 500): { events: OperationEvent[]; stop: () => void } {
  const events: OperationEvent[] = [];
  const stop = log.subscribe((e) => {
    events.push(e);
    if (events.length > max) events.shift();
  });
  return { events, stop };
}

export interface RetryPolicy {
  /** Extra attempts after the first (default 2). */
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { retries: 2, baseDelayMs: 250, maxDelayMs: 4000 };

export interface CallOptions {
  signal?: AbortSignal;
  /** Per-attempt timeout in ms. */
  timeoutMs?: number;
}

export interface RunOpOptions extends CallOptions {
  op: string;
  target: string;
  provider: ProviderName;
  log: OperationLog | undefined;
  /** Only idempotent operations are retried. */
  idempotent: boolean;
  retry?: RetryPolicy;
  /** Maps native errors onto StorageError. */
  mapError: (e: unknown) => StorageError;
  detail?: Record<string, string | number | boolean>;
}

/** Sanitise an id for the operation log: `dsk-0123456789abcdef` -> `dsk-…cdef`. */
export function sanitizeId(id: string): string {
  if (/^(dsk|sbx|sb|local)-[0-9a-z]{8,}$/i.test(id)) {
    const dash = id.indexOf("-");
    return `${id.slice(0, dash + 1)}…${id.slice(-4)}`;
  }
  if (id.length > 24) return `${id.slice(0, 8)}…${id.slice(-4)}`;
  return id;
}

export function target(diskId: string, branch?: string, path?: string): string {
  let t = sanitizeId(diskId);
  if (branch) t += `@${branch}`;
  if (path) t += `:${path.length > 120 ? `${path.slice(0, 60)}…${path.slice(-40)}` : path}`;
  return t;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Run `fn` with a per-attempt timeout and the caller's abort signal. */
export async function withDeadline<T>(fn: (signal: AbortSignal) => Promise<T>, opts: CallOptions, what: string): Promise<T> {
  if (opts.signal?.aborted) throw new AbortedError(`${what}: aborted before start`);
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const guards = new Promise<never>((_, reject) => {
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new TimeoutError(`${what}: timed out after ${opts.timeoutMs} ms`));
      }, opts.timeoutMs);
    }
    if (opts.signal) {
      onAbort = () => {
        ctl.abort();
        reject(new AbortedError(`${what}: aborted`));
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  guards.catch(() => undefined);
  try {
    return await Promise.race([fn(ctl.signal), guards]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

export async function runOp<T>(o: RunOpOptions, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const retry = o.retry ?? DEFAULT_RETRY;
  const started = Date.now();
  const t0 = performance.now();
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      const out = await withDeadline(fn, o, o.op);
      o.log?.emit({ op: o.op, target: o.target, ms: Math.round(performance.now() - t0), ok: true, provider: o.provider, attempts, at: started, ...(o.detail ? { detail: o.detail } : {}) });
      return out;
    } catch (raw) {
      const err = raw instanceof StorageError ? raw : o.mapError(raw);
      const canRetry = o.idempotent && err.code === "Transient" && attempts <= retry.retries && !o.signal?.aborted;
      if (canRetry) {
        const delay = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempts - 1)) * (0.75 + Math.random() * 0.5);
        try {
          await sleep(delay, o.signal);
          continue;
        } catch {
          /* aborted while backing off: fall through and report */
        }
      }
      o.log?.emit({ op: o.op, target: o.target, ms: Math.round(performance.now() - t0), ok: false, provider: o.provider, attempts, at: started, error: err.code, ...(o.detail ? { detail: o.detail } : {}) });
      throw err;
    }
  }
}

/** Fallback mapper: anything unknown is reported as non-retryable. */
export function genericError(provider: ProviderName) {
  return (e: unknown): StorageError => {
    if (e instanceof StorageError) return e;
    const msg = errorMessage(e);
    if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|connection_closed/i.test(msg)) {
      return new TransientError(msg, { provider, cause: e });
    }
    return new StorageError("Internal", msg, { provider, cause: e });
  };
}
