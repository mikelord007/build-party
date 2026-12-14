/**
 * `pnpm share`: run Build Party on THIS PC and share it through a tunnel.
 *
 *   pnpm share                                           Cloudflare quick tunnel (random https://*.trycloudflare.com)
 *   pnpm share --url https://<your-name>.ngrok-free.dev   ngrok with your static domain (--tunnel ngrok;
 *                                                          or put SHARE_URL=... in .env and run `pnpm share`)
 *   pnpm share --tunnel none --url https://your.host      you run the tunnel / proxy yourself
 *
 * What it does: builds apps/web/dist if missing or stale, then runs the single-process server
 * (scripts/serve.ts: API + rooms + assets + web app on one port) with NODE_ENV=production,
 * HOST=127.0.0.1, TRUST_PROXY=1 and APP_ORIGIN=<public https URL>, in non-hosted mode with the embedded
 * PostgreSQL under .data, and starts the tunnel. SESSION_SECRET comes from the environment / .env, or
 * from the persisted development secret file (<DATA_DIR>/session-secret, created if missing). It prints
 * the real modes and spend caps from the server's own config loader (never secret values).
 * DAILY_SPEND_CAP_GLOBAL_USD defaults to 2 for this command when unset. Ctrl+C stops both processes.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, DEFAULT_DATA_DIR, loadConfig } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { buildServerEnv, formatRows, installHint, parseCloudflaredUrl, parseShareArgs, resolveBinary, SHARE_USAGE, ShareError, tunnelCommand, webDistIsStale } from "./share-lib.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";

const children: ChildProcess[] = [];
let server: ChildProcess | null = null;
let tunnel: ChildProcess | null = null;
let stopping = false;

const out = (s: string) => process.stdout.write(`${s}\n`);
const err = (s: string) => process.stderr.write(`${s}\n`);

/** Absolute path of `bin` (PATH, then known install locations), or null. */
function findBinary(bin: string): string | null {
  return resolveBinary(bin, {
    env: process.env,
    platform: process.platform,
    isFile: (p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    },
  });
}

function newestMtime(p: string): number {
  if (!existsSync(p)) return 0;
  const st = statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const e of readdirSync(p, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = path.join(e.parentPath, e.name);
    if (full.includes(`${path.sep}node_modules${path.sep}`)) continue;
    try {
      newest = Math.max(newest, statSync(full).mtimeMs);
    } catch {
      /* removed meanwhile */
    }
  }
  return newest;
}

/** apps/web/dist is stale when anything the web build reads is newer than dist/index.html. */
function webNeedsBuild(): { stale: boolean; reason: string } {
  const index = path.join(ROOT, "apps", "web", "dist", "index.html");
  const built = existsSync(index) ? statSync(index).mtimeMs : null;
  const web = path.join(ROOT, "apps", "web");
  const inputs = [path.join(web, "src"), path.join(web, "public"), path.join(web, "index.html"), path.join(web, "vite.config.ts"), path.join(web, "package.json")];
  const pkgs = path.join(ROOT, "packages");
  if (existsSync(pkgs)) for (const p of readdirSync(pkgs)) inputs.push(path.join(pkgs, p, "src"));
  const newest = Math.max(0, ...inputs.map(newestMtime));
  if (built === null) return { stale: true, reason: "apps/web/dist is missing" };
  return { stale: webDistIsStale(built, newest), reason: "web sources changed since the last build" };
}

function buildWeb(): void {
  // Under `pnpm share`, npm_execpath is pnpm's own CLI (run it on the pinned Node); otherwise npx.
  const pnpm = process.env["npm_execpath"];
  const args = ["--filter", "@buildparty/web", "run", "build"];
  const r = pnpm && /pnpm/i.test(pnpm)
    ? spawnSync(process.execPath, [pnpm, ...args], { cwd: ROOT, stdio: "inherit", windowsHide: true })
    : spawnSync(WIN ? "npx.cmd" : "npx", ["pnpm@10.34.10", ...args], { cwd: ROOT, stdio: "inherit", shell: WIN, windowsHide: true });
  if (r.status !== 0) throw new ShareError("The web build failed (see above). Fix it, or run with --no-build to serve the existing apps/web/dist.");
}

