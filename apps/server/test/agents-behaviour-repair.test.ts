/**
 * game-sdk compile diagnostics feed the orchestrator's repair loop. The REAL Anthropic provider and
 * SDK run against a FAKE Messages API (local SSE server, scripted and labelled fixture responses; no
 * network, no key, no spend). The scripted "model" first dry-runs a template through the strict
 * `checkBehaviourTemplate` read tool (gets the templateInvalid diagnostics back as a tool error), then
 * plans a custom behaviour whose document does not compile; the repair turn must receive the
 * compiler diagnostics, and its corrected document is compiled, stored by hash and committed.
 */
import http from "node:http";
import { compileBehaviour, contentHashOfJson, doc } from "@buildparty/game-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest } from "./helpers.js";
import { events, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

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

describe("behaviour compile errors -> repair (fake Anthropic, real provider + compiler)", () => {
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

  it("diagnostics reach the repair turn; the corrected document is compiled and committed", async () => {
    const owner = await newGuest(s.baseUrl, "Planner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Repairs" });
    const worldId = w.body.worldId as string;
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 4, lm.spawn[1], lm.spawn[2] + 4];

    const broken = doc("greeter", { rules: [{ on: { type: "interact" }, do: [{ type: "explode" } as never] }] });
    const fixed = doc("greeter", { rules: [{ on: { type: "interact" }, do: [{ type: "toast", players: "event", text: "Hello!" }] }] });
    expect(compileBehaviour(broken).ok).toBe(false);
    const args = (d: unknown) => JSON.stringify({ target: "step:lever", key: "greeter", behaviour: { kind: "custom", params: {}, document: d } });
    const plan = {
      reply: "Adding a lever that greets you.",
      intent: "mixed",
      costCategory: "cheap",
      clarification: null,
      affectedEntityIds: [],
      produces: [],
      steps: [
        { id: "lever", tool: "placePrefab", label: "Placing a lever", argsJson: JSON.stringify({ prefab: "lever", place: { at: "hit" } }), dependsOn: [], waitFor: null },
        { id: "greet", tool: "attachBehaviour", label: "Making the lever greet players", argsJson: args(broken), dependsOn: ["lever"], waitFor: null },
      ],
      successConditions: [],
      preview: false,
    };
    const isRepair = (body: any) => JSON.stringify(body.messages).includes("Return one repair");
    fake.respond = (body, n) => {
      if (isRepair(body)) return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ action: "retry", stepId: "greet", argsJson: args(fixed), reason: "replaced the unknown action with a greeting toast" }) }] };
      if (n === 0)
        return {
          stop: "tool_use",
          content: [{ type: "tool_use", id: "toolu_fixture_1", name: "checkBehaviourTemplate", input: { template: "treasureHunt", target: "", args: [{ name: "coinz", valueJson: "100" }] } }],
        };
      return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify(plan) }] };
    };

    const j = await submit(s.baseUrl, owner, worldId, { prompt: "put a lever here that says hello", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"], 90_000);

    // The strict read tools are offered; the template dry-run's diagnostics went back as a tool error.
    const first = fake.requests[0];
    expect(first.tools.every((t: any) => t.strict === true)).toBe(true);
    expect(first.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["checkBehaviourTemplate", "checkRules"]));
    const toolResult = JSON.stringify(fake.requests[1].messages.at(-1));
    expect(toolResult).toMatch(/templateInvalid|unknownParam|coinz/);

    // The repair turn saw the compiler's diagnostics for the failed step.
    const repairReq = fake.requests.find(isRepair);
    expect(repairReq).toBeTruthy();
    const repairText = JSON.stringify(repairReq.messages);
    expect(repairText).toContain("behaviourInvalid");
    expect(repairText).toContain("diagnostics");
    expect(repairText).toMatch(/rules/);
    expect(job.planner.repairs[0]).toMatchObject({ stepId: "greet", code: "behaviourInvalid", action: "retry" });
    const ev = await events(s.baseUrl, owner, worldId, j.jobId);
    const failed = ev.events.find((e) => e.kind === "step" && e.payload.stepId === "greet" && e.payload.status === "failed");
    expect(failed?.payload.code).toBe("behaviourInvalid");
    expect(Array.isArray(failed?.payload.details?.diagnostics)).toBe(true);

    // The corrected document is compiled (canonical bytes, sha256 ref) and attached to the new lever.
    const st = await stateOf(s, worldId);
    const lever = Object.values(st.state.entities).find((e) => e.author.jobId === j.jobId && e.parent === null)!;
    const b = lever.behaviours.find((x) => x.key === "greeter")!;
    expect(b.ref).toBe(contentHashOfJson(fixed));
    expect((await st.disk.getBlob(b.ref, "behaviour")).byteLength).toBeGreaterThan(10);
  }, 180_000);
});
