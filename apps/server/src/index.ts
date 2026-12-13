// Public API of @buildparty/server for the room / commit-service / orchestrator code that joins this app.
export { createApp, type App, type CreateAppOptions, API_BODY_LIMIT } from "./app.js";
export { createContext, type AppContext, type AppDeps } from "./context.js";
export { startServer, openDatabase, createServerLogger, type RunningServer } from "./server.js";

export { loadConfig, formatFeatureTable, ConfigError, FEATURE_UNLOCKS, type ServerConfig, type ConfigDiagnostics } from "./config/config.js";
export { EnvSchema, parseEnv, SECRET_ENV_VARS, type EnvMap } from "./config/env.js";

export { createLogger, createMemoryLogger, silentLogger, type Logger, type LogLevel } from "./log/logger.js";
export { createRedactor, REDACTED, type Redactor } from "./log/redact.js";

export { createDb, type Db, type Queryable, isUniqueViolation, isSerializationFailure } from "./db/db.js";
export { startEmbeddedPostgres, findFreePort, sweepStaleTempClusters, stopEmbeddedPostgresAt, postmasterPid, type EmbeddedPostgresHandle, type EmbeddedPostgresOptions, type SweepResult } from "./db/embedded.js";
export { migrate, loadMigrations, resetSchema, MIGRATIONS_DIR } from "./db/migrate.js";
export * as heads from "./db/repos/heads.js";
export * as jobs from "./db/repos/jobs.js";
export * as usage from "./db/repos/usage.js";
export * as worldsRepo from "./db/repos/worlds.js";
export * as releasesRepo from "./db/repos/releases.js";
export {
  advanceHead,
  acquireWriterLease,
  renewWriterLease,
  releaseWriterLease,
  listPendingOutbox,
  markOutboxDelivered,
  type AdvanceHeadInput,
  type AdvanceHeadResult,
} from "./db/repos/heads.js";

export {
  verifyRoomTicket,
  mintRoomTicket,
  roomTicketKey,
  createTicketReplayGuard,
  ServerRoomTicketClaims,
  type VerifyRoomTicketResult,
  type TicketRejection,
} from "./auth/room-ticket.js";
export { resolveWorldAccess, resolveReleaseAccess, roleCan, authorize, ROLE_RANK, type ServerAction } from "./worlds/authorize.js";
export { InMemoryWorldStorage, LocalDirectoryWorldStorage, type WorldStorage, type WorldDiskLocator } from "./storage/world-storage.js";
export { ApiError, type ApiErrorCode } from "./http/errors.js";
export { DEFAULT_RATE_LIMITS, type RateLimitConfig } from "./http/rate-limit.js";
/** Re-exported from @buildparty/protocol (moved there; kept for existing importers). */
export { PLAYER_COLOURS, AVATAR_OPTIONS } from "@buildparty/protocol";