/** SESSION_SECRET from env/.env, else the persisted development secret (same file the dev server uses). */
function sessionSecret(env: NodeJS.ProcessEnv): { secret: string; source: string } {
  const s = env["SESSION_SECRET"]?.trim();
  if (s) {
    if (s.length < 32) throw new ShareError("SESSION_SECRET is set but shorter than 32 characters.");
    return { secret: s, source: "SESSION_SECRET (env / .env)" };
  }
  const dataDir = env["DATA_DIR"]?.trim() ? path.resolve(env["DATA_DIR"]!.trim()) : DEFAULT_DATA_DIR;
  const file = path.join(dataDir, "session-secret");
  try {
    const v = readFileSync(file, "utf8").trim();
    if (v.length >= 32) return { secret: v, source: `persisted dev secret (${path.relative(ROOT, file)})` };
  } catch {
    /* create below */
  }
  mkdirSync(dataDir, { recursive: true });
  const v = randomBytes(48).toString("base64url");
  writeFileSync(file, `${v}\n`, { mode: 0o600 });
  return { secret: v, source: `new dev secret saved to ${path.relative(ROOT, file)}` };
}

function pipeLines(child: ChildProcess, name: string, onLine?: (line: string) => void): void {
  const pipe = (stream: NodeJS.ReadableStream | null, to: NodeJS.WriteStream) => {
    if (!stream) return;
    let buf = "";
    stream.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        to.write(`[${name}] ${line}\n`);
        onLine?.(line);
      }
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
}

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (WIN) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGTERM");
}

const exited = (child: ChildProcess, ms: number) =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
  });

async function stop(code = 0, why = "stopping"): Promise<void> {
  if (stopping) return;
  stopping = true;
  out(`\n  ${why}: stopping the tunnel and the server...`);
  if (tunnel) {
    killTree(tunnel);
    await exited(tunnel, 5_000);
  }
  if (server) {
    // Clean stop first (rooms flush, embedded PostgreSQL shuts down), then the whole tree by force.
    server.stdin?.end();
    if (!(await exited(server, 20_000))) {
      err("  server did not stop within 20 s; killing its process tree");
      killTree(server);
      await exited(server, 5_000);
    }
  }
  for (const c of children) killTree(c);
  out("  stopped.");
  process.exit(code);
}

