import type { Request, RequestHandler } from "express";
import { ApiError } from "./errors.js";

/**
 * In-memory token buckets (single API process). Not shared across processes: when the API scales out,
 * back this interface with Redis. No timers are used, so nothing keeps the event loop alive.
 */
export interface RateLimiter {
  /** Take one token for `key`; returns seconds to wait when empty, or 0 when allowed. */
  take(key: string): number;
  reset(): void;
}

export interface BucketOptions {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

export function createRateLimiter(options: BucketOptions, now: () => number = Date.now): RateLimiter {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return {
    take(key) {
      const t = now();
      if (buckets.size > 50_000) {
        for (const [k, b] of buckets) if (t - b.at > 3_600_000) buckets.delete(k);
      }
      const b = buckets.get(key) ?? { tokens: options.capacity, at: t };
      b.tokens = Math.min(options.capacity, b.tokens + ((t - b.at) / 1000) * options.refillPerSec);
      b.at = t;
      buckets.set(key, b);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return 0;
      }
      return Math.max(1, Math.ceil((1 - b.tokens) / options.refillPerSec));
    },
    reset: () => buckets.clear(),
  };
}

export interface RateLimitConfig {
  /** Every API request, per client IP. */
  perIp: BucketOptions;
  /** Every authenticated request, per user. */
  perUser: BucketOptions;
  /** Guest creation, per IP. */
  guestCreate: BucketOptions;
  /** Invite redemption / inspection, per IP and per user. */
  inviteRedeem: BucketOptions;
  /** Recovery link redemption, per IP. */
  recoveryRedeem: BucketOptions;
  /** Anonymous (no session) public reads such as the gallery, per IP (optional: defaults below). */
  publicRead?: BucketOptions;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  perIp: { capacity: 300, refillPerSec: 5 },
  perUser: { capacity: 200, refillPerSec: 4 },
  guestCreate: { capacity: 10, refillPerSec: 10 / 3600 },
  inviteRedeem: { capacity: 10, refillPerSec: 10 / 60 },
  recoveryRedeem: { capacity: 5, refillPerSec: 5 / 300 },
  publicRead: { capacity: 60, refillPerSec: 1 },
};

export type RateLimiters = { [K in keyof RateLimitConfig]-?: RateLimiter };

export function createRateLimiters(config: RateLimitConfig, now?: () => number): RateLimiters {
  return {
    perIp: createRateLimiter(config.perIp, now),
    perUser: createRateLimiter(config.perUser, now),
    guestCreate: createRateLimiter(config.guestCreate, now),
    inviteRedeem: createRateLimiter(config.inviteRedeem, now),
    recoveryRedeem: createRateLimiter(config.recoveryRedeem, now),
    publicRead: createRateLimiter(config.publicRead ?? DEFAULT_RATE_LIMITS.publicRead!, now),
  };
}

/** Middleware taking a token from `limiter` for each key returned by `keys(req)` (all must pass). */
export function rateLimit(limiter: RateLimiter, keys: (req: Request) => Array<string | null | undefined>): RequestHandler {
  return (req, _res, next) => {
    for (const key of keys(req)) {
      if (!key) continue;
      const wait = limiter.take(key);
      if (wait > 0) {
        next(new ApiError(429, "rateLimited", "Too many requests. Try again shortly.", { retryAfterSec: wait }, { "Retry-After": String(wait) }));
        return;
      }
    }
    next();
  };
}
