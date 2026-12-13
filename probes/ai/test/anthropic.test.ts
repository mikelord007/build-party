/**
 * Anthropic adapter driven by a mocked transport replaying DOC-DERIVED response shapes
 * (see test/helpers/transport.ts). Not live results.
 */
import { describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, REFUSAL_FALLBACK_BETA, mapAnthropicError } from "../src/anthropic.ts";
import { BuildPlan, SYSTEM_PROMPT, buildTools, sampleWorld, worldContextText, type StubLog } from "../src/plan-schema.ts";
import { AgentError, type AgentEvent, type AgentTurnRequest } from "../src/provider.ts";
import { anthropicError, anthropicSse, scriptedFetch, sseReply } from "./helpers/transport.ts";

const PLAN: BuildPlan = {
  intent: "create",
  summary: "Castle on hill_01",
  affectedEntityIds: ["hill_01", "new:castle_1"],
  spatialConstraints: [{ kind: "on_top_of", subjectEntityId: "new:castle_1", targetEntityId: "hill_01", value: null, note: "summit" }],
  steps: [
    { id: "s1", tool: "inspectWorld", args: [{ name: "include", valueJson: '["selection"]' }], dependsOn: [], successCondition: "selection known" },
    { id: "s2", tool: "generateStructure", args: [{ name: "archetype", valueJson: '"castle"' }], dependsOn: ["s1"], successCondition: "job done" },
  ],
  costCategory: "high",
  clarification: null,
};

function req(over: Partial<AgentTurnRequest<BuildPlan>> = {}, log?: StubLog): AgentTurnRequest<BuildPlan> {
  const world = sampleWorld();
  return {
    system: SYSTEM_PROMPT,
    context: worldContextText(world),
    messages: [{ role: "user", text: "Build a castle on the selected hill" }],
    tools: buildTools(world, log),
    allowedPermissions: ["read", "generate", "propose"],
    output: { name: "build_plan", schema: BuildPlan },
    limits: { maxToolCalls: 10, maxOutputTokens: 4000, maxIterations: 6, deadlineAt: Date.now() + 30_000 },
    ...over,
  };
}

const provider = (f: typeof fetch, extra: Partial<ConstructorParameters<typeof AnthropicProvider>[0]> = {}) =>
  new AnthropicProvider({ apiKey: "test-key", fetch: f, maxRetries: 0, ...extra });

