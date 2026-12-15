/**
 * ONE live world-planning request (spends a few cents to a few tens of cents). Loads the repo-root .env
 * the way the server does (values are never printed), plans a world for one prompt with the configured
 * provider and prints only: whether the API accepted the request, the model, latency, token counts,
 * the estimated cost, and the validated pieces (name, label, and each step's tool + kind / prefab /
 * template / biome).
 *
 *   npx pnpm@10.34.10 --filter @buildparty/server exec tsx --conditions=@buildparty/source scripts/world-plan-live.ts ["prompt"]
 */
import { createWorldState } from "@buildparty/protocol";
import { createAgentProvider } from "../src/ai/factory.js";
import { estimateCostMicros } from "../src/ai/models.js";
import { loadConfig } from "../src/config/config.js";
import { loadDotEnv } from "../src/config/dotenv.js";
import { planWorldWithModel } from "../src/orchestrator/world-plan.js";
import { WorldView } from "../src/orchestrator/world-view.js";

const prompt = process.argv[2] ?? "Pirate cove at night with a rope bridge, palm trees and a go-kart race.";
loadDotEnv();
// Only the AI settings matter here; a local, non-hosted config is enough.
const { config } = loadConfig({ ...process.env, HOSTED: "false", NODE_ENV: "development" }, { persistDevSecret: false });
const ai = createAgentProvider(config);
const view = new WorldView(createWorldState({ worldId: "wld_live_plan" }), null);
const t0 = Date.now();
const r = await planWorldWithModel({ ai, prompt, view });
const u = r.turn?.usage;

const stepSummary = (tool: string, argsJson: string): string => {
  try {
    const a = JSON.parse(argsJson) as Record<string, unknown>;
    const what = a.kind ?? a.prefab ?? a.template ?? a.biome ?? a.test ?? (Array.isArray(a.parts) ? `${a.parts.length} parts` : null) ?? (Array.isArray(a.prototypes) ? (a.prototypes as Array<{ params?: { variant?: string }; kind?: string }>).map((p) => p.params?.variant ?? p.kind).join("+") : null);
    const at = (a.place as { at?: string } | undefined)?.at ?? (a.around as string | undefined) ?? (a.target as string | undefined) ?? "";
    const params = a.params && typeof a.params === "object" && Object.keys(a.params).length ? ` ${JSON.stringify(a.params).slice(0, 80)}` : "";
    return `${tool}(${what ?? ""}${params}${at ? ` @${at}` : ""})`;
  } catch {
    return `${tool}(bad json)`;
  }
};

const out = {
  prompt,
  provider: ai.label,
  model: r.turn?.model ?? null,
  firstTokenMs: r.turn?.firstTokenMs ?? null,
  modelLatencyMs: r.turn?.latencyMs ?? null,
  apiAccepted: r.ok || !/invalid_request/.test(r.reason),
  ok: r.ok,
  ...(r.ok
    ? { theme: r.plan.theme, pieces: r.pieces.map((p) => `${p.name}: ${p.publicLabel} :: ${p.plan.steps.map((s) => stepSummary(s.tool, s.argsJson)).join(", ")}`), repairs: r.notes }
    : { reason: r.reason, errors: r.errors.map((e) => e.slice(0, 200)) }),
  requests: u?.requests ?? 0,
  tokens: u ? { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens } : null,
  estimatedUsd: r.turn ? Math.round(estimateCostMicros(r.turn.provider, r.turn.model, r.turn.usage) / 1000) / 1000 : 0,
  wallMs: Date.now() - t0,
};
console.log(JSON.stringify(out, null, 2));
