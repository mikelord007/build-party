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
 *
 * Link previews: index.html is served with absolute Open Graph / Twitter tags built from APP_ORIGIN;
 * `/play/:releaseId` of a public or link release carries its title, description and cover, invite
 * links a generic "Join me" card (scripts/link-preview.ts; one DB lookup with a short timeout).
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "../apps/server/src/config/config.ts";
import { loadDotEnv } from "../apps/server/src/config/dotenv.ts";
import { SECRET_ENV_VARS } from "../apps/server/src/config/env.ts";
import { createRedactor } from "../apps/server/src/log/redact.ts";
import { startServer } from "../apps/server/src/server.ts";
import { previewFor, type ReleasePreview, releaseIdFromPath, renderIndex } from "./link-preview.ts";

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

export interface StaticAppOptions {
  /** Public origin (APP_ORIGIN): index.html gets absolute Open Graph / Twitter tags (see link-preview.ts). */
  appOrigin?: string;
  /** Live PUBLIC or LINK release card for `/play/:id` previews; null for anything else. */
  lookupRelease?: (releaseId: string) => Promise<ReleasePreview | null>;
  /** Give up on the release lookup after this long and serve generic tags (default 1500 ms). */
  lookupTimeoutMs?: number;
}

/** Static file + SPA fallback handler for a Vite `dist` directory. Never touches /api or /rooms. */
export function staticApp(distDir: string, opts: StaticAppOptions = {}) {
  const root = path.resolve(distDir);
  const index = path.join(root, "index.html");
  if (!existsSync(index)) throw new Error(`No built web app at ${root} (run: pnpm --filter @buildparty/web run build)`);
  // index.html template, re-read only when the file changes (a rebuild while running).
  let template: { mtimeMs: number; html: string } | null = null;
  const readTemplate = () => {
    const st = statSync(index);
    if (!template || template.mtimeMs !== st.mtimeMs) template = { mtimeMs: st.mtimeMs, html: readFileSync(index, "utf8") };
    return template.html;
  };
  const findRelease = async (id: string): Promise<ReleasePreview | null> => {
    if (!opts.lookupRelease) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        opts.lookupRelease(id),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), opts.lookupTimeoutMs ?? 1500);
        }),
      ]);
    } catch {
      return null; // DB down / slow: generic tags, never an error page
    } finally {
      clearTimeout(timer);
    }
  };
  const sendIndex = async (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    const origin = opts.appOrigin;
    if (!origin) return send(req, res, index, "no-cache");
    const releaseId = releaseIdFromPath(pathname);
    const release = releaseId ? await findRelease(releaseId) : null;
    const body = Buffer.from(renderIndex(readTemplate(), previewFor(pathname, origin, release, releaseId)), "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", TYPES[".html"]!);
    res.setHeader("Content-Length", String(body.length));
    // Same bytes for every visitor of this path (no cookies read): revalidate, never store privately.
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") return void res.end();
    res.end(body);
  };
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
    if (rel === "/index.html") return void sendIndex(req, res, "/").catch(next);
    if (rel !== "/" && existsSync(file) && statSync(file).isFile()) {
      const cache = rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=3600";
      return send(req, res, file, cache);
    }
    // A missing file with an extension is a real 404 (don't answer /missing.js with HTML).
    if (path.extname(rel) && rel !== "/") {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      return void res.end("Not found");
    }
    return void sendIndex(req, res, p).catch(next);
  };
}

/** Link-preview lookup: one indexed query, live public/link releases of non-deleted worlds only. */
export function releasePreviewLookup(db: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> }) {
  return async (releaseId: string): Promise<ReleasePreview | null> => {
    const r = await db.query(
      `SELECT r.title, r.description, r.creator_name AS "creatorName", r.thumbnail_hash IS NOT NULL AS "hasCover"
         FROM releases r JOIN worlds w ON w.id = r.world_id
        WHERE r.id = $1 AND r.unpublished_at IS NULL AND w.deleted_at IS NULL AND r.visibility IN ('public', 'link')`,
      [releaseId],
    );
    const row = r.rows[0];
    return row ? { title: String(row.title ?? ""), description: String(row.description ?? ""), creatorName: row.creatorName ?? null, hasCover: row.hasCover === true } : null;
  };
}

export async function serve(env: NodeJS.ProcessEnv = process.env, opts: { distDir?: string; quiet?: boolean } = {}) {
  const { config, diagnostics } = loadConfig(env);
  const dist = opts.distDir ?? env["WEB_DIST"] ?? path.join(ROOT, "apps", "web", "dist");
  let lookup: ((id: string) => Promise<ReleasePreview | null>) | null = null;
  const handler = staticApp(dist, { appOrigin: config.appOrigin, lookupRelease: (id) => (lookup ? lookup(id) : Promise.resolve(null)) });
  const running = await startServer(config, diagnostics, {
    beforeListen: (_server, app) => {
      lookup = releasePreviewLookup(app.ctx.db);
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
