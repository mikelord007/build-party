import { AVATAR_OPTIONS, DEFAULT_LIMITS, PLAYER_COLOURS } from "@buildparty/protocol";
import { type RequestHandler, Router } from "express";
import type { ServerConfig } from "../config/config.js";
import type { AppContext } from "../context.js";
import { rateLimit } from "../http/rate-limit.js";

const STARTED_AT = Date.now();

const STORAGE_LABEL = { local: "Local disk on this server", archil: "Archil cloud disk" } as const;
const AI_LABEL = { fixture: "Scripted fixtures (no AI model)", anthropic: "Claude (Anthropic)", openai: "OpenAI" } as const;
const ASSET_LABEL = { procedural: "Procedural generators (no external service)", meshy: "Meshy text/image to 3D", livepeer: "Detailed 3D models (text/image to 3D, when switched on in Settings)" } as const;

/**
 * Public, unauthenticated configuration: mode flags and honest provenance labels so the UI can say
 * "local" / "fixture" where that is the truth. Never includes secrets or credential presence details
 * beyond what each mode implies.
 */
export function publicConfig(config: ServerConfig) {
  const aiConfigured = config.ai.provider === "fixture" ? true : config.ai.provider === "anthropic" ? !!config.ai.anthropicApiKey : !!config.ai.openaiApiKey;
  return {
    mode: config.hosted ? "hosted" : config.nodeEnv,
    /** Agent availability for the UI (same facts as provenance.ai; no secrets, only key presence). */
    ai: {
      configured: aiConfigured,
      provider: config.ai.provider,
      mode: config.ai.provider === "fixture" ? ("fixture" as const) : ("live" as const),
      label: config.ai.provider === "fixture" ? "Fixture agent (scripted rules, not an AI model)" : `Live AI (${AI_LABEL[config.ai.provider]})`,
    },
    provenance: {
      storage: {
        provider: config.storage.provider,
        label: STORAGE_LABEL[config.storage.provider],
        cloud: config.storage.provider !== "local",
        /** "local" (local dev disk, NOT Archil) or "live" (Archil cloud disks). */
        mode: config.storage.provider === "local" ? ("local" as const) : ("live" as const),
        modeLabel: config.storage.provider === "local" ? "Saved on this server's disk (local dev mode)" : "Archil cloud disk",
      },
      ai: {
        provider: config.ai.provider,
        model: config.ai.provider === "fixture" ? null : config.ai.model,
        label: AI_LABEL[config.ai.provider],
        fixture: config.ai.provider === "fixture",
        // Whether the agent can actually run: the fixture always can; a model provider needs its key
        // (only presence is reported, never the value).
        configured: aiConfigured,
        /** "fixture" (scripted rules, not a model) or "live" (a real model provider). */
        mode: config.ai.provider === "fixture" ? ("fixture" as const) : ("live" as const),
        modeLabel: config.ai.provider === "fixture" ? "Fixture agent (scripted rules, not an AI model)" : `Live AI (${AI_LABEL[config.ai.provider]})`,
      },
      assets: {
        provider: config.assets.provider,
        label: ASSET_LABEL[config.assets.provider],
        cloud: config.assets.provider !== "procedural",
        mode: config.assets.provider === "procedural" ? ("fixture" as const) : ("live" as const),
      },
      database: config.database.url ? "external" : "embedded",
    },
    features: { guests: config.session.allowGuests, recoveryLinks: true, emailDelivery: false },
    session: { cookieName: config.session.cookieName, roomTicketTtlSec: config.roomTicketTtlSec },
    limits: {
      maxPromptChars: DEFAULT_LIMITS.maxPromptChars,
      jobConcurrencyPerUser: config.quotas.jobConcurrencyPerUser,
      generationsPerUserPerDay: config.quotas.generationsPerUserPerDay,
    },
    playerColours: PLAYER_COLOURS,
    avatarOptions: AVATAR_OPTIONS,
  };
}

/**
 * `GET /api/health/public`: liveness for a separate static "front door" page (deploy/front-door) that
 * tells visitors when this server (e.g. a PC behind a tunnel) is offline. It is the ONLY route with a
 * wildcard `Access-Control-Allow-Origin`: it reveals nothing (fixed body, no DB, no cookies read, no
 * credentials allowed) and is rate-limited per IP. Mounted in app.ts BEFORE the strict CORS
 * allow-list so its preflight (`ngrok-skip-browser-warning` header) is answered here.
 */
export const PUBLIC_HEALTH_PATH = "/api/health/public";
export function publicHealthRoute(ctx: AppContext): RequestHandler[] {
  const headers: RequestHandler = (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "ngrok-skip-browser-warning");
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
  const limit = rateLimit(ctx.limiters.publicRead, (req) => [`health:ip:${req.ip}`]);
  const answer: RequestHandler = (_req, res) => {
    res.status(200).json({ ok: true, name: "Build Party" });
  };
  return [headers, limit, answer];
}

export function systemRoutes(ctx: AppContext): Router {
  const r = Router();
  r.get("/health", async (_req, res) => {
    let db: "ok" | "down" = "ok";
    try {
      await ctx.db.query("SELECT 1");
    } catch {
      db = "down";
    }
    res.status(db === "ok" ? 200 : 503).json({ status: db === "ok" ? "ok" : "degraded", db, uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000) });
  });
  r.get("/config/public", (_req, res) => {
    res.json(publicConfig(ctx.config));
  });
  return r;
}