async function waitHealthy(port: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopping) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function startTunnel(bin: string, args: string[], onLine?: (line: string) => void): ChildProcess {
  const exe = findBinary(bin);
  if (!exe) throw new ShareError(installHint(bin));
  const child = spawn(exe, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(child);
  pipeLines(child, bin, onLine);
  child.on("error", (e) => {
    err(`[${bin}] failed to start: ${e.message}`);
    void stop(1, `${bin} failed`);
  });
  child.on("exit", (code) => {
    if (!stopping) {
      err(`[${bin}] exited (${code ?? "signal"}). The game is no longer reachable from the internet.`);
      void stop(1, `${bin} exited`);
    }
  });
  return child;
}

async function main(): Promise<void> {
  // Repo .env into process.env first (env vars win; values are never printed), so SHARE_URL /
  // SHARE_FRONT_DOOR / PORT can live in .env and `pnpm share` needs no arguments.
  loadDotEnv();
  const args = parseShareArgs(process.argv.slice(2), process.env);
  if (args.help) {
    out(SHARE_USAGE);
    return;
  }
  process.on("SIGINT", () => void stop(0, "Ctrl+C"));
  process.on("SIGTERM", () => void stop(0, "SIGTERM"));
  process.on("SIGBREAK", () => void stop(0, "Ctrl+Break"));
  // Smoke tests / supervisors: closing share's stdin stops everything (Windows has no SIGTERM for children).
  if (process.env["SHARE_STOP_ON_STDIN_END"] === "1") {
    process.stdin.on("end", () => void stop(0, "stdin closed"));
    process.stdin.resume();
  }

  if (!args.noBuild) {
    const need = webNeedsBuild();
    if (need.stale) {
      out(`  Building the web app (${need.reason})...`);
      buildWeb();
    }
  } else if (!existsSync(path.join(ROOT, "apps", "web", "dist", "index.html"))) {
    throw new ShareError("--no-build, but apps/web/dist/index.html does not exist. Run without --no-build.");
  }

  // Cloudflare quick tunnels choose the URL: start the tunnel first and read it from its output.
  let origin = args.url;
  if (args.tunnel === "cloudflare") {
    const cmd = tunnelCommand("cloudflare", null, args.port)!;
    out("  Starting a Cloudflare quick tunnel (waiting for its https://*.trycloudflare.com URL)...");
    origin = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new ShareError("cloudflared printed no https://*.trycloudflare.com URL within 60 s (see its output above).")), 60_000);
      tunnel = startTunnel(cmd.bin, cmd.args, (line) => {
        const u = parseCloudflaredUrl(line);
        if (u) {
          clearTimeout(t);
          resolve(u);
        }
      });
    });
  }
  if (!origin) throw new ShareError("No public URL.");

  const secret = sessionSecret(process.env);
  const env = buildServerEnv(process.env, { origin, port: args.port, sessionSecret: secret.secret });
  // The server's own loader decides the real modes and caps (and fails early with value-free messages).
  let config;
  try {
    config = loadConfig(env, { persistDevSecret: false }).config;
  } catch (e) {
    throw new ShareError(e instanceof ConfigError ? e.message : String(e));
  }
  const q = config.quotas;
  const summary: [string, string][] = [
    ["Mode", `production, not hosted (TRUST_PROXY=${config.trustProxy}, bound to ${config.host}:${config.port})`],
    ["Database", config.database.url ? "external DATABASE_URL" : `embedded PostgreSQL in ${path.relative(ROOT, path.join(config.dataDir, "postgres")) || config.dataDir}`],
    ["Session secret", secret.source],
    ["Cookies", `${config.session.cookieName}${config.session.cookieSecure ? " (Secure, HttpOnly, SameSite=Lax)" : ""}`],
    ["Storage", config.storage.provider === "archil" ? `archil (region ${config.storage.archilRegion ?? "?"})` : "local disk (.data/disks), not Archil"],
    ["AI", config.ai.provider === "fixture" ? "fixture (scripted rules, NOT an AI model)" : `${config.ai.provider}${config.ai.model ? ` (${config.ai.model})` : " (provider default model)"}`],
    ["Assets", config.assets.provider === "meshy" ? "meshy (text/image to 3D, paid)" : "procedural (no external service)"],
    ["Spend caps", `global $${q.dailySpendCapGlobalUsd}/day${env["DAILY_SPEND_CAP_GLOBAL_USD"] === "2" && !process.env["DAILY_SPEND_CAP_GLOBAL_USD"] ? " (share default)" : ""}, per user $${q.dailySpendCapPerUserUsd}/day; confirm above $${q.highCostConfirmUsd} or ${q.highCostConfirmGenerations} generations`],
    ["Quotas", `${q.generationsPerUserPerDay} generations/user/day, ${q.generationsPerWorldPerDay}/world/day`],
  ];
  out(`\n  Build Party share settings\n${formatRows(summary)}\n`);

  // The server: same launcher as the root `start` script, on this (pinned) Node.
  const tsx = path.join(ROOT, "apps", "server", "node_modules", "tsx", "dist", "cli.mjs");
  server = spawn(process.execPath, [tsx, "--conditions=@buildparty/source", "scripts/serve.ts"], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  children.push(server);
  pipeLines(server, "server");
  server.on("exit", (code) => {
    if (!stopping) {
      err(`[server] exited (${code ?? "signal"}).`);
      void stop(code ?? 1, "server exited");
    }
  });
  if (!(await waitHealthy(args.port, 180_000))) throw new ShareError(`The server did not answer http://127.0.0.1:${args.port}/api/health within 3 minutes (see its log above).`);

  if (args.tunnel === "ngrok") {
    const cmd = tunnelCommand("ngrok", origin, args.port)!;
    tunnel = startTunnel(cmd.bin, cmd.args);
  }

  const rows: [string, string][] = [
    ["Share this link", origin],
    ["Local check", `http://127.0.0.1:${args.port}/api/health (sign-in cookies only work on the https link)`],
    ["Tunnel", args.tunnel === "none" ? `none: point your tunnel/proxy at http://127.0.0.1:${args.port} (forward WebSocket upgrades for /rooms)` : args.tunnel === "ngrok" ? `ngrok -> 127.0.0.1:${args.port}` : `cloudflared quick tunnel -> 127.0.0.1:${args.port} (new URL every run)`],
  ];
  if (args.frontDoor) {
    rows.push(["Front door", `${args.frontDoor}  (friendly page when this PC is off; it only calls ${origin}/api/health/public)`]);
    rows.push(["", `point it at this game: pnpm run front-door:config ${origin}  then redeploy deploy/front-door`]);
  } else {
    rows.push(["Front door", `optional: deploy deploy/front-door (pnpm run front-door:config ${origin}) and pass --front-door <its url>`]);
  }
  if (args.tunnel === "ngrok") rows.push(["Note", "free ngrok domains show visitors a one-time ngrok notice page before the game"]);
  rows.push(["Stop", "Ctrl+C (stops the tunnel and the server)"]);
  out(`\n  Build Party is shared\n${formatRows(rows)}\n`);
  out("SHARE_READY"); // machine-readable marker for smoke tests
}

main().catch((e) => {
  err(`\nshare: ${e instanceof ShareError ? e.message : e instanceof Error ? e.message : String(e)}\n`);
  void stop(1, "error");
});
