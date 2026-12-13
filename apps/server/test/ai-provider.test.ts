/**
 * Provider layer tests. The Anthropic path runs the REAL provider and SDK against a FAKE Messages
 * API (a local SSE server with scripted, labelled fixture responses; no network, no key, no spend)
 * to check the request shape (prompt caching, effort, no forced tool_choice, strict tools,
 * structured output), parallel tool calls in one user turn, usage/cache accounting and request ids
 * end to end through a real job. Live Anthropic runs are in ai-live.test.ts (AI_LIVE=1).
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentProvider } from "../src/ai/factory.js";
import { FIXTURE_LABEL, FixtureProvider } from "../src/ai/fixture.js";
import { AgentError } from "../src/ai/provider.js";
import { checkAnthropicRequestBudget, lintPortableSchema, toAnthropicSchema } from "../src/ai/schema.js";
import { loadConfig } from "../src/config/config.js";
import { Plan, Repair, repairSchemaFor } from "../src/orchestrator/plan.js";
import { readTools } from "../src/orchestrator/tools.js";
import { as, newGuest, testConfig } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

describe("provider selection", () => {
  it("fixture is labelled as fixture, never as a model", () => {
    const b = createAgentProvider(testConfig({ AI_PROVIDER: "fixture" }));
    expect(b.label).toEqual({ name: "fixture" });
    expect(b.provider).toBeInstanceOf(FixtureProvider);
    expect(b.provider.model).toBeNull();
    expect(FIXTURE_LABEL).toMatch(/not a model/);
  });

  it("a selected provider without credentials is a typed not_configured error (no silent fixture)", () => {
    for (const p of ["anthropic", "openai"] as const) {
      // Startup config already refuses this combination; the factory guards it again on its own.
      expect(() => testConfig({ AI_PROVIDER: p })).toThrow(p === "anthropic" ? /ANTHROPIC_API_KEY/ : /OPENAI_API_KEY/);
      const cfg = testConfig({ AI_PROVIDER: "fixture" });
      const err = (() => {
        try {
          createAgentProvider({ ...cfg, ai: { ...cfg.ai, provider: p, anthropicApiKey: null, openaiApiKey: null } });
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(AgentError);
      expect((err as AgentError).kind).toBe("not_configured");
    }
  });

  it("hosted mode requires an explicit AI_PROVIDER", () => {
    let problems = "";
    try {
      loadConfig({ HOSTED: "1", NODE_ENV: "production", APP_ORIGIN: "https://bp.example", SESSION_SECRET: "x".repeat(48), DATABASE_URL: "postgres://u:p@localhost/db", STORAGE_PROVIDER: "local", ASSET_PROVIDER: "procedural" }, { persistDevSecret: false });
    } catch (e) {
      problems = String((e as Error).message);
    }
    expect(problems).toMatch(/AI_PROVIDER/);
  });

  it("planner/repair schemas stay inside Anthropic strict-schema limits", () => {
    const tools = readTools(() => {
      throw new Error("not called");
    });
    const toolSchemas = tools.map((t) => toAnthropicSchema(t.input));
    for (const s of [...toolSchemas, toAnthropicSchema(Plan), toAnthropicSchema(Repair)]) {
      const lint = lintPortableSchema(s, { target: "anthropic" });
      expect(lint.errors).toEqual([]);
    }
    expect(checkAnthropicRequestBudget(toolSchemas, toAnthropicSchema(Plan))).toEqual([]);
    // The repair turn sends the same strict read tools plus its per-plan output schema.
    const repairOut = toAnthropicSchema(repairSchemaFor({ steps: [{ id: "castle" }, { id: "towers" }, { id: "check-gate" }] }));
    expect(lintPortableSchema(repairOut, { target: "anthropic" }).errors).toEqual([]);
    expect(checkAnthropicRequestBudget(toolSchemas, repairOut)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Fake Anthropic Messages API (FIXTURE)
// ---------------------------------------------------------------------------------------------

interface Captured {
  body: any;
  headers: http.IncomingHttpHeaders;
}

class FakeAnthropic {
  server!: http.Server;
  base = "";
  requests: Captured[] = [];
  /** Returns the assistant content blocks + stop reason for the n-th request. */
  respond: (body: any, n: number) => { content: any[]; stop: string } = () => ({ content: [{ type: "text", text: "{}" }], stop: "end_turn" });

  async start() {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = "";
    for await (const c of req) raw += c;
    if (!req.url!.startsWith("/v1/messages")) {
      res.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw);
    const n = this.requests.length;
    this.requests.push({ body, headers: req.headers });
    const { content, stop } = this.respond(body, n);
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_fixture_${n + 1}` });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // Second and later requests "hit" the cache for the stable prefix.
    const usage = { input_tokens: 200, output_tokens: 0, cache_creation_input_tokens: n === 0 ? 3000 : 0, cache_read_input_tokens: n === 0 ? 0 : 3000 };
    send("message_start", { type: "message_start", message: { id: `msg_fixture_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
    content.forEach((b, i) => {
      if (b.type === "tool_use") {
        send("content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
        send("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
      } else {
        send("content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
        send("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } });
      }
      send("content_block_stop", { type: "content_block_stop", index: i });
    });
    send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 150 } });
    send("message_stop", { type: "message_stop" });
    res.end();
  }
}

