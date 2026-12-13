/**
 * npm run probe:anthropic | probe:openai | probe:fixture
 *
 * Runs the scenario "Build a castle on the selected hill" against a small world. With a key it
 * makes REAL API calls (billed). Without the key it exits with code 2 and names the variable.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AnthropicProvider } from "./anthropic.ts";
import { FIXTURE_LABEL, FixtureProvider } from "./fixture.ts";
import { OpenAIProvider } from "./openai.ts";
import { BuildPlan, SCENARIO_PROMPT, SYSTEM_PROMPT, buildTools, sampleWorld, worldContextText } from "./plan-schema.ts";
import { AgentError, type AgentProvider, type AgentTurnRequest } from "./provider.ts";
import { loadProbeEnv, redactSecrets } from "./env.ts";

loadProbeEnv();

const here = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(here, "..", "out");

function requireEnv(name: string, hint: string): void {
  if (!process.env[name]) {
    console.error(`[probe] ${name} is not set. ${hint}`);
    console.error(`[probe] Nothing was sent. Set ${name} and re-run.`);
    process.exit(2);
  }
}

function makeProvider(which: string): AgentProvider {
  switch (which) {
    case "anthropic":
      if (!process.env["ANTHROPIC_API_KEY"] && !process.env["ANTHROPIC_AUTH_TOKEN"] && process.env["ANTHROPIC_PROBE_USE_PROFILE"] !== "1") {
        requireEnv(
          "ANTHROPIC_API_KEY",
          "Set it (or ANTHROPIC_AUTH_TOKEN), or run `ant auth login` and re-run with ANTHROPIC_PROBE_USE_PROFILE=1. Model: ANTHROPIC_MODEL (default claude-opus-5-5).",
        );
      }
      return new AnthropicProvider({ effort: (process.env["ANTHROPIC_EFFORT"] as "low" | "medium" | "high" | undefined) ?? "medium" });
    case "openai":
      requireEnv("OPENAI_API_KEY", "Model: OPENAI_MODEL (default gpt-6.3-astra).");
      return new OpenAIProvider();
    case "fixture":
      return new FixtureProvider();
    default:
      console.error(`[probe] unknown provider '${which}' (expected anthropic | openai | fixture)`);
      process.exit(64);
  }
}

async function main(): Promise<void> {
  const which = process.argv[2] ?? "fixture";
  const provider = makeProvider(which);
  const world = sampleWorld();
  const tools = buildTools(world);
  let streamed = 0;
  const req: AgentTurnRequest<BuildPlan> = {
    system: SYSTEM_PROMPT,
    context: worldContextText(world),
    messages: [{ role: "user", text: SCENARIO_PROMPT }],
    tools,
    allowedPermissions: ["read", "generate", "propose"],
    output: { name: "build_plan", schema: BuildPlan },
    limits: { maxToolCalls: 12, maxOutputTokens: Number(process.env["PROBE_MAX_TOKENS"] ?? 8_000), maxIterations: 10, deadlineAt: Date.now() + 180_000 },
    onEvent: (e) => {
      if (e.type === "text_delta") streamed += e.text.length;
      else if (e.type === "tool_call") console.log(`  -> ${e.name} ${JSON.stringify(e.input)}`);
      else if (e.type === "tool_result") console.log(`  <- ${e.name} ${e.ok ? "ok" : "ERROR " + e.error}`);
      else if (e.type === "stop") console.log(`  [iteration ${e.iteration}] stop=${e.reason}`);
      else if (e.type === "usage") console.log(`  usage(cumulative) in=${e.usage.inputTokens} out=${e.usage.outputTokens} cacheWrite=${e.usage.cacheWriteTokens} cacheRead=${e.usage.cacheReadTokens} reqId=${e.requestId}`);
    },
  };

  if (provider instanceof AnthropicProvider) {
    try {
      console.log(`[probe] count_tokens (input): ${await provider.countInputTokens(req)}`);
    } catch (err) {
      console.warn(`[probe] count_tokens failed: ${(err as Error).message}`);
    }
  }
  console.log(`[probe] provider=${provider.id}${provider.id === "fixture" ? ` (${FIXTURE_LABEL})` : ""} prompt=${JSON.stringify(SCENARIO_PROMPT)}`);
  try {
    const res = await provider.run(req);
    console.log("\n[probe] validated plan:");
    console.log(JSON.stringify(res.output, null, 2));
    console.log(`\n[probe] model=${res.model ?? "none (fixture)"} stop=${res.stopReason} iterations=${res.iterations} toolCalls=${res.toolCalls.length} streamedChars=${streamed}`);
    console.log(`[probe] usage=${JSON.stringify(res.usage)}`);
    console.log(`[probe] latencyMs=${res.latencyMs} requestIds=${res.requestIds.join(",")}`);
    mkdirSync(OUT_DIR, { recursive: true });
    const file = join(OUT_DIR, `${provider.id}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(
      file,
      redactSecrets(JSON.stringify(
        { provider: res.provider, label: provider.id === "fixture" ? FIXTURE_LABEL : "live", model: res.model, requestIds: res.requestIds, usage: res.usage, latencyMs: res.latencyMs, toolCalls: res.toolCalls, output: res.output, transcript: res.transcript },
        null,
        2,
      )),
    );
    console.log(`[probe] transcript: ${file}`);
  } catch (err) {
    if (err instanceof AgentError) {
      console.error(`[probe] AgentError kind=${err.kind} retryable=${err.retryable} status=${err.status ?? "-"} code=${err.providerCode ?? "-"} requestId=${err.requestId ?? "-"}: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

await main();
