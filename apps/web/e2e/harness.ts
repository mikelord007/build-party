/**
 * Real-server harness for the e2e suite: spawns `scripts/serve.ts` (API + rooms + asset gateway +
 * the built web app on ONE port) with a temp data dir, local storage, the fixture agent and
 * procedural assets. The repo-root .env is still read for anything unset, but these always win, so
 * no live key is ever used by tests.
 *
 * Stopping closes the child's stdin (BP_STOP_ON_STDIN_END=1) so it shuts down cleanly (embedded
 * PostgreSQL included); a hard kill follows only if it hangs (60 s). Windows has no SIGTERM for children.
 * After the child exits, any PostgreSQL still running on the data dir is stopped as well.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX = path.join(REPO, "apps", "server", "node_modules", "tsx", "dist", "cli.mjs");

export function freePortSync(): number {
  const out = execFileSync(process.execPath, ["-e", "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8", windowsHide: true });
  const m = out.match(/(\d{2,5})\s*$/);
  if (!m) throw new Error(`could not find a free port (${out.trim().slice(0, 200)})`);
  return Number(m[1]);
}

/** Async variant for use inside tests (no child process). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("no port"))));
    });
  });
}

/**
 * `stopEmbeddedPostgresAt` from the server's `src/db/embedded.ts`, loaded lazily (the web package does
 * not depend on the server package; the module resolves `pg` from the server's own node_modules).
 */
async function stopEmbeddedPostgresAt(baseDir: string): Promise<boolean> {
  const mod = (await import(pathToFileURL(path.join(REPO, "apps", "server", "src", "db", "embedded.ts")).href)) as { stopEmbeddedPostgresAt(baseDir: string): Promise<boolean> };
  return mod.stopEmbeddedPostgresAt(baseDir);
}

export interface TestServer {
  url: string;
  port: number;
  dataDir: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

export async function startTestServer(opts: { port: number; dataDir: string; logFile?: string; env?: Record<string, string> }): Promise<TestServer> {
  mkdirSync(opts.dataDir, { recursive: true });
  const url = `http://127.0.0.1:${opts.port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "development",
    PORT: String(opts.port),
    HOST: "127.0.0.1",
    APP_ORIGIN: url,
    ALLOWED_ORIGINS: url,
    DATA_DIR: opts.dataDir,
    STORAGE_PROVIDER: "local",
    AI_PROVIDER: "fixture",
    ASSET_PROVIDER: "procedural",
    LOG_LEVEL: "warn",
    BP_STOP_ON_STDIN_END: "1",
    ...opts.env,
  };
  const child = spawn(process.execPath, [TSX, "--conditions=@buildparty/source", path.join(REPO, "scripts", "serve.ts")], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const log = opts.logFile ? createWriteStream(opts.logFile, { flags: "a" }) : null;
  let out = "";
  const up = new Promise<void>((resolve, reject) => {
    const onData = (d: Buffer) => {
      const s = d.toString("utf8");
      log?.write(s);
      out = (out + s).slice(-8000);
      if (out.includes("Build Party is up")) resolve();
      if (out.includes("startup failed")) reject(new Error(`server failed to start:\n${out.slice(-2000)}`));
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.once("exit", (code) => reject(new Error(`server exited early (${code}):\n${out.slice(-2000)}`)));
  });
  await Promise.race([up, new Promise((_, rej) => setTimeout(() => rej(new Error(`server did not start in time:\n${out.slice(-2000)}`)), 240_000))]);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.stdin!.end();
      // A clean shutdown (rooms, jobs, embedded PostgreSQL) can be slow on a loaded machine.
      const t = setTimeout(() => child.kill(), 60_000);
      await exited;
      clearTimeout(t);
    }
    // The child has exited. If it was hard-killed (or its shutdown failed) its embedded PostgreSQL
    // would be left running on our data dir: stop it (and its children) explicitly.
    await stopEmbeddedPostgresAt(path.join(opts.dataDir, "postgres")).catch(() => false);
    log?.end();
  };
  return { url, port: opts.port, dataDir: opts.dataDir, child, stop };
}
