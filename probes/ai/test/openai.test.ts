/**
 * OpenAI adapter driven by a mocked transport replaying DOC-DERIVED Responses API shapes
 * (function_call output items, function_call_output inputs, refusal content, incomplete
 * status). Not live results — OPENAI_API_KEY was unavailable.
 */
import { describe, expect, it } from "vitest";
import { OpenAIProvider } from "../src/openai.ts";
import { BuildPlan, SYSTEM_PROMPT, buildTools, sampleWorld, worldContextText } from "../src/plan-schema.ts";
import type { AgentTurnRequest } from "../src/provider.ts";
import { openaiError, openaiSse, scriptedFetch, sseReply } from "./helpers/transport.ts";

const PLAN: BuildPlan = {
  intent: "clarify",
  summary: "Need detail",
  affectedEntityIds: [],
  spatialConstraints: [],
  steps: [],
  costCategory: "low",
  clarification: "Which hill?",
};

function req(over: Partial<AgentTurnRequest<BuildPlan>> = {}): AgentTurnRequest<BuildPlan> {
  const world = sampleWorld();
  return {
    system: SYSTEM_PROMPT,
    context: worldContextText(world),
    messages: [{ role: "user", text: "Build a castle on the selected hill" }],
    tools: buildTools(world),
    allowedPermissions: ["read", "generate", "propose"],
    output: { name: "build_plan", schema: BuildPlan },
    limits: { maxToolCalls: 10, maxOutputTokens: 4000, maxIterations: 5, deadlineAt: Date.now() + 30_000 },
    ...over,
  };
}
const provider = (f: typeof fetch) => new OpenAIProvider({ apiKey: "test-key", fetch: f, maxRetries: 0 });
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 64 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 8 }, total_tokens: 120 };

describe("openai responses loop (doc-derived fixtures)", () => {
  it("executes parallel function calls, echoes reasoning items, sends function_call_output, parses text.format output", async () => {
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAA-opaque" };
    const fc1 = { type: "function_call", id: "fc_1", call_id: "call_1", name: "inspectWorld", arguments: '{"include":["selection"]}', status: "completed" };
    const fc2 = { type: "function_call", id: "fc_2", call_id: "call_2", name: "getTerrainHeight", arguments: '{"points":[{"x":40,"z":-20}]}', status: "completed" };
    const text = JSON.stringify(PLAN);
    const msg = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const { fetch, requests } = scriptedFetch([
      sseReply(openaiSse({ status: "completed", output: [reasoning, fc1, fc2], usage })),
      sseReply(openaiSse({ status: "completed", output: [msg], usage }, { textDeltas: [text.slice(0, 10), text.slice(10)] })),
    ]);
    const res = await provider(fetch).run(req());
    expect(res.output).toEqual(PLAN);
    expect(res.toolCalls.map((c) => c.name)).toEqual(["inspectWorld", "getTerrainHeight"]);
    expect(res.usage).toMatchObject({ inputTokens: 200, cacheReadTokens: 128, reasoningTokens: 16, requests: 2 });

    const first = requests[0]!.body;
    expect(requests[0]!.url).toMatch(/\/responses$/);
    expect(first).toMatchObject({ model: "gpt-6.3-astra", store: false, stream: true, parallel_tool_calls: true, tool_choice: "auto", include: ["reasoning.encrypted_content"] });
    expect(first.text.format).toMatchObject({ type: "json_schema", name: "build_plan", strict: true });
    expect(first.tools[0]).toMatchObject({ type: "function", name: "inspectWorld", strict: true });
    expect(first.tools.every((t: any) => t.parameters.additionalProperties === false)).toBe(true);
    expect(typeof first.prompt_cache_key).toBe("string");

    const second = requests[1]!.body;
    expect(second.input.slice(1).map((i: any) => i.type)).toEqual(["reasoning", "function_call", "function_call", "function_call_output", "function_call_output"]);
    expect(second.input[1].encrypted_content).toBe("gAAAA-opaque");
    expect(second.input[4]).toMatchObject({ type: "function_call_output", call_id: "call_1" });
    expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
  });

  it("refusal content item -> AgentError(refusal)", async () => {
    const msg = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "I can't help with that." }] };
    const { fetch } = scriptedFetch([sseReply(openaiSse({ status: "completed", output: [msg], usage }))]);
    await expect(provider(fetch).run(req())).rejects.toMatchObject({ kind: "refusal" });
  });

  it("status incomplete (max_output_tokens) -> output_truncated", async () => {
    const { fetch } = scriptedFetch([
      sseReply(openaiSse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [], usage }, { terminal: "response.incomplete" })),
    ]);
    await expect(provider(fetch).run(req())).rejects.toMatchObject({ kind: "output_truncated", providerCode: "max_output_tokens" });
  });

  const cases: Array<[number, string | null, string, string]> = [
    [400, "invalid_json_schema", "invalid_request_error", "invalid_request"],
    [401, "invalid_api_key", "invalid_request_error", "auth"],
    [429, "rate_limit_exceeded", "requests", "rate_limit"],
    [429, "insufficient_quota", "insufficient_quota", "auth"],
    [500, null, "server_error", "server"],
    [503, null, "server_error", "overloaded"],
  ];
  for (const [status, code, type, kind] of cases) {
    it(`HTTP ${status} ${code ?? type} -> ${kind}`, async () => {
      const { fetch } = scriptedFetch([openaiError(status, code, type)], { contentType: "application/json" });
      const err = await provider(fetch).run(req()).catch((e) => e);
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
    });
  }
});
