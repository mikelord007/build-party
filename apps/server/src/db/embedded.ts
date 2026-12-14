import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
 * - `initdb` runs through `EmbeddedPostgres.initialise()` (password file handling, locale), except on
 *   Windows, where the same invocation is spawned here with `windowsHide` (the library cannot hide it).
 * - Every child process is spawned with `windowsHide: true` and never `detached` (on Windows a detached
 *   process has no console, so the console programs it starts open visible windows).
 * - The server is started and stopped with `pg_ctl` rather than the library's `start()/stop()`: on
 *   Windows the library stops the server with `taskkill /f /t` (an unclean, forced kill that leaves
 *   crash recovery for the next start), whereas `pg_ctl stop -m fast` shuts down cleanly.
 * - A cluster that is already running on the same data dir (another dev process, `db:migrate` while
 *   `dev` runs) is reused, never started twice; only the process that started it stops it.
 * - `pg_ctl` exits after starting the postmaster, so the postmaster is NOT in the owner's process
 *   tree: a hard kill of the owner (task-manager / tool timeout / `taskkill /T`) never reaches it.
 *   Three layers stop leaks: (1) `stop()` is awaited by every owner; (2) an owned cluster registers a
 *   synchronous `process.on("exit")` fallback (and SIGINT/SIGTERM/SIGHUP/SIGBREAK when nothing else
 *   handles them) that stops the postmaster named in `postmaster.pid` (`pg_ctl stop -m immediate`,
 *   then `taskkill /F /T` on Windows); (3) starting a cluster in the temp dir first sweeps stale
 *   `bp-*` temp clusters (see {@link sweepStaleTempClusters}).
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

