/**
 * Composition of the personal-agent runtime: provider, asset provider, workspaces, orchestrator,
 * REST routes and the world-created hook. Wired into the world server by `createWorldApp` when the
 * `agents` option is given.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express } from "express";
import { createAgentProvider } from "../ai/factory.js";
import { AgentError } from "../ai/provider.js";
import { ToolError } from "../ai/provider.js";
import { type AssetProvider, createAssetProvider } from "../assets-provider/provider.js";
import type { ServerConfig } from "../config/config.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import type { WorldCreatedHook } from "../world/starter.js";
import { GameSdkBehaviourCompiler } from "../gameplay/behaviour-compiler.js";
import type { BehaviourCompiler } from "./behaviour.js";
import type { DisplacedAvatar } from "@buildparty/protocol";
import { AgentOrchestrator, type LiveAvatar, type OrchestratorHooks } from "./orchestrator.js";
import { agentRoutes } from "./routes.js";
import { worldCreatedHook } from "./world-created.js";
import { Workspaces } from "./workspace.js";

export { AgentOrchestrator, type LiveAvatar } from "./orchestrator.js";

export const DEFAULT_WORKER_BUNDLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../worker/dist/worker.bundle.mjs");

export interface AgentRuntimeOptions {
  /** Worker bundle (default: apps/worker/dist/worker.bundle.mjs). */
  bundlePath?: string;
  /** Local sandboxes' scratch dir (default <dataDir>/sandboxes). */
  scratchRoot?: string;
  workerId?: string;
  pollMs?: number;
  leaseTtlMs?: number;
  maxConcurrent?: number;
  /** Do not start claiming jobs (tests start it explicitly). */
  autoStart?: boolean;
  hooks?: OrchestratorHooks;
  /** Test seams: provider HTTP fetch / base URL, Meshy fake server. */
  aiFetch?: typeof fetch;
  aiBaseURL?: string;
  meshy?: { baseUrl?: string; fetch?: typeof fetch; allowedAssetHosts?: string[]; pollBaseMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> };
  assets?: AssetProvider;
  behaviours?: BehaviourCompiler;
  /** Archil sandbox naming (tests: bp-test-). */
  sandboxNamePrefix?: string;
  sandboxIdleStopMs?: number;
  /**
   * Live avatar positions in a world branch (e.g. from the room state). New builds keep clear of
   * them as well as of the positions in the job's selection. Optional; unset = selection only.
   */
  avatarPositions?: (worldId: string, branchId: string) => ReadonlyArray<LiveAvatar>;
  /** Avatars left inside a committed build: move each to the safe position (room side). */
  onAvatarsDisplaced?: (worldId: string, branchId: string, displaced: DisplacedAvatar[], jobId: string) => void;
}

export interface AgentRuntime {
  orchestrator: AgentOrchestrator;
  workspaces: Workspaces;
  extend(app: Express, ctx: AppContext): void;
  onWorldCreated: WorldCreatedHook;
  start(): void;
  stop(o?: { destroySandboxes?: boolean }): Promise<void>;
}

/** Stand-in when the worker bundle is not built: every worker tool fails with a typed error. */
function missingWorkspaces(why: string): Workspaces {
  const fail = async () => {
    throw new ToolError("workerUnavailable", why);
  };
  return { mode: "local", stats: { created: 0, reused: 0, recreated: 0, bundleUploads: 0, stopped: 0 }, runTool: fail, importOutputs: fail, stopIdle: async () => 0, closeAll: async () => undefined, liveSandboxIds: () => [] } as unknown as Workspaces;
}

export function createAgentRuntime(a: { config: ServerConfig; db: Db; logger: Logger; services: WorldServices; options?: AgentRuntimeOptions }): AgentRuntime {
  const o = a.options ?? {};
  const logger = a.logger;
  let ai: ConstructorParameters<typeof AgentOrchestrator>[0]["ai"];
  try {
    ai = createAgentProvider(a.config, { ...(o.aiFetch ? { fetch: o.aiFetch } : {}), ...(o.aiBaseURL ? { baseURL: o.aiBaseURL } : {}) });
    logger.info("agent provider ready", { provider: ai.label.name, model: ai.label.model ?? null, fastModel: ai.models.fastModel, fixture: ai.provider.id === "fixture" });
  } catch (err) {
    if (!(err instanceof AgentError)) throw err;
    ai = { error: err };
    logger.warn("agent provider not configured: agent jobs are rejected", { provider: err.provider });
  }
  const assets = o.assets ?? createAssetProvider(a.config, { db: a.db, ...(o.meshy ?? {}), log: (msg, data) => logger.info(msg, data ?? {}) });
  if (assets.id === "livepeer") logger.info("asset provider: livepeer", { signedIn: null, note: "run pnpm livepeer:status to check the sign-in" });
  const bundlePath = o.bundlePath ?? DEFAULT_WORKER_BUNDLE;
  let workspaces: Workspaces;
  if (existsSync(bundlePath)) {
    workspaces = new Workspaces({
      db: a.db,
      storage: a.services.storage,
      bundlePath,
      scratchRoot: o.scratchRoot ?? path.join(a.config.dataDir, "sandboxes"),
      logger,
      secretValues: a.config.secretValues,
      ...(o.sandboxNamePrefix ? { namePrefix: o.sandboxNamePrefix } : {}),
      ...(o.sandboxIdleStopMs ? { idleStopMs: o.sandboxIdleStopMs } : {}),
    });
  } else {
    logger.warn("worker bundle missing: agent tools that need the worker will fail", { bundlePath });
    workspaces = missingWorkspaces(`worker bundle missing at ${bundlePath}`);
  }
  const orchestrator = new AgentOrchestrator({
    db: a.db,
    config: a.config,
    logger,
    services: a.services,
    ai,
    assets,
    workspaces,
    behaviours: o.behaviours ?? new GameSdkBehaviourCompiler(),
    ...(o.workerId ? { workerId: o.workerId } : {}),
    ...(o.pollMs ? { pollMs: o.pollMs } : {}),
    ...(o.leaseTtlMs ? { leaseTtlMs: o.leaseTtlMs } : {}),
    ...(o.maxConcurrent ? { maxConcurrent: o.maxConcurrent } : {}),
    ...(o.hooks ? { hooks: o.hooks } : {}),
    ...(o.avatarPositions ? { avatarPositions: o.avatarPositions } : {}),
    ...(o.onAvatarsDisplaced ? { onAvatarsDisplaced: o.onAvatarsDisplaced } : {}),
  });
  const runtime: AgentRuntime = {
    orchestrator,
    workspaces,
    extend(app, ctx) {
      app.use("/api", agentRoutes(ctx, orchestrator));
    },
    onWorldCreated: worldCreatedHook({ db: a.db, config: a.config, logger, services: () => a.services, orchestrator }),
    start() {
      orchestrator.start();
    },
    async stop(s = {}) {
      await orchestrator.stop();
      await workspaces.closeAll({ destroy: s.destroySandboxes ?? false }).catch((err: unknown) => logger.warn("workspace close failed", { err }));
    },
  };
  if (o.autoStart !== false) runtime.start();
  return runtime;
}
