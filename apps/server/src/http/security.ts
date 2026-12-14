import { randomBytes } from "node:crypto";
import type { RequestHandler } from "express";
import helmet from "helmet";
import type { ServerConfig } from "../config/config.js";
import type { Logger } from "../log/logger.js";
import { ApiError } from "./errors.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Request id (accepts a well-formed incoming `X-Request-Id`), per-request child logger, access log. */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get("x-request-id");
    req.requestId = incoming && /^[A-Za-z0-9_-]{8,64}$/.test(incoming) ? incoming : `req_${randomBytes(12).toString("base64url")}`;
    req.log = logger.child({ requestId: req.requestId });
    res.setHeader("X-Request-Id", req.requestId);
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      // Path only: query strings are never logged.
      req.log.info("request", {
        method: req.method,
        path: req.originalUrl.split("?")[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        userId: req.auth?.user.id,
      });
    });
    next();
  };
}

/**
 * Content-Security-Policy for the web app (served by Vite in dev, by a CDN or this server later).
 * - `wasm-unsafe-eval`: Rapier compiles WebAssembly in the browser.
 * - `style-src 'unsafe-inline'`: React `style` attributes (no inline scripts are allowed).
 * - `connect-src`: the API/room origins (http + ws); assets come from the same origin (/api/assets).
 */
export function contentSecurityPolicy(config: ServerConfig): Record<string, string[]> {
  const connect = new Set<string>(["'self'"]);
  for (const o of config.allowedOrigins) {
    connect.add(o);
    connect.add(o.replace(/^http/, "ws"));
  }
  return {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'wasm-unsafe-eval'"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'", "data:"],
    "media-src": ["'self'", "blob:", "data:"],
    "connect-src": [...connect],
    "worker-src": ["'self'", "blob:"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
    ...(config.appOrigin.startsWith("https://") ? { "upgrade-insecure-requests": [] } : {}),
  };
}

export function securityHeaders(config: ServerConfig): RequestHandler {
  return helmet({
    contentSecurityPolicy: { useDefaults: false, directives: contentSecurityPolicy(config) },
    strictTransportSecurity: config.appOrigin.startsWith("https://") ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    crossOriginResourcePolicy: { policy: "same-site" },
    referrerPolicy: { policy: "no-referrer" },
  });
}

/** Strict CORS allow-list with credentials. Disallowed origins get no CORS headers (preflight: 403). */
export function cors(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, res, next) => {
    const origin = req.get("origin");
    res.append("Vary", "Origin");
    if (origin && allowed.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Expose-Headers", "X-Request-Id, Retry-After");
    }
    if (req.method === "OPTIONS" && req.get("access-control-request-method")) {
      if (!origin || !allowed.has(origin)) {
        next(new ApiError(403, "originNotAllowed", "This origin is not allowed."));
        return;
      }
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Request-Id");
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}

/**
 * CSRF protection by origin verification (chosen over double-submit tokens).
 *
 * Why: the API is JSON-only and the session cookie is `SameSite=Lax`, so cross-site requests never
 * carry it on POST/PATCH/DELETE in modern browsers; browsers always send `Origin` on those methods
 * (same- and cross-origin), so checking it against the allow-list closes the remaining gaps (older
 * browsers, same-site subdomains) with no token state, and the same check works for the room
 * WebSocket upgrade. Rules for unsafe methods:
 * - an `Origin` (or, failing that, `Referer`) that is present but not allowed → 403, always;
 * - no `Origin`/`Referer` while a session cookie is present → 403 (a browser would have sent one);
 * - no `Origin`/`Referer` and no cookie (CLI, server-to-server, Bearer token) → allowed.
 * Bodies must be `application/json`, which cross-site HTML forms cannot send.
 */
export function csrfOriginCheck(allowedOrigins: readonly string[], cookieName: string): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    let origin = req.get("origin") ?? null;
    if (!origin) {
      const referer = req.get("referer");
      if (referer) {
        try {
          origin = new URL(referer).origin;
        } catch {
          origin = "invalid";
        }
      }
    }
    if (origin !== null) {
      if (!allowed.has(origin)) return next(new ApiError(403, "originNotAllowed", "This origin is not allowed to make changes."));
      return next();
    }
    const hasCookie = (req.get("cookie") ?? "").split(";").some((c) => c.trim().startsWith(`${cookieName}=`));
    if (hasCookie) return next(new ApiError(403, "csrfOriginRequired", "Cookie-authenticated changes must come from the web app (missing Origin header)."));
    next();
  };
}

/**
 * POST routes (relative to /api) that take a raw image body instead of JSON. image/* bodies are not
 * CORS-safelisted, so a cross-site page needs a preflight (refused for unknown origins) and HTML forms
 * cannot send them; the Origin check above still applies. The route checks auth, size and magic bytes.
 */
export const RAW_IMAGE_BODY_ROUTES: readonly RegExp[] = [/^\/worlds\/[^/]+\/branches\/[^/]+\/reference-images\/?$/, /^\/releases\/[^/]+\/cover\/?$/];
export const RAW_IMAGE_BODY_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

/** Reject request bodies that are not JSON (forms and text/plain cannot be used for CSRF). */
export function requireJsonBody(): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const length = Number(req.get("content-length") ?? 0);
    const chunked = req.get("transfer-encoding") !== undefined;
    if ((length > 0 || chunked) && !req.is("application/json")) {
      if (req.method === "POST" && RAW_IMAGE_BODY_ROUTES.some((r) => r.test(req.path)) && req.is([...RAW_IMAGE_BODY_TYPES])) return next();
      return next(new ApiError(415, "unsupportedMediaType", "Request bodies must be application/json."));
    }
    next();
  };
}
