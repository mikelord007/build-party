import type http from "node:http";
import { type App, createApp, type CreateAppOptions } from "./app.js";
import { BranchHostRegistry, type RegistryOptions } from "./commit/registry.js";
import { type ConfigDiagnostics, formatFeatureTable, type ServerConfig } from "./config/config.js";
import { createDb, type Db } from "./db/db.js";
import { type EmbeddedPostgresHandle, embeddedPostgresDir, startEmbeddedPostgres } from "./db/embedded.js";
import { migrate } from "./db/migrate.js";
import type { RateLimitConfig } from "./http/rate-limit.js";
import { createLogger, type Logger } from "./log/logger.js";
import { createRedactor } from "./log/redact.js";
import { bridgeAgentFocus } from "./rooms/agent-focus.js";
import { RoomBus } from "./rooms/bus.js";
import { attachRooms, type RoomRuntimeConfig, type RoomsHandle } from "./rooms/runtime.js";
import type { WorldServices } from "./services.js";
import { defaultDiskRoot, DiskWorldStorage } from "./storage/disk-storage.js";
import type { WorldStorage } from "./storage/world-storage.js";
import { ServerPrefabs } from "./world/prefabs.js";
import type { WorldCreatedHook } from "./world/starter.js";
// --- agents (src/orchestrator)
import { type AgentRuntime, type AgentRuntimeOptions, createAgentRuntime } from "./orchestrator/index.js";
// --- end agents
// --- branching (src/branching, src/publish, src/alternatives)
import { type BranchingRuntime, type BranchingRuntimeOptions, createBranchingRuntime } from "./branching/index.js";
// --- end branching