describe("anthropic tool loop (doc-derived fixtures)", () => {
  it("runs parallel tool calls, returns all results in ONE user message, then parses the structured plan", async () => {
    const { fetch, requests } = scriptedFetch([
      sseReply(
        anthropicSse({
          content: [
            { type: "thinking", thinking: "", signature: "sig_abc" },
            { type: "text", text: "Let me look." },
            { type: "tool_use", id: "toolu_01A", name: "inspectWorld", input: { include: ["selection"] } },
            { type: "tool_use", id: "toolu_01B", name: "getTerrainHeight", input: { points: [{ x: 40, z: -20 }] } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 4, output_tokens: 120, cache_creation_input_tokens: 3800 },
        }),
      ),
      sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 300, cache_read_input_tokens: 3800 } })),
    ]);
    const events: AgentEvent[] = [];
    const res = await provider(fetch).run(req({ onEvent: (e) => events.push(e) }));

    expect(res.output).toEqual(PLAN);
    expect(res.provider).toBe("anthropic");
    expect(res.toolCalls.map((c) => [c.name, c.ok])).toEqual([["inspectWorld", true], ["getTerrainHeight", true]]);
    expect(res.usage).toMatchObject({ inputTokens: 6, outputTokens: 420, cacheWriteTokens: 3800, cacheReadTokens: 3800, requests: 2 });
    expect(res.requestIds).toEqual(["req_mock_1", "req_mock_2"]);
    expect(events.some((e) => e.type === "text_delta")).toBe(true);

    // Request shape
    const first = requests[0]!.body;
    expect(requests[0]!.url).toMatch(/\/v1\/messages$/);
    expect(requests[0]!.headers["anthropic-version"]).toBe("2026-10-21");
    expect(requests[0]!.headers["anthropic-beta"]).toContain(REFUSAL_FALLBACK_BETA);
    expect(first.fallbacks).toBe("default");
    expect(first.model).toBe("claude-opus-5-5");
    expect(first.stream).toBe(true);
    expect(first.output_config.format.type).toBe("json_schema");
    expect(first.output_config.format.schema.additionalProperties).toBe(false);
    expect(first.output_config.effort).toBe("high");
    expect(first.thinking).toBeUndefined(); // Opus 5.5: adaptive is implicit; disabled/budget_tokens would 400
    expect(first.temperature).toBeUndefined();
    expect(first.tool_choice).toEqual({ type: "auto" });
    expect(first.cache_control).toEqual({ type: "ephemeral" });
    expect(first.system).toEqual([{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "5m" } }]);
    expect(first.tools.every((t: any) => t.strict === true && t.input_schema.additionalProperties === false)).toBe(true);
    expect(first.messages[0].content).toContain("<world_context>");

    // Second request: assistant content echoed unchanged (thinking signature kept), then ONE user message of tool_results
    const second = requests[1]!.body;
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1].role).toBe("assistant");
    expect(second.messages[1].content[0]).toMatchObject({ type: "thinking", signature: "sig_abc" });
    expect(second.messages[2].role).toBe("user");
    expect(second.messages[2].content.map((b: any) => [b.type, b.tool_use_id])).toEqual([
      ["tool_result", "toolu_01A"],
      ["tool_result", "toolu_01B"],
    ]);
    // Stable prefix is byte-identical across iterations (prompt cache)
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
  });

  it("answers forbidden / invalid / unknown tool calls with is_error results instead of executing", async () => {
    const log: StubLog = { generated: [], proposals: [] };
    const { fetch, requests } = scriptedFetch([
      sseReply(
        anthropicSse({
          content: [
            { type: "tool_use", id: "t1", name: "generateStructure", input: { archetype: "castle", description: "x", anchor: { x: 0, y: 0, z: 0 }, footprint: { width: 1, depth: 1 }, height: 1, features: [] } },
            { type: "tool_use", id: "t2", name: "findEntities", input: { query: "hill", kind: "any", limit: 500 } },
            { type: "tool_use", id: "t3", name: "nope", input: {} },
          ],
          stop_reason: "tool_use",
        }),
      ),
      sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" })),
    ]);
    const res = await provider(fetch).run(req({ allowedPermissions: ["read"] }, log));
    expect(log.generated).toHaveLength(0);
    const results = requests[1]!.body.messages[2].content;
    expect(results.every((r: any) => r.is_error === true)).toBe(true);
    expect(results[0].content).toMatch(/requires permission 'generate'/);
    expect(results[1].content).toMatch(/limit/); // Zod max(50) enforced client-side (Anthropic grammar drops maximum)
    expect(results[2].content).toMatch(/unknown tool/);
    expect(res.toolCalls.every((c) => !c.ok)).toBe(true);
  });

  it("enforces the tool-call budget and switches to tool_choice none", async () => {
    const call = (id: string) => ({ type: "tool_use" as const, id, name: "getTerrainHeight", input: { points: [{ x: 0, z: 0 }] } });
    const { fetch, requests } = scriptedFetch([
      sseReply(anthropicSse({ content: [call("a"), call("b"), call("c")], stop_reason: "tool_use" })),
      sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" })),
    ]);
    const res = await provider(fetch).run(req({ limits: { maxToolCalls: 2, maxOutputTokens: 1000, maxIterations: 4, deadlineAt: Date.now() + 10_000 } }));
    expect(res.toolCalls.filter((c) => c.ok)).toHaveLength(2);
    expect(res.toolCalls[2]!.error).toMatch(/budget exhausted/);
    expect(requests[1]!.body.tool_choice).toEqual({ type: "none" });
  });

  it("resumes pause_turn by echoing the assistant turn with no extra user text", async () => {
    const { fetch, requests } = scriptedFetch([
      sseReply(anthropicSse({ content: [{ type: "text", text: "" }], stop_reason: "pause_turn" })),
      sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" })),
    ]);
    await provider(fetch).run(req());
    const msgs = requests[1]!.body.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].role).toBe("assistant");
  });

  it("maps stop_reason refusal (with stop_details category) to AgentError(refusal)", async () => {
    const { fetch } = scriptedFetch([
      sseReply(anthropicSse({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "declined" } })),
    ]);
    const err = await provider(fetch).run(req()).catch((e) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect(err).toMatchObject({ kind: "refusal", providerCode: "cyber", retryable: false });
  });

  it("never runs tools from a max_tokens turn", async () => {
    const log: StubLog = { generated: [], proposals: [] };
    const { fetch } = scriptedFetch([
      sseReply(anthropicSse({ content: [{ type: "tool_use", id: "t", name: "proposeChanges", input: { changes: [] } }], stop_reason: "max_tokens" })),
    ]);
    const err = await provider(fetch).run(req({}, log)).catch((e) => e);
    expect(err).toMatchObject({ kind: "output_truncated" });
    expect(log.proposals).toHaveLength(0);
  });

  it("rejects final output that fails Zod validation", async () => {
    const { fetch } = scriptedFetch([sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify({ ...PLAN, costCategory: "huge" }) }], stop_reason: "end_turn" }))]);
    await expect(provider(fetch).run(req())).rejects.toMatchObject({ kind: "output_invalid" });
  });

  it("sends no beta header when refusalFallback is off", async () => {
    const { fetch, requests } = scriptedFetch([sseReply(anthropicSse({ content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" }))]);
    await provider(fetch, { refusalFallback: "off", cacheTtl: "1h" }).run(req());
    expect(requests[0]!.headers["anthropic-beta"]).toBeUndefined();
    expect(requests[0]!.body.fallbacks).toBeUndefined();
    expect(requests[0]!.body.system[0].cache_control.ttl).toBe("1h");
  });
});

describe("anthropic error mapping (doc-derived error bodies)", () => {
  const cases: Array<[number, string, string]> = [
    [400, "invalid_request_error", "invalid_request"],
    [401, "authentication_error", "auth"],
    [402, "billing_error", "auth"],
    [403, "permission_error", "auth"],
    [404, "not_found_error", "invalid_request"],
    [413, "request_too_large", "invalid_request"],
    [429, "rate_limit_error", "rate_limit"],
    [500, "api_error", "server"],
    [504, "timeout_error", "timeout"],
    [529, "overloaded_error", "overloaded"],
  ];
  for (const [status, type, kind] of cases) {
    it(`${status} ${type} -> ${kind}`, async () => {
      const { fetch } = scriptedFetch([anthropicError(status, type)], { contentType: "application/json" });
      const err = await provider(fetch).run(req()).catch((e) => e);
      expect(err).toBeInstanceOf(AgentError);
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
      expect(err.requestId).toBe(`req_err_${status}`);
    });
  }

  it("mid-stream error event (HTTP 200) maps by error.type", () => {
    const e = new Anthropic.APIError(undefined, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", undefined, "overloaded_error");
    expect(mapAnthropicError(e, false).kind).toBe("overloaded");
  });

  it("maps an SSE `error` event delivered mid-stream", async () => {
    const body =
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n` +
      `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`;
    const { fetch } = scriptedFetch([sseReply(body)]);
    const err = await provider(fetch).run(req()).catch((e) => e);
    expect(err).toMatchObject({ kind: "overloaded", retryable: true });
  });

  it("caller abort -> aborted; deadline -> timeout", async () => {
    const ac = new AbortController();
    ac.abort();
    const { fetch } = scriptedFetch([sseReply(anthropicSse({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }))]);
    const aborted = await provider(fetch).run(req({ limits: { maxToolCalls: 1, maxOutputTokens: 100, maxIterations: 1, deadlineAt: Date.now() + 5000, signal: ac.signal } })).catch((e) => e);
    expect(aborted.kind).toBe("aborted");

    const late = await provider(fetch).run(req({ limits: { maxToolCalls: 1, maxOutputTokens: 100, maxIterations: 1, deadlineAt: Date.now() - 1 } })).catch((e) => e);
    expect(late.kind).toBe("timeout");
    expect(mapAnthropicError(new Anthropic.APIUserAbortError(), true).kind).toBe("timeout");
    expect(mapAnthropicError(new Anthropic.APIConnectionTimeoutError(), false).kind).toBe("timeout");
    expect(mapAnthropicError(new Anthropic.APIConnectionError({ message: "ECONNRESET" }), false).kind).toBe("network");
  });
});
