import http from "node:http";
import express, { type Express } from "express";
import { assetRoutes } from "./assets/gateway.js";
import { authRoutes } from "./auth/routes.js";
import { loadSession } from "./auth/session.js";
import { type AppContext, type AppDeps, createContext } from "./context.js";
import "./http/context.js";
import { ApiError, errorHandler } from "./http/errors.js";
import { rateLimit } from "./http/rate-limit.js";
import { cors, csrfOriginCheck, requestContext, requireJsonBody, securityHeaders } from "./http/security.js";
import { PUBLIC_HEALTH_PATH, publicHealthRoute, systemRoutes } from "./system/routes.js";
import { historyRoutes } from "./worlds/history-routes.js";
import { worldRoutes } from "./worlds/routes.js";

/** JSON body limit for API requests (large data – GLBs, manifests – never goes through the API body). */
export const API_BODY_LIMIT = "32kb";

export interface App {
  /** The Express app (mount extra routers on it before calling `createHttpServer`). */
  app: Express;
  ctx: AppContext;
  /**
   * A Node `http.Server` for this app. The Colyseus transport attaches to the same server:
   * `new WebSocketTransport({ server: createHttpServer() })` – one port for API, matchmaking and WS.
   */
  createHttpServer(): http.Server;
}

export interface CreateAppOptions {
  /**
   * Mount additional routes (rooms admin, commit service, asset gateway) before the API 404 and error
   * handlers, so they share auth, CORS, CSRF, rate limits and the uniform error format.
   */
  extend?: (app: Express, ctx: AppContext) => void;
}

export function createApp(deps: AppDeps, options: CreateAppOptions = {}): App {
  const ctx = createContext(deps);
  const { config } = ctx;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.set("etag", false);

  app.use(requestContext(ctx.logger));
  app.use(securityHeaders(config));
  // Front-door liveness (wildcard CORS, fixed body): before the strict allow-list so its preflight works.
  const publicHealth = publicHealthRoute(ctx);
  app.options(PUBLIC_HEALTH_PATH, ...publicHealth);
  app.get(PUBLIC_HEALTH_PATH, ...publicHealth);
  app.use("/api", cors(config.allowedOrigins));
  // Immutable asset blobs: own rate limit and caching headers (mounted before the API-wide limits).
  app.use("/api/assets", assetRoutes(ctx));
  app.use("/api", rateLimit(ctx.limiters.perIp, (req) => [`ip:${req.ip}`]));
  app.use("/api", csrfOriginCheck(config.allowedOrigins, config.session.cookieName));
  app.use("/api", requireJsonBody());
  // --- branching: thumbnail uploads (base64 PNG/WebP, max 256 KiB decoded) need a larger body on this one route.
  app.post("/api/worlds/:worldId/branches/:branchId/revisions/:revision/thumbnail", express.json({ limit: "400kb", strict: true, type: "application/json" }));
  // --- end branching
  app.use("/api", express.json({ limit: API_BODY_LIMIT, strict: true, type: "application/json" }));
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use("/api", loadSession(ctx.db, config));
  app.use("/api", rateLimit(ctx.limiters.perUser, (req) => [req.auth ? `user:${req.auth.user.id}` : null]));

  app.use("/api", systemRoutes(ctx));
  app.use("/api", authRoutes(ctx));
  app.use("/api", worldRoutes(ctx));
  app.use("/api", historyRoutes(ctx));
  options.extend?.(app, ctx);
  app.use("/api", (_req, _res, next) => next(new ApiError(404, "notFound", "No such API route.")));
  app.use(errorHandler());

  return {
    app,
    ctx,
    createHttpServer() {
      const server = http.createServer(app);
      server.headersTimeout = 20_000;
      server.requestTimeout = 30_000;
      server.keepAliveTimeout = 65_000;
      return server;
    },
  };
}
