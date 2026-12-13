/**
 * Production entry: ONE process serves the API, the rooms (WebSocket), the asset gateway and the
 * built web app (`apps/web/dist`) on one port, so the browser talks to a single origin. Put it behind
 * an HTTPS reverse proxy (forward `Upgrade`/`Connection` headers for `/rooms`, set TRUST_PROXY=1 and
 * APP_ORIGIN=https://your.host).
 *
 *   pnpm run build && pnpm start          (PORT, APP_ORIGIN, DATA_DIR... from the env / .env)
 *
 * Static caching: hashed files under /assets are immutable for a year; index.html is `no-cache` (it
 * names the current hashes); other public files (brand, fonts) cache for an hour. Unknown non-file
 * paths fall back to index.html (client-side routes like /w/:id, /join). The server's global
 * security headers (CSP with `wasm-unsafe-eval` for Rapier, frame-ancestors none...) apply to all.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { SECRET_ENV_VARS } from "../apps/server/src/config/env.ts";
import { createRedactor } from "../apps/server/src/log/redact.ts";
import { startServer } from "../apps/server/src/server.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

/** Static file + SPA fallback handler for a Vite `dist` directory. Never touches /api or /rooms. */
export function staticApp(distDir: string) {
  const root = path.resolve(distDir);
  const index = path.join(root, "index.html");
  if (!existsSync(index)) throw new Error(`No built web app at ${root} (run: pnpm --filter @buildparty/web run build)`);
  const send = (req: IncomingMessage, res: ServerResponse, file: string, cache: string) => {
    const st = statSync(file);
    res.statusCode = 200;
    res.setHeader("Content-Type", TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("Content-Length", String(st.size));
    res.setHeader("Cache-Control", cache);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") return void res.end();
    createReadStream(file).pipe(res);
  };
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    if (p === "/api" || p.startsWith("/api/") || p.startsWith("/rooms")) return next();
    let rel: string;
    try {
      rel = decodeURIComponent(p);
    } catch {
      return next();
    }
    const file = path.resolve(root, `.${rel}`);
    if (!file.startsWith(root + path.sep) && file !== root) return next();
    if (rel !== "/" && existsSync(file) && statSync(file).isFile()) {
      const cache = rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : rel === "/index.html" ? "no-cache" : "public, max-age=3600";
      return send(req, res, file, cache);
    }
    // A missing file with an extension is a real 404 (don't answer /missing.js with HTML).
    if (path.extname(rel) && rel !== "/") {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      return void res.end("Not found");
    }
    return send(req, res, index, "no-cache");
  };
}

export async function serve(env: NodeJS.ProcessEnv = process.env, opts: { distDir?: string; quiet?: boolean } = {}) {
  const { config, diagnostics } = loadConfig(env);
  const dist = opts.distDir ?? env["WEB_DIST"] ?? path.join(ROOT, "apps", "web", "dist");
  const handler = staticApp(dist);
  const running = await startServer(config, diagnostics, {
    beforeListen: (_server, app) => {
      app.app.use(handler);
    },
  });
  if (!opts.quiet) process.stdout.write(`\nBuild Party is up: ${config.appOrigin} (API, rooms, assets and the web app on port ${running.port})\n\n`);
  return running;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnv();
  serve().then(
    (running) => {
      let stopping = false;
      const stop = (signal: string) => {
        if (stopping) return;
        stopping = true;
        running.logger.info("shutting down", { signal });
        running.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.on("SIGINT", () => stop("SIGINT"));
      process.on("SIGTERM", () => stop("SIGTERM"));
      process.on("SIGBREAK", () => stop("SIGBREAK"));
      // Test harnesses: closing stdin asks for a clean stop (Windows has no SIGTERM for children).
      if (process.env["BP_STOP_ON_STDIN_END"] === "1") {
        process.stdin.on("end", () => stop("stdin"));
        process.stdin.resume();
      }
    },
    (err) => {
      const redactor = createRedactor({ secrets: SECRET_ENV_VARS.map((k) => process.env[k] ?? "") });
      process.stderr.write(`startup failed: ${redactor.redactString(err instanceof ConfigError ? err.message : err instanceof Error ? err.message : String(err))}\n`);
      process.exit(1);
    },
  );
}
