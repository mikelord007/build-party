import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import type { Logger } from "../log/logger.js";

/**
 * Local PostgreSQL for one-command development (no Docker), using the real binaries shipped by the
 * `embedded-postgres` package. Nothing here runs at import time: the package (which registers an exit
 * hook when imported) is loaded dynamically only when a cluster has to be initialised.
 *
 * Lifecycle choices (Windows-driven):
 * - `initdb` runs through `EmbeddedPostgres.initialise()` (password file handling, locale).
 * - The server is started and stopped with `pg_ctl` rather than the library's `start()/stop()`: on
 *   Windows the library stops the server with `taskkill /f /t` (an unclean, forced kill that leaves
 *   crash recovery for the next start), whereas `pg_ctl stop -m fast` shuts down cleanly.
 * - A cluster that is already running on the same data dir (another dev process, `db:migrate` while
 *   `dev` runs) is reused, never started twice; only the process that started it stops it.
 */

export interface EmbeddedPostgresOptions {
  /** e.g. `<repo>/.data/postgres`; the cluster lives in `<baseDir>/data`. */
  baseDir: string;
  database?: string;
  port?: number;
  logger?: Logger;
  /** Durability off (fsync/full_page_writes/synchronous_commit) – tests only. */
  fast?: boolean;
  startTimeoutSec?: number;
}

export interface EmbeddedPostgresHandle {
  url: string;
  port: number;
  database: string;
  dataDir: string;
  /** True when this process started the server (and therefore stops it). */
  owned: boolean;
  /** Milliseconds spent in initdb (0 when already initialised). */
  initMs: number;
  startMs: number;
  stop(): Promise<void>;
}

interface PgBinaries {
  pg_ctl: string;
  initdb: string;
  postgres: string;
}

function platformPackage(): string {
  const p = os.platform();
  const a = os.arch();
  if (p === "win32" && a === "x64") return "@embedded-postgres/windows-x64";
  if (p === "darwin") return `@embedded-postgres/darwin-${a === "arm64" ? "arm64" : "x64"}`;
  if (p === "linux") return `@embedded-postgres/linux-${a}`;
  throw new Error(`embedded PostgreSQL is not available for ${p}/${a}; set DATABASE_URL`);
}

async function loadBinaries(): Promise<PgBinaries> {
  const require = createRequire(import.meta.url);
  const mainEntry = require.resolve("embedded-postgres");
  const platformEntry = createRequire(mainEntry).resolve(platformPackage());
  const mod = (await import(pathToFileURL(platformEntry).href)) as Partial<PgBinaries>;
  if (!mod.pg_ctl || !mod.initdb || !mod.postgres) throw new Error(`${platformPackage()} does not export pg_ctl/initdb/postgres paths`);
  return { pg_ctl: mod.pg_ctl, initdb: mod.initdb, postgres: mod.postgres };
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    // stdio 'ignore': pg_ctl's grandchild (postgres) would otherwise inherit our pipes and keep them open.
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true, detached: os.platform() === "win32" });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${path.basename(cmd)} ${args[0]} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

export function findFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

function readCredentials(baseDir: string): { user: string; password: string } {
  const file = path.join(baseDir, "credentials.json");
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8")) as { user?: string; password?: string };
    if (c.user && c.password) return { user: c.user, password: c.password };
  }
  const creds = { user: "buildparty", password: randomBytes(24).toString("base64url") };
  writeFileSync(file, JSON.stringify(creds), { mode: 0o600 });
  return creds;
}