export interface PgBinaries {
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
    // Not `detached`: on Windows that is DETACHED_PROCESS, which overrides windowsHide's CREATE_NO_WINDOW,
    // so pg_ctl ran without a console and the `cmd.exe /C postgres` it starts allocated a new, VISIBLE
    // console window for the life of the server. windowsHide + no inherited stdio gives pg_ctl its own
    // hidden console instead; postgres inherits it, and it stays separate from the caller's console
    // (a Ctrl+C in the terminal still does not reach the server).
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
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

/**
 * `initdb` exactly as `EmbeddedPostgres.initialise()` runs it on Windows (same flags, password file in
 * the temp dir, LC_MESSAGES=C), but with `windowsHide` so neither initdb nor the postgres processes it
 * starts open a console window.
 */
async function initdbHidden(initdb: string, o: { dataDir: string; user: string; password: string; flags: string[]; logger?: Logger }): Promise<void> {
  const locale = "C"; // the library's choice on Windows (`locale -a` does not exist there)
  const passwordFile = path.join(os.tmpdir(), `pg-password-${randomBytes(6).readUIntLE(0, 6).toString(36)}`);
  writeFileSync(passwordFile, `${o.password}\n`, { mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        initdb,
        [`--pgdata=${o.dataDir}`, "--auth=scram-sha-256", `--username=${o.user}`, `--pwfile=${passwordFile}`, `--lc-messages=${locale}`, ...o.flags],
        { env: { ...process.env, LC_MESSAGES: locale }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      let stderr = "";
      child.stdout.on("data", (b: Buffer) => o.logger?.debug("initdb", { out: b.toString("utf8").trim() }));
      child.stderr.on("data", (b: Buffer) => {
        const m = b.toString("utf8");
        stderr += m;
        o.logger?.debug("initdb", { out: `[STDERR] ${m}`.trim() });
      });
      child.on("error", reject);
      child.on("close", (code, signal) =>
        code === 0 ? resolve() : reject(new Error(`Postgres init script failed (code: ${code ?? "null"}, signal: ${signal ?? "null"}). ERROR OUTPUT: ${stderr}`)),
      );
    });
  } finally {
    rmSync(passwordFile, { force: true });
  }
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
  if (isInside(os.tmpdir(), baseDir)) {
    try {
      const swept = sweepStaleTempClusters({ bins, keep: baseDir, logger: log });
      if (swept.removed.length || swept.stopped.length) log?.info("swept stale temp PostgreSQL clusters", { removed: swept.removed.length, stopped: swept.stopped.length });
    } catch (err) {
      log?.warn("temp cluster sweep failed", { err: String(err) });
    }
  }
  const creds = readCredentials(baseDir);

  // 1. initialise once ("already initialised" = PG_VERSION exists).
  let initMs = 0;
  if (!existsSync(path.join(dataDir, "PG_VERSION"))) {
    if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
      throw new Error(`${dataDir} exists but is not a PostgreSQL cluster (no PG_VERSION). Move it away or delete it.`);
    }
    const t0 = Date.now();
    const initdbFlags = ["--encoding=UTF8", "--locale=C", ...(options.fast ? ["--no-sync"] : [])];
    if (os.platform() === "win32") {
      // The library spawns initdb without windowsHide (and has no option for it); initdb in turn runs
      // postgres several times. Same invocation as EmbeddedPostgres.initialise() on Windows, hidden.
      await initdbHidden(bins.initdb, { dataDir, user: creds.user, password: creds.password, flags: initdbFlags, logger: log });
    } else {
      const { default: EmbeddedPostgres } = await import("embedded-postgres");
      const ep = new EmbeddedPostgres({
        databaseDir: dataDir,
        user: creds.user,
        password: creds.password,
        authMethod: "scram-sha-256",
        persistent: true,
        initdbFlags,
        onLog: (m: string) => log?.debug("initdb", { out: m.trim() }),
        onError: (e: unknown) => log?.warn("initdb stderr", { err: e }),
      });
      await ep.initialise();
    }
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
  const fallback = a.owned ? installExitFallback(a.bins, a.dataDir) : null;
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
      // Children (checkpointer, io_workers, ...) are captured first: once the postmaster is gone they
      // can no longer be found by parent pid, and an orphaned io_worker has been seen surviving a stop.
      const children = capturePostmasterChildren(a.dataDir);
      try {
        const code = await run(a.bins.pg_ctl, ["stop", "-D", a.dataDir, "-m", "fast", "-w", "-t", "30"], 40_000).catch(() => -1);
        if (code !== 0) await run(a.bins.pg_ctl, ["stop", "-D", a.dataDir, "-m", "immediate", "-w", "-t", "15"], 20_000).catch(() => -1);
        // Still there (pg_ctl could not signal it): kill the postmaster and its children by pid.
        if (postmasterAlive(a.dataDir)) killPostmasterSync(a.bins, a.dataDir, children);
        else killSurvivingChildren(children);
      } finally {
        fallback?.dispose();
        rmSync(path.join(path.dirname(a.dataDir), "owner.pid"), { force: true });
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Leak protection: exit fallback, pid helpers, stale temp cluster sweep
// ---------------------------------------------------------------------------------------------

const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;
const SIGNAL_EXIT_CODE: Record<(typeof EXIT_SIGNALS)[number], number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 149 };

/**
 * Synchronous last-resort stop for an owned cluster: on process exit (any `process.exit`, normal end)
 * and on termination signals that nobody else handles. Signals that another listener handles (e.g.
 * `scripts/serve.ts` runs its graceful close) are left to it; the exit hook still covers the end.
 * Cannot help against a hard kill (TerminateProcess / SIGKILL); the temp sweep covers that.
 */
function installExitFallback(bins: PgBinaries, dataDir: string): { dispose(): void } {
  let done = false;
  const onExit = () => {
    if (done) return;
    done = true;
    try {
      if (postmasterAlive(dataDir)) killPostmasterSync(bins, dataDir, capturePostmasterChildren(dataDir));
    } catch {
      /* exiting anyway */
    }
  };
  const onSignal = (sig: (typeof EXIT_SIGNALS)[number]) => {
    if (process.listenerCount(sig) > 1) return; // someone else owns shutdown; the exit hook remains
    onExit();
    process.exit(SIGNAL_EXIT_CODE[sig]);
  };
  const handlers = EXIT_SIGNALS.map((sig) => [sig, () => onSignal(sig)] as const);
  process.on("exit", onExit);
  for (const [sig, h] of handlers) {
    try {
      process.on(sig, h);
    } catch {
      /* signal not supported on this platform */
    }
  }
  return {
    dispose() {
      done = true;
      process.off("exit", onExit);
      for (const [sig, h] of handlers) process.off(sig, h);
    },
  };
}

/** PID of the postmaster from `<dataDir>/postmaster.pid` (line 1), or null. */
export function postmasterPid(dataDir: string): number | null {
  try {
    const pid = Number(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Running postgres PIDs (Windows: one `tasklist` call; elsewhere null = use kill(pid, 0)). */
function postgresPids(): Set<number> | null {
  if (os.platform() !== "win32") return null;
  const r = spawnSync("tasklist", ["/FI", "IMAGENAME eq postgres.exe", "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const pids = new Set<number>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^"postgres\.exe","(\d+)"/i.exec(line.trim());
    if (m) pids.add(Number(m[1]));
  }
  return pids;
}

/** True when the pid in postmaster.pid is a live (postgres) process. PID reuse by a non-postgres process reads as dead on Windows. */
function postmasterAlive(dataDir: string, pg: Set<number> | null = postgresPids()): boolean {
  const pid = postmasterPid(dataDir);
  if (pid === null) return false;
  return pg ? pg.has(pid) : pidAlive(pid);
}

/**
 * Stop the postmaster of `dataDir` synchronously: pg_ctl immediate, then kill the pid (tree on Windows),
 * then any of the previously captured `children` that survived. Pass children captured BEFORE the stop.
 */
function killPostmasterSync(bins: PgBinaries | null, dataDir: string, children: PostgresChild[] = capturePostmasterChildren(dataDir)): void {
  try {
    if (bins) spawnSync(bins.pg_ctl, ["stop", "-D", dataDir, "-m", "immediate", "-w", "-t", "10"], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    const pid = postmasterPid(dataDir);
    if (pid === null || !postmasterAlive(dataDir)) return;
    if (os.platform() === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  } finally {
    killSurvivingChildren(children);
  }
}

/** A postgres child process of a postmaster, identified by pid + creation time (guards against pid reuse). */
export interface PostgresChild {
  pid: number;
  /** Process start marker as reported by the OS (Windows CreationDate / ps lstart); null if unknown. */
  started: string | null;
}

/** Live postgres processes whose parent is `ppid` (Windows: CIM; elsewhere: ps). Never throws. */
export function postgresChildrenOf(ppid: number): PostgresChild[] {
  try {
    if (os.platform() === "win32") {
      const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Math.trunc(ppid)} AND Name='postgres.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))" }`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
      if (r.status !== 0 || typeof r.stdout !== "string") return [];
      return parseChildLines(r.stdout);
    }
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm=,lstart="], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    if (r.status !== 0 || typeof r.stdout !== "string") return [];
    const out: PostgresChild[] = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (m && Number(m[2]) === ppid && /postgres/.test(m[3]!)) out.push({ pid: Number(m[1]), started: m[4]!.trim() || null });
    }
    return out;
  } catch {
    return [];
  }
}

function parseChildLines(stdout: string): PostgresChild[] {
  const out: PostgresChild[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+)\s*(\S*)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), started: m[2] || null });
  }
  return out;
}

/** Children of the postmaster running on `dataDir` (empty when none is running). */
function capturePostmasterChildren(dataDir: string): PostgresChild[] {
  const pid = postmasterPid(dataDir);
  if (pid === null || !postmasterAlive(dataDir)) return [];
  return postgresChildrenOf(pid);
}

/** All running postgres processes -> start marker (one OS query). Null when the query failed. */
function postgresStartMarkers(): Map<number, string | null> | null {
  try {
    if (os.platform() === "win32") {
      const script = `Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))" }`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
      if (r.status !== 0 || typeof r.stdout !== "string") return null;
      return new Map(parseChildLines(r.stdout).map((c) => [c.pid, c.started] as const));
    }
    const r = spawnSync("ps", ["-A", "-o", "pid=,comm=,lstart="], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    if (r.status !== 0 || typeof r.stdout !== "string") return null;
    const out = new Map<number, string | null>();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (m && /postgres/.test(m[2]!)) out.set(Number(m[1]), m[3]!.trim() || null);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Kill captured postgres children that outlived their postmaster. A pid is only killed while it is still
 * a postgres process with the same start marker as when captured, so a reused pid is never touched.
 * Returns the pids killed.
 */
export function killSurvivingChildren(children: PostgresChild[]): number[] {
  const killed: number[] = [];
  if (children.length === 0) return killed;
  const markers = postgresStartMarkers();
  if (!markers) return killed; // cannot verify identity: never kill blind
  for (const c of children) {
    if (!markers.has(c.pid)) continue; // gone, or no longer postgres
    const now = markers.get(c.pid) ?? null;
    if (c.started && now && c.started !== now) continue; // pid reused
    if (os.platform() === "win32") spawnSync("taskkill", ["/F", "/PID", String(c.pid)], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    else {
      try {
        process.kill(c.pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    killed.push(c.pid);
  }
  return killed;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function readPid(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export interface SweepResult {
  /** Temp dirs removed (their postmaster was dead or was an orphan we stopped). */
  removed: string[];
  /** Orphaned postmasters stopped (alive, but the owner process recorded in owner.pid is gone). */
  stopped: string[];
  /** Dirs left alone because a live owner / live postmaster uses them (or they are too new to judge). */
  kept: string[];
}

/**
 * Also removes `bp-agent*` test scratch dirs untouched for `agentMinAgeMs` (default 6 h).
 *
 * Remove stale `bp-*` temp dirs that hold an embedded PostgreSQL cluster (test runs: `bp-server-test-pg-*`;
 * e2e: `bp-e2e-*` with the cluster under `postgres/`). A dir is only touched when nothing uses it:
 * - postmaster dead (no postmaster.pid, or its pid is not a running postgres) AND the owner process in
 *   `owner.pid` is dead (or, with no owner.pid, the dir is older than `minAgeMs`, so an initdb in
 *   progress is never touched) -> the dir is deleted;
 * - postmaster alive but its recorded owner is dead (the owner was hard-killed: nothing can ever stop
 *   it any more) -> the postmaster is stopped, then the dir is deleted;
 * - a live owner, or a live postmaster without an owner record -> left alone.
 */
export function sweepStaleTempClusters(o: { tmpDir?: string; keep?: string; logger?: Logger; minAgeMs?: number; agentMinAgeMs?: number; bins?: PgBinaries | null } = {}): SweepResult {
  const tmp = o.tmpDir ?? os.tmpdir();
  const minAge = o.minAgeMs ?? 10 * 60_000;
  const agentMinAge = o.agentMinAgeMs ?? 6 * 3600_000;
  const out: SweepResult = { removed: [], stopped: [], kept: [] };
  let names: string[];
  try {
    names = readdirSync(tmp).filter((n) => n.startsWith("bp-"));
  } catch {
    return out;
  }
  const keep = o.keep ? path.resolve(o.keep) : null;
  let pg: Set<number> | null | undefined;
  for (const name of names.slice(0, 2000)) {
    const dir = path.join(tmp, name);
    if (keep && (keep === dir || isInside(dir, keep))) continue;
    const base = [dir, path.join(dir, "postgres")].find((b) => existsSync(path.join(b, "data", "PG_VERSION")));
    if (!base) {
      // Agent test scratch / disk dirs (`bp-agent-*`, incl. `bp-agent-scratch2-*`) hold no server; they
      // leak when a test process dies before teardown. Removed only when nothing in them changed for a
      // long time (a run in progress keeps touching its dirs).
      if (name.startsWith("bp-agent") && staleAgentDir(dir, agentMinAge)) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          out.removed.push(dir);
        } catch (err) {
          o.logger?.warn("could not remove stale agent temp dir", { dir, err: String(err) });
        }
      }
      continue; // otherwise not a cluster dir: not ours to judge
    }
    const dataDir = path.join(base, "data");
    pg ??= postgresPids();
    const owner = readPid(path.join(base, "owner.pid"));
    const ownerAlive = owner !== null && (owner === process.pid || pidAlive(owner));
    const pmAlive = postmasterAlive(dataDir, pg);
    // Age = time since the last sign of life (dir entries, server log, pg_control at shutdown).
    let newest = 0;
    for (const f of [dir, base, dataDir, path.join(base, "postgres.log"), path.join(dataDir, "global", "pg_control"), path.join(dataDir, "postmaster.pid")]) {
      try {
        newest = Math.max(newest, statSync(f).mtimeMs);
      } catch {
        /* missing */
      }
    }
    if (newest === 0) continue;
    const ageMs = Date.now() - newest;
    if (ownerAlive || (owner === null && (pmAlive || ageMs < minAge))) {
      out.kept.push(dir);
      continue;
    }
    if (pmAlive) {
      killPostmasterSync(o.bins ?? null, dataDir);
      if (postmasterAlive(dataDir)) {
        out.kept.push(dir);
        o.logger?.warn("could not stop orphaned temp postgres", { dir });
        continue;
      }
      out.stopped.push(dir);
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      out.removed.push(dir);
    } catch (err) {
      o.logger?.warn("could not remove stale temp cluster", { dir, err: String(err) });
    }
  }
  return out;
}

/** True when `dir` and its direct entries were all last modified more than `minAgeMs` ago. */
function staleAgentDir(dir: string, minAgeMs: number): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    let newest = statSync(dir).mtimeMs;
    for (const e of readdirSync(dir).slice(0, 500)) {
      try {
        newest = Math.max(newest, statSync(path.join(dir, e)).mtimeMs);
      } catch {
        /* vanished */
      }
    }
    return Date.now() - newest >= minAgeMs;
  } catch {
    return false;
  }
}

/**
 * Stop whatever postmaster runs on `<baseDir>/data`, whoever started it (harness fallback after a
 * hard kill of the owning server process). Returns true when nothing is left running.
 */
export async function stopEmbeddedPostgresAt(baseDir: string): Promise<boolean> {
  const dataDir = path.join(path.resolve(baseDir), "data");
  if (!postmasterAlive(dataDir)) return true;
  const children = capturePostmasterChildren(dataDir);
  const bins = await loadBinaries().catch(() => null);
  killPostmasterSync(bins, dataDir, children);
  return !postmasterAlive(dataDir);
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
