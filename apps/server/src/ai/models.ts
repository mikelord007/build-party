/**
 * Model selection and cost accounting for agent turns.
 *
 * Two roles: the PLANNING model (full plans, multi-step builds) and the FAST model (simple edits
 * with a clear referent, repairs after a tool error, short replies). Both come from server config
 * (AI_MODEL / AI_FAST_MODEL); these are only the defaults when a key is configured locally.
 *
 * Prices: Anthropic first-party rates (USD per million tokens) from the claude-api reference
 * (cached 2026-11-03): Opus 5.5 $4 / $20, cache reads $0.20; Sonnet 5.5 $2 / $10, cache reads $0.10;
 * Haiku 5.5 $0.10 / $0.50 (prompts <= 100K tokens). Cache writes (5 min TTL) bill at 1.25x input.
 * OpenAI prices are not documented in this repo: costs for unknown models are estimated with the
 * most expensive known rate so the spend cap errs on the safe side.
 */
import type { Effort, ProviderId, TokenUsage } from "./provider.js";

export const DEFAULT_MODELS: Record<Exclude<ProviderId, "fixture">, { planning: string; fast: string }> = {
  anthropic: { planning: "claude-opus-5-5", fast: "claude-sonnet-5-5" },
  openai: { planning: "gpt-6.3-astra", fast: "gpt-6.3-astra" },
};

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWriteMultiplier: number;
}

const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWriteMultiplier: 1.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWriteMultiplier: 1.25 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWriteMultiplier: 1.25 },
};
const FALLBACK_PRICE: Price = { input: 10, output: 50, cacheRead: 1, cacheWriteMultiplier: 1.25 };

/** Whether the model accepts the server-side refusal fallback (`fallbacks: "default"`). Haiku 5.5 has none. */
export function supportsRefusalFallback(model: string): boolean {
  return model === "claude-opus-5-5" || model === "claude-sonnet-5-5" || model.startsWith("claude-fable-") || model === "claude-opus-5";
}

/**
 * Estimated cost in micro-USD. Anthropic `input_tokens` excludes cache reads/writes; OpenAI
 * `input_tokens` includes cached tokens (reported separately as cacheReadTokens).
 */
export function estimateCostMicros(provider: ProviderId, model: string | null, u: TokenUsage): number {
  if (provider === "fixture" || !model) return 0;
  const p = PRICES[model] ?? FALLBACK_PRICE;
  const uncachedInput = provider === "openai" ? Math.max(0, u.inputTokens - u.cacheReadTokens) : u.inputTokens;
  const usd =
    (uncachedInput * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.input * p.cacheWriteMultiplier) / 1_000_000;
  return Math.ceil(usd * 1_000_000);
}

export interface ModelPlan {
  role: "planning" | "fast";
  model: string | null;
  effort: Effort;
}

export interface ModelConfig {
  provider: ProviderId;
  planningModel: string | null;
  fastModel: string | null;
  planningEffort: Effort;
}

export function resolveModels(provider: ProviderId, cfg: { model: string | null; fastModel: string | null; effort: Effort | null }): ModelConfig {
  if (provider === "fixture") return { provider, planningModel: null, fastModel: null, planningEffort: "medium" };
  const d = DEFAULT_MODELS[provider];
  const planningModel = cfg.model ?? d.planning;
  return { provider, planningModel, fastModel: cfg.fastModel ?? d.fast, planningEffort: cfg.effort ?? "medium" };
}

export function modelFor(cfg: ModelConfig, role: "planning" | "fast"): ModelPlan {
  return role === "planning"
    ? { role, model: cfg.planningModel, effort: cfg.planningEffort }
    : { role, model: cfg.fastModel ?? cfg.planningModel, effort: "low" };
}
