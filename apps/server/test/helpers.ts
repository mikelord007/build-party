import { randomBytes } from "node:crypto";
import type http from "node:http";
import pg from "pg";
import { inject } from "vitest";
import { createApp, type App } from "../src/app.js";
import { loadConfig, type ServerConfig } from "../src/config/config.js";
import { createDb, type Db } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import type { RateLimitConfig } from "../src/http/rate-limit.js";
import { createMemoryLogger } from "../src/log/logger.js";
import { createRedactor } from "../src/log/redact.js";
import { InMemoryWorldStorage } from "../src/storage/world-storage.js";

export const APP_ORIGIN = "http://app.test";

/** Fresh database (own name) on the shared embedded cluster. */
export async function createTestDatabase(options: { migrate?: boolean } = {}): Promise<{ db: Db; url: string; drop(): Promise<void> }> {
  const admin = inject("pgAdminUrl");
  const name = `t_${randomBytes(6).toString("hex")}`;
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  const url = admin.replace(/\/[^/]+$/, `/${name}`);
  const db = createDb({ connectionString: url, max: 20 });
  if (options.migrate !== false) await migrate(db.pool);
  return {
    db,
    url,
    async drop() {
      await db.close();
      const c2 = new pg.Client({ connectionString: admin });
      await c2.connect();
      await c2.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c2.end();
    },
  };
}

export function testConfig(env: Record<string, string> = {}): ServerConfig {
  return loadConfig({ NODE_ENV: "test", APP_ORIGIN, SESSION_SECRET: "test-secret-".padEnd(48, "x"), ...env }, { persistDevSecret: false }).config;
}

export const GENEROUS_LIMITS: RateLimitConfig = {
  perIp: { capacity: 100_000, refillPerSec: 1000 },
  perUser: { capacity: 100_000, refillPerSec: 1000 },
  guestCreate: { capacity: 100_000, refillPerSec: 1000 },
  inviteRedeem: { capacity: 100_000, refillPerSec: 1000 },
  recoveryRedeem: { capacity: 100_000, refillPerSec: 1000 },
};

export interface TestServer {
  app: App;
  db: Db;
  baseUrl: string;
  config: ServerConfig;
  storage: InMemoryWorldStorage;
  logs: string[];
  server: http.Server;
  close(): Promise<void>;
}

export async function startTestServer(
  options: { env?: Record<string, string>; rateLimits?: Partial<RateLimitConfig>; now?: () => number } = {},
): Promise<TestServer> {
  const { db, drop } = await createTestDatabase();
  const config = testConfig(options.env);
  const logger = createMemoryLogger({ redactor: createRedactor({ secrets: config.secretValues }) });
  const storage = new InMemoryWorldStorage();
  const app = createApp({ config, db, logger, storage, rateLimits: { ...GENEROUS_LIMITS, ...options.rateLimits }, ...(options.now ? { now: options.now } : {}) });
  const server = app.createHttpServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    app,
    db,
    baseUrl: `http://127.0.0.1:${port}`,
    config,
    storage,
    logs: logger.lines,
    server,
    async close() {
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
      await drop();
    },
  };
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export interface CallOptions {
  /** Bearer token (non-cookie client). */
  token?: string;
  /** Raw cookie header. */
  cookie?: string;
  /** Origin header; defaults to the app origin for cookie calls. `null` = omit. */
  origin?: string | null;
  headers?: Record<string, string>;
  rawBody?: string;
  contentType?: string;
}

export async function call<T = any>(base: string, method: string, path: string, body?: unknown, o: CallOptions = {}): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.cookie) headers.cookie = o.cookie;
  const origin = o.origin === undefined ? (o.cookie ? APP_ORIGIN : undefined) : o.origin;
  if (origin) headers.origin = origin;
  let payload: string | undefined;
  if (o.rawBody !== undefined) {
    payload = o.rawBody;
    headers["content-type"] = o.contentType ?? "application/json";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(base + path, { method, headers, body: payload, redirect: "manual" });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

/** A signed-in guest (Bearer client by default). */
export interface Guest {
  userId: string;
  token: string;
  cookie: string;
  displayName: string;
}

export async function newGuest(base: string, displayName = "Guest"): Promise<Guest> {
  const r = await call(base, "POST", "/api/session/guest", { displayName });
  if (r.status !== 201) throw new Error(`guest creation failed: ${r.status} ${JSON.stringify(r.body)}`);
  const setCookie = r.headers.get("set-cookie") ?? "";
  return { userId: r.body.identity.userId, token: r.body.token, cookie: setCookie.split(";")[0]!, displayName };
}

export function as(base: string, guest: Guest | null) {
  const o = guest ? { token: guest.token } : {};
  return {
    get: <T = any>(p: string) => call<T>(base, "GET", p, undefined, o),
    post: <T = any>(p: string, b?: unknown) => call<T>(base, "POST", p, b ?? {}, o),
    patch: <T = any>(p: string, b?: unknown) => call<T>(base, "PATCH", p, b ?? {}, o),
    del: <T = any>(p: string) => call<T>(base, "DELETE", p, undefined, o),
  };
}

/** World owned by `owner` plus members with each role (joined via real invites). */
export async function worldWithRoles(base: string) {
  const owner = await newGuest(base, "Owner");
  const created = await as(base, owner).post("/api/worlds", { title: "Test World" });
  if (created.status !== 201) throw new Error(`world creation failed ${created.status} ${JSON.stringify(created.body)}`);
  const worldId: string = created.body.worldId;
  const members: Record<"builder" | "player" | "spectator", Guest> = {} as never;
  for (const role of ["builder", "player", "spectator"] as const) {
    const g = await newGuest(base, role);
    const inv = await as(base, owner).post(`/api/worlds/${worldId}/invites`, { role, expiresInSec: 3600, maxUses: 1 });
    const red = await as(base, g).post("/api/invites/redeem", { token: inv.body.token });
    if (red.status !== 200) throw new Error(`redeem failed ${JSON.stringify(red.body)}`);
    members[role] = g;
  }
  const stranger = await newGuest(base, "Stranger");
  return { worldId, owner, ...members, stranger };
}
