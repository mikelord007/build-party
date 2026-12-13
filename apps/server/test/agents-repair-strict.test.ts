/**
 * The repair turn uses the same strict schemas as the planning call. Regression for the live run
 * where Claude's repair returned a `place.relation` outside the enum and the job failed
 * `repairInvalid`. The REAL Anthropic provider runs against a FAKE Messages API (scripted fixture
 * responses, no network, no key, no spend):
 *  - plan: two towers with a gap constraint they violate (composePrefab -> gapViolation);
 *  - repair 1: widened offsets but `relation: "beside"` (invalid);
 *  - the server rejects it and feeds the error back, naming the allowed relations;
 *  - repair 2: dry-runs its args with the strict `checkStepArgs` read tool, then returns `leftOf`;
 *  - the job applies.
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toAnthropicSchema } from "../src/ai/schema.js";
import { parseActArgs, PLACE_RELATIONS, repairSchemaFor } from "../src/orchestrator/plan.js";
import { as, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

class FakeAnthropic {
  server!: http.Server;
  base = "";
  requests: any[] = [];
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
    if (!req.url!.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    const n = this.requests.length;
    this.requests.push(body);
    const { content, stop } = this.respond(body, n);
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_fixture_${n + 1}` });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("message_start", { type: "message_start", message: { id: `msg_fixture_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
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
    send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 50 } });
    send("message_stop", { type: "message_stop" });
    res.end();
  }
}

const towers = (dx: number, relation: string | null) =>
  JSON.stringify({
    name: "Gate towers",
    parts: [
      { key: "left", kind: "tower", params: { height: 9 }, offset: { x: -dx, y: 0, z: 0 }, yawDeg: 0 },
      { key: "right", kind: "tower", params: { height: 9 }, offset: { x: dx, y: 0, z: 0 }, yawDeg: 0 },
    ],
    gaps: [{ a: "left", b: "right", minGap: 5 }],
    place: relation ? { at: "hit", relation, distance: 2 } : { at: "hit" },
  });

describe("argument validation names the allowed values", () => {
  it("an invalid place.relation lists the enum", () => {
    const r = parseActArgs("composePrefab", towers(8, "beside"));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("place.relation");
      expect(r.error).toContain('"beside"');
      expect(r.error).toContain(PLACE_RELATIONS.join(" | "));
    }
    expect(parseActArgs("composePrefab", towers(8, "leftOf")).ok).toBe(true);
  });

  it("the repair output schema pins stepId to the plan's step ids (strict enum)", () => {
    const schema = repairSchemaFor({ steps: [{ id: "towers" }, { id: "check-gate" }] });
    expect(schema.safeParse({ action: "retry", stepId: "towers", argsJson: "{}", reason: "x" }).success).toBe(true);
    expect(schema.safeParse({ action: "retry", stepId: "nope", argsJson: "{}", reason: "x" }).success).toBe(false);
    expect(JSON.stringify(toAnthropicSchema(schema))).toContain('"check-gate"');
  });
});

describe("repair turn: invalid relation is rejected with the allowed values, then fixed (fake Anthropic, real provider)", () => {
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

  it("re-asks once with the enum named; the valid repair applies", async () => {
    const owner = await newGuest(s.baseUrl, "Planner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Strict repairs" });
    const worldId = w.body.worldId as string;
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
    const plan = {
      reply: "Adding two towers with room between them.",
      intent: "build",
      costCategory: "cheap",
      clarification: null,
      affectedEntityIds: [],
      produces: ["towers"],
      steps: [{ id: "towers", tool: "composePrefab", label: "Placing two little towers", argsJson: towers(1, null), dependsOn: [], waitFor: null }],
      successConditions: ["gap between the towers >= 5 m"],
      preview: false,
    };
    const isRepair = (body: any) => JSON.stringify(body.messages).includes("Return one repair");
    let repairCalls = 0;
    fake.respond = (body) => {
      if (!isRepair(body)) return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify(plan) }] };
      repairCalls++;
      if (repairCalls === 1) return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ action: "retry", stepId: "towers", argsJson: towers(6, "beside"), reason: "moved the towers apart" }) }] };
      if (repairCalls === 2) return { stop: "tool_use", content: [{ type: "tool_use", id: "toolu_fixture_chk", name: "checkStepArgs", input: { tool: "composePrefab", argsJson: towers(6, "leftOf") } }] };
      return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ action: "retry", stepId: "towers", argsJson: towers(6, "leftOf"), reason: "moved the towers apart" }) }] };
    };

    const j = await submit(s.baseUrl, owner, worldId, { prompt: "put two little towers here but leave room for horses", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"], 120_000);

    const repairs = fake.requests.filter(isRepair);
    expect(repairs.length).toBe(3);
    // Same strict read tools as the planning call (incl. checkStepArgs), all strict.
    const planReq = fake.requests.find((b) => !isRepair(b));
    const names = (b: any) => b.tools.map((t: any) => t.name).sort();
    expect(names(repairs[0])).toEqual(names(planReq));
    expect(names(repairs[0])).toContain("checkStepArgs");
    expect(repairs[0].tools.every((t: any) => t.strict === true)).toBe(true);
    // Output schema: stepId is an enum of the plan's step ids.
    expect(JSON.stringify(repairs[0].output_config.format.schema)).toContain('"enum":["towers"]');
    // The rejection fed back to the model names the field and every allowed relation.
    const feedback = JSON.stringify(repairs[1].messages);
    expect(feedback).toContain("rejected by the server");
    expect(feedback).toContain("place.relation");
    for (const r of PLACE_RELATIONS) expect(feedback).toContain(r);
    // The checkStepArgs dry-run succeeded.
    expect(JSON.stringify(repairs[2].messages.at(-1))).toContain('{\\"ok\\":true}');

    expect(job.planner.repairs[0]).toMatchObject({ stepId: "towers", code: "gapViolation", action: "retry" });
    expect(job.planner.repairTurns.count).toBe(2);
    const st = await stateOf(s, worldId);
    const roots = Object.values(st.state.entities).filter((e) => e.author.jobId === j.jobId && e.parent === null);
    expect(roots.length).toBeGreaterThan(0);
  }, 180_000);
});
