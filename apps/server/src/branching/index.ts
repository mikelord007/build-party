/**
 * Composition of saves / forks / imports (src/branching), publishing (src/publish) and
 * alternatives (src/alternatives). `createWorldApp` builds one runtime per world server.
 */
import path from "node:path";
import type { Express } from "express";
import { deriveKey } from "../auth/tokens.js";
import type { ServerConfig } from "../config/config.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import { DEFAULT_WORKER_BUNDLE, type AgentRuntime } from "../orchestrator/index.js";
import { alternativesRoutes } from "../alternatives/routes.js";
import { registerAlternatives } from "../alternatives/registry.js";
import { AlternativesService } from "../alternatives/service.js";
import { publishRoutes } from "../publish/routes.js";
import { type BranchingDeps, type BranchingLimits, DEFAULT_LIMITS } from "./common.js";
import { branchingRoutes } from "./routes.js";

export interface BranchingRuntimeOptions {
  limits?: Partial<BranchingLimits>;
  bundlePath?: string;
  scratchRoot?: string;
  sandboxNamePrefix?: string;
  /** Test seam: hold alternatives runs. */
  beforeAlternativeRun?: () => Promise<void>;
}

export interface BranchingRuntime {
  alternatives: AlternativesService;
  limits: BranchingLimits;
  extend(app: Express, ctx: AppContext): void;
  stop(): Promise<void>;
}

export function createBranchingRuntime(a: {
  config: ServerConfig;
  db: Db;
  logger: Logger;
  services: WorldServices;
  agents: AgentRuntime | null;
  agentOptions?: { bundlePath?: string; scratchRoot?: string; sandboxNamePrefix?: string } | undefined;
  options?: BranchingRuntimeOptions | undefined;
}): BranchingRuntime {
  const o = a.options ?? {};
  const limits: BranchingLimits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
  const worker = {
    bundlePath: o.bundlePath ?? a.agentOptions?.bundlePath ?? DEFAULT_WORKER_BUNDLE,
    scratchRoot: o.scratchRoot ?? a.agentOptions?.scratchRoot ?? path.join(a.config.dataDir, "sandboxes"),
    sandboxNamePrefix: o.sandboxNamePrefix ?? a.agentOptions?.sandboxNamePrefix ?? "bp-alt-",
  };
  const alternatives = new AlternativesService({
    db: a.db,
    services: a.services,
    limits,
    logger: a.logger,
    bundlePath: worker.bundlePath,
    scratchRoot: worker.scratchRoot,
    namePrefix: worker.sandboxNamePrefix,
    secretValues: a.config.secretValues,
    ...(o.beforeAlternativeRun ? { beforeRun: o.beforeAlternativeRun } : {}),
  });
  if (a.agents) registerAlternatives(a.agents.workspaces, alternatives);
  const scrubKey = deriveKey(a.config.session.secret, "release-scrub");
  return {
    alternatives,
    limits,
    extend(app, ctx) {
      const deps: BranchingDeps = { ctx, services: a.services, workspaces: () => a.agents?.workspaces ?? null, worker, limits, scrubKey };
      app.use("/api", branchingRoutes(deps));
      app.use("/api", publishRoutes(deps));
      app.use("/api", alternativesRoutes(deps, alternatives));
    },
    async stop() {
      await alternatives.stop();
    },
  };
}
