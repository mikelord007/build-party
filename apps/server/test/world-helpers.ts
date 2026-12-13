import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client, type Room } from "@colyseus/sdk";
import type { ServerConfig } from "../src/config/config.js";
import type { Db } from "../src/db/db.js";
import { createMemoryLogger } from "../src/log/logger.js";
import { createRedactor } from "../src/log/redact.js";
import type { RoomRuntimeConfig } from "../src/rooms/runtime.js";
import { createWorldApp, type WorldApp } from "../src/server.js";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { as, createTestDatabase, GENEROUS_LIMITS, type Guest, newGuest, testConfig } from "./helpers.js";

export interface WorldTestServer {
  world: WorldApp;
  db: Db;
  config: ServerConfig;
  baseUrl: string;
  wsUrl: string;
  port: number;
  diskRoot: string;
  logs: string[];
  server: http.Server;
  /** Stop rooms + branches; then the HTTP server; drop the database unless `keepDb`; remove disks unless `keepDisk`. */
  stop(o?: { keepDb?: boolean; keepDisk?: boolean }): Promise<void>;
}

export interface TestDatabase {
  db: Db;
  url: string;
  drop(): Promise<void>;
}

/** Full world server (real PG, local disks in a temp dir, rooms on an ephemeral port). */
export async function startWorldServer(
  o: { database?: TestDatabase; diskRoot?: string; rooms?: Partial<RoomRuntimeConfig>; leaseTtlMs?: number; holderId?: string; env?: Record<string, string> } = {},
): Promise<WorldTestServer & { database: TestDatabase }> {
  const database = o.database ?? (await createTestDatabase());
  const config = testConfig(o.env);
  const logger = createMemoryLogger({ redactor: createRedactor({ secrets: config.secretValues }), level: "warn" });
  const diskRoot = o.diskRoot ?? mkdtempSync(path.join(os.tmpdir(), "bp-disks-"));
  const storage = DiskWorldStorage.local(diskRoot, logger);
  const world = await createWorldApp({
    config,
    db: database.db,
    logger,
    storage,
    rateLimits: GENEROUS_LIMITS,
    rooms: { reconnectGraceSec: 3, ...(o.rooms ?? {}) },
    registry: { outboxPollMs: 200, ...(o.leaseTtlMs ? { leaseTtlMs: o.leaseTtlMs } : {}), ...(o.holderId ? { holderId: o.holderId } : {}) },
  });
  await new Promise<void>((r) => world.server.listen(0, "127.0.0.1", () => r()));
  const addr = world.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    world,
    db: database.db,
    database,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    port,
    diskRoot,
    logs: logger.lines,
    server: world.server,
    async stop(s = {}) {
      await world.stopWorld();
      await new Promise<void>((r) => {
        world.server.close(() => r());
        world.server.closeAllConnections();
      });
      if (!s.keepDb) await database.drop();
      if (!s.keepDisk) rmSync(diskRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export interface Msg {
  type: string;
  payload: any;
  at: number;
}

export interface Joined {
  room: Room<any, any>;
  client: Client;
  msgs: Msg[];
  ticket: any;
  /** Wait for the first message of `type` matching `pred` (searching already-received ones first). */
  next(type: string, pred?: (p: any) => boolean, timeoutMs?: number): Promise<any>;
  /** Wait until `pred()` is true (polling). */
  until(pred: () => boolean, timeoutMs?: number): Promise<void>;
  closed: Promise<number>;
  send(type: string, payload: unknown): void;
}

export async function waitFor(pred: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function wrapRoom(room: Room<any, any>, client: Client, ticket: any): Joined {
  const msgs: Msg[] = [];
  room.onMessage("*", (type: string | number, payload: any) => msgs.push({ type: String(type), payload, at: Date.now() }));
  room.reconnection.minUptime = 0;
  let resolveClosed!: (c: number) => void;
  const closed = new Promise<number>((r) => (resolveClosed = r));
  room.onLeave((code: number) => resolveClosed(code));
  const seen = new Set<Msg>();
  return {
    room,
    client,
    msgs,
    ticket,
    closed,
    send: (type, payload) => room.send(type as never, payload as never),
    async next(type, pred = () => true, timeoutMs = 5_000) {
      let found: Msg | undefined;
      await waitFor(() => (found = msgs.find((m) => !seen.has(m) && m.type === type && pred(m.payload))) !== undefined, timeoutMs, `message ${type}`);
      seen.add(found as Msg);
      return (found as Msg).payload;
    },
    until: (pred, timeoutMs = 5_000) => waitFor(pred, timeoutMs),
  };
}

/** Fetch a room ticket over REST and connect with the real SDK using the returned seat reservation. */
export async function joinWorld(s: { baseUrl: string; wsUrl: string }, guest: Guest, worldId: string, body: Record<string, unknown> = {}): Promise<Joined> {
  const t = await as(s.baseUrl, guest).post(`/api/worlds/${worldId}/room-ticket`, body);
  if (t.status !== 200) throw new Error(`room ticket failed: ${t.status} ${JSON.stringify(t.body)}`);
  const client = new Client(s.wsUrl);
  const room = await client.consumeSeatReservation(t.body.reservation);
  return wrapRoom(room, client, t.body);
}

/** Owner world + `n` extra guests who joined through ONE shared invite with `role`. */
export async function sharedWorld(baseUrl: string, role: "builder" | "player" | "spectator" = "builder", n = 1) {
  const owner = await newGuest(baseUrl, "Ana");
  const created = await as(baseUrl, owner).post("/api/worlds", { title: "Shared World" });
  if (created.status !== 201) throw new Error(`create failed ${created.status} ${JSON.stringify(created.body)}`);
  const worldId: string = created.body.worldId;
  const inv = await as(baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role, expiresInSec: 3600, maxUses: Math.max(1, n) });
  const guests: Guest[] = [];
  for (let i = 0; i < n; i++) {
    const g = await newGuest(baseUrl, `Ben${i || ""}`);
    const red = await as(baseUrl, g).post("/api/invites/redeem", { token: inv.body.token });
    if (red.status !== 200) throw new Error(`redeem failed ${JSON.stringify(red.body)}`);
    guests.push(g);
  }
  return { worldId, owner, guests, revision: created.body.revision as number };
}

let opCounter = 0;
export function opId(tag = "t"): string {
  opCounter += 1;
  return `op_${tag}${Date.now().toString(36)}${opCounter}`;
}

/** Minimal valid entity content for tests. */
export function box(id: string, position: [number, number, number], colour = "#888888") {
  return {
    id,
    parent: null,
    group: null,
    type: "prop" as const,
    name: id,
    transform: { position, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    tags: [],
    material: { baseColour: colour, roughness: 0.8, metalness: 0, opacity: 1 },
    assets: {},
    collision: { shape: { kind: "box", halfExtents: [0.5, 0.5, 0.5] }, mode: "solid", friction: 0.6 },
    behaviours: [],
    anchors: {},
  };
}

export function proposal(worldId: string, baseRevision: number, changes: unknown[], extra: Record<string, unknown> = {}) {
  return { schemaVersion: 1, operationId: opId(), worldId, branchId: "main", baseRevision, reads: [], changes, ...extra };
}

export { newGuest, as };
