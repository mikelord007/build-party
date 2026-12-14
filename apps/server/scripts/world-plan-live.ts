/**
 * ONE live world-planning request (spends a few cents). Loads the repo-root .env the way the server
 * does (values are never printed), plans a world for one prompt with the configured provider and
 * prints only: whether the API accepted the request, the validated piece names and token counts.
 *
 *   npx pnpm@10.34.10 --filter @buildparty/server exec tsx --conditions=@buildparty/source scripts/world-plan-live.ts ["prompt"]
 */
import { createWorldState } from "@buildparty/protocol";
import { createAgentProvider } from "../src/ai/factory.js";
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
const out = {
  prompt,
  provider: ai.label,
  model: r.turn?.model ?? null,
  firstTokenMs: r.turn?.firstTokenMs ?? null,
  modelLatencyMs: r.turn?.latencyMs ?? null,
  apiAccepted: r.ok || !/invalid_request/.test(r.reason),
  ok: r.ok,
  ...(r.ok
    ? { theme: r.plan.theme, pieces: r.pieces.map((p) => `${p.name}: ${p.publicLabel}`), repairs: r.notes }
    : { reason: r.reason, errors: r.errors.map((e) => e.slice(0, 200)) }),
  requests: u?.requests ?? 0,
  tokens: u ? { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens } : null,
  wallMs: Date.now() - t0,
};
console.log(JSON.stringify(out, null, 2));