export interface RunningServer {
  app: App;
  server: http.Server;
  db: Db;
  logger: Logger;
  port: number;
  embedded: EmbeddedPostgresHandle | null;
  /** World content services (null when started with a non-disk storage override). */
  services: WorldServices | null;
  rooms: RoomsHandle | null;
  /** Graceful stop: rooms (flush commits, reconnect hint), branch leases, HTTP server, pool, embedded PostgreSQL. */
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

/** World storage for the configured provider: `local` -> `<dataDir>/disks`, `archil` -> Archil disks. */
export function createDiskStorage(config: ServerConfig, logger: Logger, env: NodeJS.ProcessEnv = process.env): DiskWorldStorage {
  if (config.storage.provider === "archil") return DiskWorldStorage.archil(env, logger);
  return DiskWorldStorage.local(defaultDiskRoot(config.dataDir), logger);
}

export interface WorldAppOptions extends CreateAppOptions {
  config: ServerConfig;
  db: Db;
  logger: Logger;
  storage: DiskWorldStorage;
  rateLimits?: Partial<RateLimitConfig>;
  now?: () => number;
  registry?: Partial<Omit<RegistryOptions, "db" | "storage" | "logger" | "prefabs">>;
  rooms?: Partial<RoomRuntimeConfig> | false;
  onWorldCreated?: WorldCreatedHook;
  // --- agents: personal agent runtime (orchestrator + /api/worlds/:id/jobs routes); omitted/false = off.
  agents?: AgentRuntimeOptions | false;
  // --- end agents
  // --- branching: saves, forks, imports, alternatives, publishing (always on with world storage).
  branching?: BranchingRuntimeOptions;
  // --- end branching
}

export interface WorldApp {
  app: App;
  server: http.Server;
  services: WorldServices;
  rooms: RoomsHandle | null;
  // --- agents
  agents: AgentRuntime | null;
  // --- end agents
  // --- branching
  branching: BranchingRuntime;
  // --- end branching
  /** Stop rooms (notify + flush + 4001), close branches (release leases), flush the storage audit trail. */
  stopWorld(): Promise<void>;
}

/**
 * Compose the whole world server on one HTTP server: API + commit service + rooms + asset gateway.
 * The caller listens on `server` (rooms are attached before listen) and owns the database.
 */
export async function createWorldApp(o: WorldAppOptions): Promise<WorldApp> {
  o.storage.recorder.attachDb(o.db);
  const prefabs = new ServerPrefabs();
  const registry = new BranchHostRegistry({ db: o.db, storage: o.storage, logger: o.logger, prefabs, ...(o.registry ?? {}) });
  const services: WorldServices = {
    storage: o.storage,
    registry,
    prefabs,
    bus: new RoomBus(registry),
    rooms: null,
    ...(o.onWorldCreated ? { onWorldCreated: o.onWorldCreated } : {}),
  };
  // --- agents: runtime composed here; routes via extend, world-created hook chained after any caller hook.
  // Live avatar positions (placement clearance) come from this process' rooms unless the caller supplies them;
  // `rooms` is attached below, so the closure binds late.
  let roomsRef: RoomsHandle | null = null;
  const agentOptions: AgentRuntimeOptions | false | undefined = o.agents ? {
        avatarPositions: (w, b) => roomsRef?.avatars(w, b) ?? [],
        // Fallback when a finished build still covers someone: move them to the safe spot the job computed.
        onAvatarsDisplaced: (w, b, displaced, jobId) => {
          const moved = roomsRef?.relocate(w, b, displaced) ?? 0;
          if (moved) o.logger.info("moved avatars out of a new build", { worldId: w, jobId, moved });
        },
        ...o.agents,
      } : o.agents;
  const agents = agentOptions ? createAgentRuntime({ config: o.config, db: o.db, logger: o.logger, services, options: agentOptions }) : null;
  if (agents) {
    const prev = services.onWorldCreated;
    services.onWorldCreated = async (w, prompt) => {
      await prev?.(w, prompt);
      await agents.onWorldCreated(w, prompt);
    };
    // Private agent focus hints -> `agent.focus` to the job creator's room connections only.
    bridgeAgentFocus(agents.orchestrator.hub, services.bus);
  }
  const extendAgents: CreateAppOptions["extend"] = agents
    ? (x, ctx) => {
        o.extend?.(x, ctx);
        agents.extend(x, ctx);
      }
    : o.extend;
  // --- end agents
  // --- branching
  const branching = createBranchingRuntime({ config: o.config, db: o.db, logger: o.logger, services, agents, agentOptions: o.agents || undefined, options: o.branching });
  const extend: CreateAppOptions["extend"] = (x, ctx) => {
    extendAgents?.(x, ctx);
    branching.extend(x, ctx);
  };
  // --- end branching
  const app = createApp(
    { config: o.config, db: o.db, logger: o.logger, storage: o.storage, services, ...(o.rateLimits ? { rateLimits: o.rateLimits } : {}), ...(o.now ? { now: o.now } : {}) },
    { extend },
  );
  const server = app.createHttpServer();
  let rooms: RoomsHandle | null = null;
  if (o.rooms !== false) {
    rooms = await attachRooms(server, { db: o.db, ticketKey: app.ctx.ticketKey, services, logger: o.logger, config: o.rooms ?? {} });
    services.rooms = rooms.gateway;
    roomsRef = rooms;
  }
  let stopping: Promise<void> | null = null;
  return {
    app,
    server,
    services,
    rooms,
    agents,
    branching, // --- branching
    stopWorld() {
      stopping ??= (async () => {
        await agents?.stop().catch((err: unknown) => o.logger.warn("agent runtime stop failed", { err })); // --- agents
        await branching.stop().catch((err: unknown) => o.logger.warn("branching runtime stop failed", { err })); // --- branching
        await rooms?.shutdown().catch((err: unknown) => o.logger.warn("room shutdown failed", { err }));
        await registry.closeAll().catch((err: unknown) => o.logger.warn("branch close failed", { err }));
        await o.storage.recorder.close();
      })();
      return stopping;
    },
  };
}

/**
 * Start everything: database (+ migrations), API, commit service, Colyseus rooms and the asset
 * gateway, all on `config.port`.
 */
export async function startServer(
  config: ServerConfig,
  diagnostics: ConfigDiagnostics,
  options: CreateAppOptions & {
    logger?: Logger;
    /** Override storage (non-disk storage runs API-only: no starter worlds, rooms or assets). */
    storage?: WorldStorage;
    rooms?: Partial<RoomRuntimeConfig> | false;
    onWorldCreated?: WorldCreatedHook;
    /** Personal agents (default on with world storage; false disables). */
    agents?: AgentRuntimeOptions | false;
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
  let world: WorldApp | null = null;
  try {
    const m = await migrate(db.pool, { logger });
    logger.info("database ready", { applied: m.applied.length, upToDate: m.skipped.length, embedded: embedded !== null });
    let app: App;
    let server: http.Server;
    const storage = options.storage ?? createDiskStorage(config, logger);
    if (storage instanceof DiskWorldStorage) {
      world = await createWorldApp({
        config,
        db,
        logger,
        storage,
        extend: options.extend,
        ...(options.rooms !== undefined ? { rooms: options.rooms } : {}),
        ...(options.onWorldCreated ? { onWorldCreated: options.onWorldCreated } : {}),
        agents: options.agents ?? {}, // --- agents
      });
      app = world.app;
      server = world.server;
      logger.info("world storage ready", { provider: storage.provider, region: storage.region });
    } else {
      app = createApp({ config, db, logger, storage }, { extend: options.extend });
      server = app.createHttpServer();
    }
    await options.beforeListen?.(server, app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : config.port;
    logger.info("listening", { port, host: config.host, appOrigin: config.appOrigin, rooms: world?.rooms !== null && world !== null });
    let closing: Promise<void> | null = null;
    const w = world;
    return {
      app,
      server,
      db,
      logger,
      port,
      embedded,
      services: w?.services ?? null,
      rooms: w?.rooms ?? null,
      close() {
        closing ??= (async () => {
          await w?.stopWorld();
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
    await world?.stopWorld().catch(() => {});
    await db.close().catch(() => {});
    await embedded?.stop().catch(() => {});
    throw err;
  }
}
