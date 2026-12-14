/**
 * `pnpm dev`: the whole stack for development in one command.
 *
 *   server  tsx watch apps/server/src/main.ts on PORT (default 2567): embedded PostgreSQL + migrations,
 *           REST API, Colyseus rooms, asset gateway (reads the repo-root .env; env vars win)
 *   web     Vite on http://localhost:5173, proxying /api and the /rooms WebSocket to the server,
 *           so the browser sees one origin (cookies + CSRF origin checks work as in production)
 *
 * When both are up it prints what is actually running (from GET /api/config/public), never secrets.
 * Ctrl+C stops both.
 */
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env["PORT"] ?? 2567);
const WEB_PORT = Number(process.env["BP_WEB_PORT"] ?? 5173);
const server = `http://127.0.0.1:${PORT}`;
const web = `http://localhost:${WEB_PORT}`;

const children: ChildProcess[] = [];
let stopping = false;

function run(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onLine?: (line: string) => void): ChildProcess {
  // windowsHide: never open a console window. The extra inherited fd (our stderr as the child's fd 3,
  // unused by it) keeps the children on OUR console: with no inherited stdio, Windows would give each a
  // separate hidden console, Ctrl+C would no longer reach tsx's server process (it would outlive us,
  // with its PostgreSQL) and stop() could only hard-kill the direct child.
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe", 2], windowsHide: true });
  children.push(child);
  const pipe = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) => {
    let buf = "";
    stream.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        out.write(`[${name}] ${line}\n`);
        onLine?.(line);
      }
    });
  };
  pipe(child.stdout!, process.stdout);
  pipe(child.stderr!, process.stderr);
  child.on("exit", (code) => {
    if (!stopping) {
      process.stderr.write(`[${name}] exited (${code ?? "signal"}); stopping everything.\n`);
      stop(code ?? 1);
    }
  });
  return child;
}

function stop(code = 0): void {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (!c.killed) c.kill();
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
process.on("SIGBREAK", () => stop(0));

async function waitFor(url: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopping) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function main(): Promise<void> {
  const tsx = path.join(ROOT, "apps", "server", "node_modules", "tsx", "dist", "cli.mjs");
  const vite = path.join(ROOT, "apps", "web", "node_modules", "vite", "bin", "vite.js");
  run("server", [tsx, "watch", "--conditions=@buildparty/source", "src/main.ts"], path.join(ROOT, "apps", "server"), { ...process.env, PORT: String(PORT) });
  run("web", [vite, "--port", String(WEB_PORT), "--strictPort"], path.join(ROOT, "apps", "web"), { ...process.env, BP_SERVER: server, BP_WEB_PORT: String(WEB_PORT) });
  const [srvUp, webUp] = await Promise.all([waitFor(`${server}/api/health`, 180_000), waitFor(web, 60_000)]);
  let cfg: { mode?: string; provenance?: { storage?: { label?: string }; ai?: { label?: string; model?: string | null; fixture?: boolean }; assets?: { label?: string } } } = {};
  try {
    cfg = (await (await fetch(`${server}/api/config/public`)).json()) as typeof cfg;
  } catch {
    /* table says unknown */
  }
  const p = cfg.provenance ?? {};
  const rows: [string, string][] = [
    ["Open", srvUp && webUp ? `${web}` : "(not ready, see the log above)"],
    ["Web (Vite)", `${web}  ${webUp ? "up" : "DOWN"}  proxies /api and /rooms -> ${server}`],
    ["Server", `${server}  ${srvUp ? "up" : "DOWN"}  API + rooms + asset gateway`],
    ["Storage", p.storage?.label ?? "unknown"],
    ["Agent", p.ai ? `${p.ai.label ?? "?"}${p.ai.model ? ` (${p.ai.model})` : ""}${p.ai.fixture ? "  [fixture: scripted, not AI]" : ""}` : "unknown"],
    ["Assets", p.assets?.label ?? "unknown"],
    ["Sandbox", `${web}/sandbox  (offline, single player, local only)`],
  ];
  const w = Math.max(...rows.map(([k]) => k.length));
  process.stdout.write(`\n  Build Party (development)\n${rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`).join("\n")}\n\n`);
}

main().catch((err) => {
  process.stderr.write(`dev failed: ${err instanceof Error ? err.message : String(err)}\n`);
  stop(1);
});
