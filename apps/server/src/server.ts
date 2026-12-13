import type http from "node:http";
import path from "node:path";
import { type App, createApp, type CreateAppOptions } from "./app.js";
import { type ConfigDiagnostics, formatFeatureTable, type ServerConfig } from "./config/config.js";
import { createDb, type Db } from "./db/db.js";
import { type EmbeddedPostgresHandle, embeddedPostgresDir, startEmbeddedPostgres } from "./db/embedded.js";
import { migrate } from "./db/migrate.js";
import { createLogger, type Logger } from "./log/logger.js";
import { createRedactor } from "./log/redact.js";
import { LocalDirectoryWorldStorage, type WorldStorage } from "./storage/world-storage.js";

export interface RunningServer {
  app: App;
  server: http.Server;
  db: Db;
  logger: Logger;
  port: number;
  embedded: EmbeddedPostgresHandle | null;
  /** Graceful stop: HTTP server, pool, then embedded PostgreSQL (if this process started it). */
  close(): Promise<void>;
}

export function createServerLogger(config: ServerConfig): Logger {
  return createLogger({ level: config.logLevel, redactor: createRedactor({ secrets: config.secretValues }), base: { svc: "server" } });
}

/** Database for this config: DATABASE_URL, or the embedded local cluster (never in hosted mode). */
export async function openDatabase(config: ServerConfig, logger: Logger): Promise<{ db: Db; embedded: EmbeddedPostgresHandle | null }> {
  let url = config.database.url;
  let embedded: EmbeddedPostgresHandle | null = null;
  if (!url) {
    if (config.hosted) throw new Error("DATABASE_URL is required in hosted mode"); // also enforced by loadConfig
    logger.warn("DATABASE_URL is not set: using embedded local PostgreSQL (development only)", { dir: embeddedPostgresDir(config.dataDir) });
    embedded = await startEmbeddedPostgres({ baseDir: embeddedPostgresDir(config.dataDir), logger });
    url = embedded.url;
  }
  const db = createDb({ connectionString: url, max: config.database.poolMax, logger });
  return { db, embedded };
}

/**
 * Start everything: database (+ migrations), app, HTTP server on `config.port`. Colyseus is attached
 * by the caller via `options.beforeListen(server, app)` once rooms exist.
 */
export async function startServer(
  config: ServerConfig,
  diagnostics: ConfigDiagnostics,
  options: CreateAppOptions & {
    logger?: Logger;
    storage?: WorldStorage;
    beforeListen?: (server: http.Server, app: App) => void | Promise<void>;
  } = {},
): Promise<RunningServer> {
  const logger = options.logger ?? createServerLogger(config);
  for (const w of diagnostics.warnings) logger.warn(w);
  if (!config.production) {
    // Startup table: which credentials are present and what they unlock (never values).
    process.stdout.write(`\n${formatFeatureTable(config, diagnostics)}\n\n`);
  }
  const { db, embedded } = await openDatabase(config, logger);
  try {
    const m = await migrate(db.pool, { logger });
    logger.info("database ready", { applied: m.applied.length, upToDate: m.skipped.length, embedded: embedded !== null });
    const storage = options.storage ?? new LocalDirectoryWorldStorage(path.join(config.dataDir, "worlds"));
    if (config.storage.provider === "archil" && !options.storage) {
      throw new Error("STORAGE_PROVIDER=archil needs the @buildparty/archil adapter, which is not wired into the server yet");
    }
    const app = createApp({ config, db, logger, storage }, { extend: options.extend });
    const server = app.createHttpServer();
    await options.beforeListen?.(server, app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.port;
    logger.info("listening", { port, host: config.host, appOrigin: config.appOrigin });
    let closing: Promise<void> | null = null;
    return {
      app,
      server,
      db,
      logger,
      port,
      embedded,
      close() {
        closing ??= (async () => {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections();
            setTimeout(() => server.closeAllConnections(), 5_000).unref();
          });
          await db.close();
          await embedded?.stop();
          logger.info("stopped");
        })();
        return closing;
      },
    };
  } catch (err) {
    await db.close().catch(() => {});
    await embedded?.stop().catch(() => {});
    throw err;
  }
}
