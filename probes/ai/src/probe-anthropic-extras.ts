/**
 * npm run probe:anthropic:extras -- <check...>
 *   tokens   count_tokens on the scenario request (free)
 *   errors   bad model id -> invalid_request (404), bad key -> auth (401)   (free)
 *   timeout  turn deadline of 1.5 s -> AgentError(timeout)                   (partial request)
 *   abort    caller AbortSignal fired on first streamed delta -> AgentError(aborted)
 *   cache    two identical small structured-output requests; 2nd must show cache_read_input_tokens
 * Never prints the key.
 */
import { AnthropicProvider } from "./anthropic.ts";
import { loadProbeEnv } from "./env.ts";
import { BuildPlan, SCENARIO_PROMPT, SYSTEM_PROMPT, buildTools, sampleWorld, worldContextText } from "./plan-schema.ts";
import { AgentError, type AgentTurnRequest } from "./provider.ts";
import { z } from "zod";

loadProbeEnv();
if (!process.env["ANTHROPIC_API_KEY"]) {
  console.error("[extras] ANTHROPIC_API_KEY is not set. Nothing was sent.");
  process.exit(2);
}

const world = sampleWorld();
function scenario(over: Partial<AgentTurnRequest<BuildPlan>> = {}): AgentTurnRequest<BuildPlan> {
  return {
    system: SYSTEM_PROMPT,
    context: worldContextText(world),
    messages: [{ role: "user", text: SCENARIO_PROMPT }],
    tools: buildTools(world),
    allowedPermissions: ["read", "generate", "propose"],
    output: { name: "build_plan", schema: BuildPlan },
    limits: { maxToolCalls: 12, maxOutputTokens: 4000, maxIterations: 8, deadlineAt: Date.now() + 120_000 },
    ...over,
  };
}

const describe = (e: unknown) =>
  e instanceof AgentError ? `AgentError kind=${e.kind} status=${e.status ?? "-"} code=${e.providerCode ?? "-"} requestId=${e.requestId ?? "-"} retryable=${e.retryable}` : String(e);

const checks: Record<string, () => Promise<void>> = {
  async tokens() {
    const p = new AnthropicProvider({ effort: "low" });
    console.log(`[tokens] model=${p.model} input_tokens=${await p.countInputTokens(scenario())}`);
  },
  async errors() {
    for (const [label, p] of [
      ["bad model", new AnthropicProvider({ model: "claude-does-not-exist-1", refusalFallback: "off", maxRetries: 0 })],
      ["bad key", new AnthropicProvider({ apiKey: "sk-ant-invalid-probe-key", refusalFallback: "off", maxRetries: 0 })],
    ] as const) {
      const t = Date.now();
      try {
        await p.run(scenario());
        console.log(`[errors] ${label}: UNEXPECTED success`);
      } catch (e) {
        console.log(`[errors] ${label}: ${describe(e)} (${Date.now() - t} ms)`);
      }
    }
  },
  async timeout() {
    const p = new AnthropicProvider({ effort: "low" });
    const t = Date.now();
    try {
      await p.run(scenario({ limits: { maxToolCalls: 12, maxOutputTokens: 4000, maxIterations: 8, deadlineAt: Date.now() + 1500 } }));
      console.log("[timeout] UNEXPECTED success");
    } catch (e) {
      console.log(`[timeout] ${describe(e)} after ${Date.now() - t} ms`);
    }
  },
  async abort() {
    const p = new AnthropicProvider({ effort: "low" });
    const ac = new AbortController();
    const t = Date.now();
    let firstEventAt = 0;
    try {
      await p.run(
        scenario({
          limits: { maxToolCalls: 12, maxOutputTokens: 4000, maxIterations: 8, deadlineAt: Date.now() + 120_000, signal: ac.signal },
          onEvent: (ev) => {
            if ((ev.type === "text_delta" || ev.type === "tool_call") && !firstEventAt) {
              firstEventAt = Date.now() - t;
              ac.abort();
            }
          },
        }),
      );
      console.log("[abort] UNEXPECTED success");
    } catch (e) {
      console.log(`[abort] ${describe(e)} firstEvent=${firstEventAt} ms total=${Date.now() - t} ms`);
    }
  },
  async cache() {
    // Same stable prefix (tools + system) twice, no tools needed for the answer: tiny structured output.
    const p = new AnthropicProvider({ effort: "low" });
    const Answer = z.object({ hillId: z.string(), heightMetres: z.number() });
    for (const run of [1, 2]) {
      const t = Date.now();
      const r = await p.run({
        ...scenario(),
        messages: [{ role: "user", text: "Without calling any tools, read the world context and return the selected hill's id and its size.y in metres." }],
        output: { name: "answer", schema: Answer },
        limits: { maxToolCalls: 0, maxOutputTokens: 1500, maxIterations: 2, deadlineAt: Date.now() + 60_000 },
      });
      console.log(
        `[cache] run ${run}: output=${JSON.stringify(r.output)} model=${r.model} in=${r.usage.inputTokens} out=${r.usage.outputTokens} cacheWrite=${r.usage.cacheWriteTokens} cacheRead=${r.usage.cacheReadTokens} latency=${Date.now() - t} ms reqIds=${r.requestIds.join(",")}`,
      );
    }
  },
};

const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : ["tokens", "errors"]) {
  const fn = checks[name];
  if (!fn) {
    console.error(`unknown check ${name}; one of ${Object.keys(checks).join(", ")}`);
    process.exit(64);
  }
  try {
    await fn();
  } catch (e) {
    console.log(`[${name}] FAILED: ${describe(e)} ${e instanceof Error ? e.message : ""}`);
  }
}
