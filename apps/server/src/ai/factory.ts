/**
 * Build the configured agent provider from server config. Hosted mode never falls back to the
 * fixture silently: a selected provider without credentials is a typed `not_configured` error.
 */
import type { ServerConfig } from "../config/config.js";
import { AnthropicProvider } from "./anthropic.js";
import { FixtureProvider } from "./fixture.js";
import { type ModelConfig, resolveModels } from "./models.js";
import { OpenAIProvider } from "./openai.js";
import { AgentError, type AgentProvider } from "./provider.js";

export interface AgentProviderBundle {
  provider: AgentProvider;
  models: ModelConfig;
  /** Label shown in job records, UI payloads and logs. */
  label: { name: string; model?: string };
}

export function createAgentProvider(config: Pick<ServerConfig, "ai" | "hosted">, o: { fetch?: typeof fetch; baseURL?: string } = {}): AgentProviderBundle {
  const ai = config.ai;
  const models = resolveModels(ai.provider, { model: ai.model, fastModel: ai.fastModel ?? null, effort: ai.effort ?? null });
  switch (ai.provider) {
    case "anthropic": {
      if (!ai.anthropicApiKey) throw new AgentError("not_configured", "anthropic", "AI_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set");
      const provider = new AnthropicProvider({
        apiKey: ai.anthropicApiKey,
        model: models.planningModel!,
        effort: models.planningEffort,
        timeoutMs: 120_000,
        maxRetries: 2,
        cacheTtl: "5m",
        ...(o.fetch ? { fetch: o.fetch } : {}),
        ...(o.baseURL ? { baseURL: o.baseURL } : {}),
      });
      return { provider, models, label: { name: "anthropic", model: models.planningModel! } };
    }
    case "openai": {
      if (!ai.openaiApiKey) throw new AgentError("not_configured", "openai", "AI_PROVIDER=openai but OPENAI_API_KEY is not set");
      const provider = new OpenAIProvider({ apiKey: ai.openaiApiKey, model: models.planningModel!, reasoningEffort: models.planningEffort, ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.baseURL ? { baseURL: o.baseURL } : {}) });
      return { provider, models, label: { name: "openai", model: models.planningModel! } };
    }
    default:
      return { provider: new FixtureProvider(), models, label: { name: "fixture" } };
  }
}
