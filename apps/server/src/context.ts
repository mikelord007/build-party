import type { Request } from "express";
import type { ServerConfig } from "./config/config.js";
import { roomTicketKey } from "./auth/room-ticket.js";
import { deriveKey, hmac } from "./auth/tokens.js";
import type { Db, Queryable } from "./db/db.js";
import { type AuditEntry, recordAudit } from "./db/repos/audit.js";
import { createRateLimiters, DEFAULT_RATE_LIMITS, type RateLimitConfig, type RateLimiters } from "./http/rate-limit.js";
import type { Logger } from "./log/logger.js";
import type { WorldServices } from "./services.js";
import type { WorldStorage } from "./storage/world-storage.js";

/** Everything the HTTP app needs, injected (no module-level singletons). */
export interface AppDeps {
  config: ServerConfig;
  db: Db;
  logger: Logger;
  storage: WorldStorage;
  /** World content: commit service, rooms, asset gateway. Absent in API-only setups (worlds then stay at revision 0). */
  services?: WorldServices;
  /** Override rate-limit buckets (tests). */
  rateLimits?: Partial<RateLimitConfig>;
  /** Clock for tickets (tests); database-side times use the database clock. */
  now?: () => number;
}

export interface AppContext {
  config: ServerConfig;
  db: Db;
  logger: Logger;
  storage: WorldStorage;
  services: WorldServices | null;
  now: () => number;
  limiters: RateLimiters;
  ticketKey: Buffer;
  /** Keyed hash for client IPs in the audit log (raw addresses are never stored). */
  ipHashKey: Buffer;
  audit(q: Queryable, req: Request, entry: Omit<AuditEntry, "requestId" | "ipHash" | "actorUserId"> & { actorUserId?: string | null }): Promise<void>;
}

export function createContext(deps: AppDeps): AppContext {
  const ipHashKey = deriveKey(deps.config.session.secret, "audit-ip");
  return {
    config: deps.config,
    db: deps.db,
    logger: deps.logger,
    storage: deps.storage,
    services: deps.services ?? null,
    now: deps.now ?? Date.now,
    limiters: createRateLimiters({ ...DEFAULT_RATE_LIMITS, ...deps.rateLimits }),
    ticketKey: roomTicketKey(deps.config.session.secret),
    ipHashKey,
    async audit(q, req, entry) {
      await recordAudit(q, {
        ...entry,
        actorUserId: entry.actorUserId !== undefined ? entry.actorUserId : (req.auth?.user.id ?? null),
        requestId: req.requestId,
        ipHash: req.ip ? hmac(ipHashKey, req.ip) : null,
      });
    },
  };
}
