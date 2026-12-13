import { DEFAULT_LIMITS } from "@buildparty/protocol";
import { Router } from "express";
import type { ServerConfig } from "../config/config.js";
import type { AppContext } from "../context.js";
import { AVATAR_OPTIONS, PLAYER_COLOURS } from "../http/dto.js";

const STARTED_AT = Date.now();

const STORAGE_LABEL = { local: "Local disk on this server", archil: "Archil cloud disk" } as const;
const AI_LABEL = { fixture: "Scripted fixtures (no AI model)", anthropic: "Claude (Anthropic)", openai: "OpenAI" } as const;
const ASSET_LABEL = { procedural: "Procedural generators (no external service)", meshy: "Meshy text/image to 3D" } as const;

/**
 * Public, unauthenticated configuration: mode flags and honest provenance labels so the UI can say
 * "local" / "fixture" where that is the truth. Never includes secrets or credential presence details
 * beyond what each mode implies.
 */
export function publicConfig(config: ServerConfig) {
  return {
    mode: config.hosted ? "hosted" : config.nodeEnv,
    provenance: {
      storage: { provider: config.storage.provider, label: STORAGE_LABEL[config.storage.provider], cloud: config.storage.provider !== "local" },
      ai: { provider: config.ai.provider, model: config.ai.provider === "fixture" ? null : config.ai.model, label: AI_LABEL[config.ai.provider], fixture: config.ai.provider === "fixture" },
      assets: { provider: config.assets.provider, label: ASSET_LABEL[config.assets.provider], cloud: config.assets.provider !== "procedural" },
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