describe("Anthropic provider against a fake Messages API (fixture server, real SDK)", () => {
  const fake = new FakeAnthropic();
  let s: AgentServer;

  beforeAll(async () => {
    await fake.start();
    s = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-fixture-not-a-real-key" }, agents: { aiBaseURL: fake.base } });
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
    await fake.stop();
  }, 120_000);

  it("plans with parallel read tools, caches the prefix, accounts usage, labels the model, commits", async () => {
    const owner = await newGuest(s.baseUrl, "Planner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Modelled" });
    const lm = await landmarks(s, w.body.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 5, lm.spawn[1], lm.spawn[2] + 5];
    const plan = {
      reply: "Placing two treasure chests where you pointed.",
      intent: "build",
      costCategory: "cheap",
      clarification: null,
      affectedEntityIds: [],
      produces: ["chests"],
      steps: [{ id: "chests", tool: "placePrefab", label: "Placing 2 treasure chests", argsJson: JSON.stringify({ prefab: "treasure-chest", place: { at: "hit" }, count: 2, spacing: 3 }), dependsOn: [], waitFor: null }],
      successConditions: [],
      preview: false,
    };
    fake.respond = (_body, n) =>
      n === 0
        ? {
            stop: "tool_use",
            content: [
              { type: "text", text: "Looking around first." },
              { type: "tool_use", id: "toolu_fixture_1", name: "inspectWorld", input: { query: "summary", near: null, radius: null } },
              { type: "tool_use", id: "toolu_fixture_2", name: "findEntities", input: { name: null, tag: "chest", type: null, near: "hit", limit: 5 } },
            ],
          }
        : { stop: "end_turn", content: [{ type: "text", text: JSON.stringify(plan) }] };

    const secret = "my-private-wording-xyzzy";
    const j = await submit(s.baseUrl, owner, w.body.worldId, { prompt: `put two treasure chests here ${secret}`, selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    expect(j.r.body.job.provider).toEqual({ name: "anthropic", model: "claude-opus-5-5" });
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["applied"], 60_000);

    // Request shape.
    expect(fake.requests).toHaveLength(2);
    const [r1, r2] = fake.requests as [Captured, Captured];
    expect(r1.headers["x-api-key"] ?? r1.headers.authorization).toMatch(/sk-ant-fixture-not-a-real-key/);
    expect(r1.body.stream).toBe(true);
    expect(r1.body.tool_choice).toEqual({ type: "auto" });
    expect(r1.body.thinking).toBeUndefined();
    expect(r1.body.output_config.effort).toBeTruthy();
    expect(r1.body.output_config.format.type).toBe("json_schema");
    expect(r1.body.system.at(-1).cache_control.type).toBe("ephemeral");
    expect(r1.body.tools.every((t: any) => t.strict === true)).toBe(true);
    expect(r1.body.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["inspectWorld", "findEntities"]));
    // The stable prefix is byte-identical across iterations (cache hit), volatile context is in messages.
    expect(JSON.stringify(r2.body.system)).toBe(JSON.stringify(r1.body.system));
    expect(JSON.stringify(r2.body.tools)).toBe(JSON.stringify(r1.body.tools));
    expect(JSON.stringify(r1.body.system)).not.toContain(secret);
    expect(JSON.stringify(r1.body.messages)).toContain(secret);
    // Both parallel tool results go back in ONE user message.
    const last = r2.body.messages.at(-1);
    expect(last.role).toBe("user");
    expect(last.content.map((c: any) => c.tool_use_id)).toEqual(["toolu_fixture_1", "toolu_fixture_2"]);
    // No secrets in the prompt.
    expect(JSON.stringify(r1.body)).not.toMatch(/sk-ant|SESSION_SECRET|DATABASE_URL/);

    // Planner metadata + usage ledger.
    expect(job.planner.source).toBe("model");
    expect(job.planner.provider).toBe("anthropic");
    expect(job.planner.toolRounds).toBeGreaterThanOrEqual(1);
    expect(job.planner.toolCalls).toBe(2);
    expect(job.planner.usage.cacheReadTokens).toBe(3000);
    expect(job.planner.usage.requests).toBe(2);
    const rows = await s.db.query<{ category: string; provider: string; input_tokens: string; estimated_cost_micros: string }>(`SELECT category, provider, input_tokens, estimated_cost_micros FROM usage_ledger WHERE job_id = $1`, [j.jobId]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.category).toBe("ai:plan");
    expect(rows.rows[0]!.provider).toBe("anthropic");
    expect(Number(rows.rows[0]!.estimated_cost_micros)).toBeGreaterThan(0);
    expect(s.logs.join("\n")).toContain("req_fixture_1");
    expect(s.logs.join("\n")).not.toContain("sk-ant-fixture-not-a-real-key");

    const st = await stateOf(s, w.body.worldId);
    expect(Object.values(st.state.entities).filter((e) => e.parent === null && e.author.jobId === j.jobId)).toHaveLength(2);
  }, 120_000);

  it("an invalid plan gets one corrective round, then a typed failure", async () => {
    const owner = await newGuest(s.baseUrl, "Planner2");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Bad plans" });
    fake.requests = [];
    fake.respond = () => ({ stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ reply: "x", intent: "build", costCategory: "cheap", clarification: null, affectedEntityIds: [], produces: [], steps: [{ id: "a", tool: "placePrefab", label: "x", argsJson: "{not json", dependsOn: [], waitFor: null }], successConditions: [], preview: false }) }] });
    const j = await submit(s.baseUrl, owner, w.body.worldId, { prompt: "place a chest", selection: selection({ revision: w.body.revision, hit: [0, 0, 0] }), baseRevision: w.body.revision });
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["failed"], 60_000);
    expect(job.error.code).toBe("planInvalid");
    expect(fake.requests).toHaveLength(2);
    expect(JSON.stringify(fake.requests[1]!.body.messages.at(-1))).toMatch(/rejected by the server/);
  }, 120_000);
});
