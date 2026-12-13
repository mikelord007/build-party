import { AVATAR_OPTIONS, DEFAULT_LIMITS, PLAYER_COLOURS } from "@buildparty/protocol";
import { Router } from "express";
import type { ServerConfig } from "../config/config.js";
import type { AppContext } from "../context.js";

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
        modeLabel: config.storage.provider === "local" ? "Local dev mode (disk on this server, not Archil)" : "Archil cloud disk",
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