function tailLog(file: string, lines = 15): string {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

function portFromPidFile(dataDir: string): number | null {
  try {
    // postmaster.pid line 4 is the port.
    const port = Number(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split(/\r?\n/)[3]);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

export async function startEmbeddedPostgres(options: EmbeddedPostgresOptions): Promise<EmbeddedPostgresHandle> {
  const log = options.logger;
  const baseDir = path.resolve(options.baseDir);
  const dataDir = path.join(baseDir, "data");
  const logFile = path.join(baseDir, "postgres.log");
  const database = options.database ?? "buildparty";
  const timeoutSec = options.startTimeoutSec ?? 60;
  mkdirSync(baseDir, { recursive: true });
  const bins = await loadBinaries();
  const creds = readCredentials(baseDir);

  // 1. initialise once ("already initialised" = PG_VERSION exists).
  let initMs = 0;
  if (!existsSync(path.join(dataDir, "PG_VERSION"))) {
    if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
      throw new Error(`${dataDir} exists but is not a PostgreSQL cluster (no PG_VERSION). Move it away or delete it.`);
    }
    const t0 = Date.now();
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    const ep = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: creds.user,
      password: creds.password,
      authMethod: "scram-sha-256",
      persistent: true,
      initdbFlags: ["--encoding=UTF8", "--locale=C", ...(options.fast ? ["--no-sync"] : [])],
      onLog: (m: string) => log?.debug("initdb", { out: m.trim() }),
      onError: (e: unknown) => log?.warn("initdb stderr", { err: e }),
    });
    await ep.initialise();
    initMs = Date.now() - t0;
    log?.info("embedded postgres initialised", { dataDir, ms: initMs });
  }

  // 2. reuse a server already running on this data dir.
  const t1 = Date.now();
  const status = await run(bins.pg_ctl, ["status", "-D", dataDir], 15_000);
  const runningPort = status === 0 ? portFromPidFile(dataDir) : null;
  if (runningPort !== null) {
    // Adopt a server orphaned by a process that died without stopping it (hard kill, crash, closed
    // terminal); leave it alone when its starter is still alive (e.g. `db:migrate` while `dev` runs).
    const adopt = !ownerAlive(baseDir);
    if (adopt) writeOwner(baseDir);
    const handle = makeHandle({ creds, port: runningPort, database, dataDir, owned: adopt, initMs, startMs: 0, bins });
    await ensureDatabase(handle.url.replace(/\/[^/]+$/, "/postgres"), database);
    log?.info(adopt ? "embedded postgres was orphaned; adopting it" : "embedded postgres already running (owned by another process); reusing", { port: runningPort });
    return handle;
  }

  // 3. start it.
  const port = options.port ?? (await findFreePort());
  const flags = [`-p ${port}`, "-c listen_addresses=127.0.0.1", "-c max_connections=100"];
  if (options.fast) flags.push("-c fsync=off", "-c synchronous_commit=off", "-c full_page_writes=off");
  const start = () => run(bins.pg_ctl, ["start", "-w", "-t", String(timeoutSec), "-D", dataDir, "-l", logFile, "-o", flags.join(" ")], (timeoutSec + 10) * 1000);
  let code = await start();
  if (code !== 0 && /lock file "postmaster\.pid" already exists/.test(tailLog(logFile, 5))) {
    // Stale lock file from a crashed run whose PID was reused: pg_ctl status said "not running".
    log?.warn("removing stale postmaster.pid and retrying");
    rmSync(path.join(dataDir, "postmaster.pid"), { force: true });
    code = await start();
  }
  if (code !== 0) throw new Error(`embedded PostgreSQL failed to start (pg_ctl exit ${code}). Last log lines:\n${tailLog(logFile)}`);
  const startMs = Date.now() - t1;
  writeOwner(baseDir);
  const handle = makeHandle({ creds, port, database, dataDir, owned: true, initMs, startMs, bins });
  await ensureDatabase(handle.url.replace(/\/[^/]+$/, "/postgres"), database);
  log?.info("embedded postgres started", { port, ms: startMs });
  return handle;
}

/** `<baseDir>/owner.pid`: pid of the process responsible for stopping the server. */
function writeOwner(baseDir: string): void {
  writeFileSync(path.join(baseDir, "owner.pid"), String(process.pid));
}

function ownerAlive(baseDir: string): boolean {
  try {
    const pid = Number(readFileSync(path.join(baseDir, "owner.pid"), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeHandle(a: {
  creds: { user: string; password: string };
  port: number;
  database: string;
  dataDir: string;
  owned: boolean;
  initMs: number;
  startMs: number;
  bins: PgBinaries;
}): EmbeddedPostgresHandle {
  let stopped = false;
  return {
    url: `postgres://${encodeURIComponent(a.creds.user)}:${encodeURIComponent(a.creds.password)}@127.0.0.1:${a.port}/${a.database}`,
    port: a.port,
    database: a.database,
    dataDir: a.dataDir,
    owned: a.owned,
    initMs: a.initMs,
    startMs: a.startMs,
    async stop() {
      if (!a.owned || stopped) return;
      stopped = true;
      const code = await run(a.bins.pg_ctl, ["stop", "-D", a.dataDir, "-m", "fast", "-w", "-t", "30"], 40_000);
      if (code !== 0) await run(a.bins.pg_ctl, ["stop", "-D", a.dataDir, "-m", "immediate", "-w", "-t", "15"], 20_000);
      rmSync(path.join(path.dirname(a.dataDir), "owner.pid"), { force: true });
    },
  };
}

async function ensureDatabase(adminUrl: string, database: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const r = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (r.rowCount === 0) {
      try {
        await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
      } catch (err) {
        if ((err as { code?: string }).code !== "42P04") throw err; // created concurrently
      }
    }
  } finally {
    await client.end();
  }
}

export const embeddedPostgresDir = (dataDir: string) => path.join(dataDir, "postgres");
