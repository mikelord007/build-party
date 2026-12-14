import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createId } from "@buildparty/protocol";
import type { ServerConfig } from "../src/config/config.js";
import { createMemoryLogger } from "../src/log/logger.js";
import { createRedactor } from "../src/log/redact.js";
import { type AgentRuntimeOptions, createAgentRuntime } from "../src/orchestrator/index.js";
import { WorldView } from "../src/orchestrator/world-view.js";
import { createWorldApp, type WorldApp } from "../src/server.js";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { as, createTestDatabase, GENEROUS_LIMITS, type Guest, testConfig } from "./helpers.js";

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

export interface AgentServer {
  world: WorldApp;
  db: TestDatabase["db"];
  database: TestDatabase;
  config: ServerConfig;
  baseUrl: string;
  wsUrl: string;
  diskRoot: string;
  logs: string[];
  logger: ReturnType<typeof createMemoryLogger>;
  /** Extra temp dirs (e.g. {@link secondRuntime} scratch roots) removed by `stop()`. */
  tempDirs: string[];
  stop(): Promise<void>;
}

export async function startAgentServer(o: { env?: Record<string, string>; agents?: AgentRuntimeOptions; database?: TestDatabase; storage?: DiskWorldStorage } = {}): Promise<AgentServer> {
  const ownsDatabase = !o.database;
  const database = o.database ?? (await createTestDatabase());
  const config = testConfig({ AI_PROVIDER: "fixture", ASSET_PROVIDER: "procedural", ...o.env });
  const logger = createMemoryLogger({ redactor: createRedactor({ secrets: config.secretValues }), level: "info" });
  const diskRoot = mkdtempSync(path.join(os.tmpdir(), "bp-agent-disks-"));
  const scratch = mkdtempSync(path.join(os.tmpdir(), "bp-agent-scratch-"));
  const storage = o.storage ?? DiskWorldStorage.local(diskRoot, logger);
  const world = await createWorldApp({
    config,
    db: database.db,
    logger,
    storage,
    rateLimits: GENEROUS_LIMITS,
    rooms: { reconnectGraceSec: 3 },
    registry: { outboxPollMs: 200 },
    agents: { pollMs: 100, leaseTtlMs: 3_000, scratchRoot: scratch, workerId: "orc-main", ...(o.agents ?? {}) },
  });
  await new Promise<void>((r) => world.server.listen(0, "127.0.0.1", () => r()));
  const addr = world.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const tempDirs: string[] = [];
  return {
    world,
    db: database.db,
    database,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    diskRoot,
    logs: logger.lines,
    logger,
    tempDirs,
    async stop() {
      await world.stopWorld();
      await new Promise<void>((r) => {
        world.server.close(() => r());
        world.server.closeAllConnections();
      });
      if (ownsDatabase) await database.drop();
      rmSync(diskRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** A second orchestrator instance on the same database / services (lease takeover, crash). */
export function secondRuntime(s: AgentServer, o: AgentRuntimeOptions) {
  // The scratch root is registered with the server so its stop() removes it (these dirs used to leak).
  const scratchRoot = o.scratchRoot ?? mkdtempSync(path.join(os.tmpdir(), "bp-agent-scratch2-"));
  if (!o.scratchRoot) s.tempDirs.push(scratchRoot);
  return createAgentRuntime({ config: s.config, db: s.db, logger: s.logger, services: s.world.services, options: { pollMs: 100, leaseTtlMs: 3_000, autoStart: false, ...o, scratchRoot } });
}

export async function landmarks(s: AgentServer, worldId: string) {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    return new WorldView(host.service.state, null).terrain.landmarks;
  } finally {
    await s.world.services.registry.release(host);
  }
}

export async function stateOf(s: AgentServer, worldId: string) {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    await host.service.drain();
    return { state: host.service.state, head: host.service.head, disk: host.service.disk, assets: host.service.headAssets() };
  } finally {
    await s.world.services.registry.release(host);
  }
}

export function selection(o: { revision: number; hit?: [number, number, number] | null; selected?: Array<{ id: string; version: number }>; player?: { position: [number, number, number]; facingYawDeg: number } | null }) {
  const hit = o.hit ?? null;
  return {
    revision: o.revision,
    capturedAt: Date.now(),
    camera: { position: hit ? [hit[0], hit[1] + 30, hit[2] - 40] : [0, 60, -120], rotation: [0, 1, 0, 0], fovDeg: 60 },
    ray: null,
    hit: hit ? { point: hit, normal: [0, 1, 0], kind: "terrain", entityId: null } : null,
    selected: o.selected ?? [],
    markedGround: null,
    paintedRegion: null,
    groupSelection: null,
    player: o.player ?? null,
  };
}

export async function submit(baseUrl: string, g: Guest, worldId: string, body: { prompt: string; selection: unknown; baseRevision?: number; preview?: boolean; jobId?: string; costHint?: string }) {
  const jobId = body.jobId ?? createId("job");
  const r = await as(baseUrl, g).post(`/api/worlds/${worldId}/jobs`, { jobId, worldId, branchId: "main", baseRevision: body.baseRevision ?? 1, prompt: body.prompt, selection: body.selection, ...(body.preview ? { preview: true } : {}), ...(body.costHint ? { costHint: body.costHint } : {}) });
  return { jobId, r };
}

export async function waitJob(baseUrl: string, g: Guest, worldId: string, jobId: string, statuses: string[], timeoutMs = 120_000) {
  const t0 = Date.now();
  let last: any = null;
  while (Date.now() - t0 < timeoutMs) {
    const r = await as(baseUrl, g).get(`/api/worlds/${worldId}/jobs/${jobId}`);
    last = r.body?.job;
    if (last && statuses.includes(last.status)) return last;
    if (last && (last.status === "failed" || last.status === "cancelled" || last.status === "conflict") && !statuses.includes(last.status)) {
      const ev = last.status === "conflict" ? (await events(baseUrl, g, worldId, jobId)).events.filter((e: any) => e.kind === "conflict").map((e: any) => e.payload) : [];
      throw new Error(`job ${jobId} (${last.prompt ?? last.label}) ended ${last.status}: ${JSON.stringify(last.error)} ${JSON.stringify(last.planner?.repairs ?? [])} ${JSON.stringify(ev).slice(0, 1500)}`);
    }
    await new Promise((r2) => setTimeout(r2, 150));
  }
  throw new Error(`timed out waiting for job ${jobId} to reach ${statuses.join("/")} (last ${last?.status} ${JSON.stringify(last?.error ?? null)} waiting ${last?.waitingOn})`);
}

export async function events(baseUrl: string, g: Guest, worldId: string, jobId: string) {
  const r = await as(baseUrl, g).get(`/api/worlds/${worldId}/jobs/${jobId}/events`);
  return r.body as { events: Array<{ id: number; kind: string; payload: any }>; transitions: Array<{ type: string; status: string; fence: number }> };
}

export function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
