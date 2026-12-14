/**
 * Honest provenance from `GET /api/config/public`: the server's own `mode` / `modeLabel` fields
 * decide the LOCAL / FIXTURE badges (older servers without them fall back to `cloud` / `fixture`).
 * Local storage is local dev mode, never "Archil"; a fixture agent is scripted rules, not a model.
 */
import type { PublicConfig } from "./api";

export interface Provenance {
  /** World storage is the local dev disk on this server. */
  localStorage: boolean;
  storageLabel: string;
  /** The agent is the scripted fixture planner (no AI model). */
  fixtureAi: boolean;
  aiLabel: string;
  /** False only when the server says the agent can't run (provider without its key). */
  aiConfigured: boolean;
  /** Assets come from procedural generators (no external service). */
  fixtureAssets: boolean;
  assetsLabel: string | null;
}

export function provenanceOf(cfg: PublicConfig | null | undefined): Provenance | null {
  if (!cfg?.provenance) return null;
  const st = cfg.provenance.storage;
  const ai = cfg.provenance.ai;
  const as = cfg.provenance.assets;
  const localStorage = st.mode ? st.mode === "local" : !st.cloud;
  const fixtureAi = (cfg.ai?.mode ?? ai.mode) ? (cfg.ai?.mode ?? ai.mode) === "fixture" : !!ai.fixture;
  return {
    localStorage,
    storageLabel: st.modeLabel ?? st.label,
    fixtureAi,
    aiLabel: cfg.ai?.label ?? ai.modeLabel ?? ai.label,
    aiConfigured: cfg.ai?.configured ?? ai.configured ?? true,
    fixtureAssets: as ? (as.mode ? as.mode === "fixture" : as.cloud === false) : false,
    assetsLabel: as ? (as.modeLabel ?? as.label) : null,
  };
}

/** The prompt bar's explanation when the server has no working AI provider. */
export const AI_NOT_SET_UP = "AI isn't set up on this server, so agents can't build here. Whoever runs the server needs to add an AI provider key. You can still build by hand.";
