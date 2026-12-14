/**
 * Helpers for security-jobs.test.ts and security-web.test.ts only (the shared helpers are untouched).
 * A full world server (API + agents + branching + rooms + asset gateway) on real PostgreSQL and local
 * disks, with overridable env, rate limits, agent options, branching options and extra routes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Express } from "express";
import type { ServerConfig } from "../src/config/config.js";
import type { AppContext } from "../src/context.js";
import type { BranchingRuntimeOptions } from "../src/branching/index.js";
import type { Db } from "../src/db/db.js";
import type { RateLimitConfig } from "../src/http/rate-limit.js";
import { createMemoryLogger } from "../src/log/logger.js";
import { createRedactor } from "../src/log/redact.js";
import type { AgentRuntimeOptions } from "../src/orchestrator/index.js";
import { createWorldApp, type WorldApp } from "../src/server.js";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { createTestDatabase, GENEROUS_LIMITS, testConfig } from "./helpers.js";

export interface FullServer {
  world: WorldApp;
  db: Db;
  config: ServerConfig;
  baseUrl: string;
  wsUrl: string;
  logs: string[];
  stop(): Promise<void>;
}

export async function startFullServer(
  o: {
    env?: Record<string, string>;
    rateLimits?: Partial<RateLimitConfig>;
    agents?: AgentRuntimeOptions;
    branching?: BranchingRuntimeOptions;
    extend?: (app: Express, ctx: AppContext) => void;
  } = {},
): Promise<FullServer> {
  const database = await createTestDatabase();
  const config = testConfig({ AI_PROVIDER: "fixture", ASSET_PROVIDER: "procedural", ...o.env });
  const logger = createMemoryLogger({ redactor: createRedactor({ secrets: config.secretValues }), level: "info" });
  const diskRoot = mkdtempSync(path.join(os.tmpdir(), "bp-sec-disks-"));
  const scratch = mkdtempSync(path.join(os.tmpdir(), "bp-sec-scratch-"));
  // Alternatives only read the bundle's bytes before a run; runs are held by the tests' beforeAlternativeRun.
  const bundlePath = path.join(scratch, "fake-worker.bundle.mjs");
  writeFileSync(bundlePath, "export {};\n");
  const world = await createWorldApp({
    config,
    db: database.db,
    logger,
    storage: DiskWorldStorage.local(diskRoot, logger),
    rateLimits: { ...GENEROUS_LIMITS, ...o.rateLimits },
    rooms: { reconnectGraceSec: 3 },
    registry: { outboxPollMs: 200 },
    agents: { pollMs: 100, leaseTtlMs: 3_000, scratchRoot: scratch, workerId: "orc-sec", ...(o.agents ?? {}) },
    branching: { bundlePath, scratchRoot: scratch, ...(o.branching ?? {}) },
    ...(o.extend ? { extend: o.extend } : {}),
  });
  await new Promise<void>((r) => world.server.listen(0, "127.0.0.1", () => r()));
  const addr = world.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    world,
    db: database.db,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    logs: logger.lines,
    async stop() {
      await world.stopWorld();
      await new Promise<void>((r) => {
        world.server.close(() => r());
        world.server.closeAllConnections();
      });
      await database.drop();
      rmSync(diskRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/**
 * Fingerprint of every row of every table in the public schema (md5 per table). Two equal snapshots
 * mean no row was inserted, updated or deleted anywhere in between.
 */
export async function dbSnapshot(db: Db, exclude: string[] = []): Promise<Record<string, string>> {
  const t = await db.query<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  const out: Record<string, string> = {};
  for (const { name } of t.rows) {
    if (exclude.includes(name)) continue;
    const r = await db.query<{ h: string }>(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${name}" x`);
    out[name] = r.rows[0]!.h;
  }
  return out;
}

/** Strings that must never appear in an error body (stack frames, file paths, SQL, driver internals). */
export function assertNoInternals(body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const bad = [/\bat [\w.<>]+ \(/, /node_modules/, /[A-Za-z]:\\\\?/, /\/(home|usr|tmp|Users)\//, /\.ts:\d+/, /\.js:\d+/, /\bSELECT\b|\bINSERT\b|\bUPDATE\b/, /ECONNREFUSED|ENOENT|EACCES/, /"stack"/];
  for (const re of bad) if (re.test(text)) throw new Error(`error body leaks internals (${re}): ${text.slice(0, 300)}`);
}
