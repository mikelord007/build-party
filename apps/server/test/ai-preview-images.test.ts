/**
 * Preview images to the model (AI_SEND_PREVIEWS): the REAL Anthropic provider and SDK against a FAKE
 * Messages API (local SSE server, scripted fixture responses; no network, no key, no spend).
 * - adapter: one bounded image block per request, transcripts hold a placeholder, not the bytes;
 * - end to end: a job renders a preview, a later step fails, and the repair turn carries the preview
 *   PNG as an image block, with no blob hash, path, key or other metadata in the request.
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { AnthropicProvider } from "../src/ai/anthropic.js";
import { MAX_TURN_IMAGE_BYTES } from "../src/ai/provider.js";
import { as, newGuest, testConfig } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

const KEY = "sk-ant-fixture-not-a-real-key";

class FakeAnthropic {
  server!: http.Server;
  base = "";
  requests: Array<{ body: any; raw: string }> = [];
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
    this.requests.push({ body, raw });
    const { content, stop } = this.respond(body, n);
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_fixture_${n + 1}` });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("message_start", { type: "message_start", message: { id: `msg_fixture_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
    content.forEach((b, i) => {
      send("content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } });
      send("content_block_stop", { type: "content_block_stop", index: i });
    });
    send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", { type: "message_stop" });
    res.end();
  }
}

/** A tiny but valid-looking PNG payload (signature + filler); the fake API never decodes it. */
function png(size: number, fill = 7): Uint8Array {
  const b = new Uint8Array(size).fill(fill);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return b;
}

const fake = new FakeAnthropic();
beforeAll(async () => fake.start());
afterAll(async () => fake.stop());

describe("config", () => {
  it("AI_SEND_PREVIEWS defaults on for anthropic, off otherwise, and can be turned off", () => {
    expect(testConfig({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: KEY }).ai.sendPreviews).toBe(true);
    expect(testConfig({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: KEY, AI_SEND_PREVIEWS: "0" }).ai.sendPreviews).toBe(false);
    expect(testConfig({ AI_PROVIDER: "fixture" }).ai.sendPreviews).toBe(false);
  });
});

describe("Anthropic adapter: image blocks", () => {
  const run = (messages: any[]) =>
    new AnthropicProvider({ apiKey: KEY, baseURL: fake.base, maxRetries: 0 }).run({
      system: "Answer with {ok:true}.",
      context: "ctx",
      messages,
      tools: [],
      allowedPermissions: ["read"],
      output: { name: "answer", schema: z.strictObject({ ok: z.boolean() }) },
      limits: { maxToolCalls: 0, maxOutputTokens: 200, maxIterations: 2, deadlineAt: Date.now() + 20_000 },
    });

  it("sends one base64 image block with the last user message; the transcript keeps a placeholder", async () => {
    fake.requests = [];
    fake.respond = () => ({ stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
    const a = png(2048, 1);
    const b = png(1024, 2);
    const res = await run([
      { role: "user", text: "first", images: [png(512, 3)] },
      { role: "assistant", text: "ok" },
      { role: "user", text: "look at this", images: [a, b].map((bytes) => ({ mime: "image/png", bytes })) },
    ]);
    expect(res.output).toEqual({ ok: true });
    const body = fake.requests[0]!.body;
    const blocks = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    const images = blocks.filter((c: any) => c.type === "image");
    expect(images).toHaveLength(1);
    expect(body.messages.at(-1).content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(a).toString("base64") } });
    expect(body.messages.at(-1).content[1].type).toBe("text");
    expect(body.messages.at(-1).content[1].text).toContain("look at this");
    expect(typeof body.messages[0].content).toBe("string");
    // Transcript: placeholder only, never the bytes or the key.
    const t = JSON.stringify(res.transcript);
    expect(t).toContain("[image image/png, 2048 bytes]");
    expect(t).not.toContain(Buffer.from(a).toString("base64").slice(0, 64));
    expect(t).not.toContain(KEY);
  });

  it("drops an image over the size bound", async () => {
    fake.requests = [];
    fake.respond = () => ({ stop: "end_turn", content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
    await run([{ role: "user", text: "huge", images: [{ mime: "image/png", bytes: png(MAX_TURN_IMAGE_BYTES + 1) }] }]);
    expect(fake.requests[0]!.raw).not.toContain('"type":"image"');
  });
});

describe("repair turns carry the latest preview render (end to end)", () => {
  let s: AgentServer;
  beforeAll(async () => {
    s = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: KEY }, agents: { aiBaseURL: fake.base } });
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  }, 120_000);

  it("a failed step after renderPreview sends the PNG as one image block, without hashes, paths or secrets", async () => {
    const owner = await newGuest(s.baseUrl, "Looker");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Previewed" });
    const lm = await landmarks(s, w.body.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
    const plan = {
      reply: "Placing a chest, looking at it, then painting something.",
      intent: "build",
      costCategory: "cheap",
      clarification: null,
      affectedEntityIds: [],
      produces: [],
      steps: [
        { id: "chest", tool: "placePrefab", label: "Placing a chest", argsJson: JSON.stringify({ prefab: "treasure-chest", place: { at: "hit" } }), dependsOn: [], waitFor: null },
        { id: "look", tool: "renderPreview", label: "Rendering a preview", argsJson: JSON.stringify({ steps: ["chest"] }), dependsOn: ["chest"], waitFor: null },
        { id: "paint", tool: "editEntities", label: "Painting a missing thing", argsJson: JSON.stringify({ edits: [{ target: "entity:does-not-exist", colour: "#FF0000" }] }), dependsOn: ["look"], waitFor: null },
      ],
      successConditions: [],
      preview: false,
    };
    fake.requests = [];
    fake.respond = (_b, n) => ({
      stop: "end_turn",
      content: [{ type: "text", text: JSON.stringify(n === 0 ? plan : { action: "skip", stepId: "paint", argsJson: "{}", reason: "there is nothing to paint" }) }],
    });
    const j = await submit(s.baseUrl, owner, w.body.worldId, { prompt: "put a chest here and paint it", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, w.body.worldId, j.jobId, ["applied"], 120_000);
    expect(job.planner.repairs.map((r: any) => r.action)).toEqual(["skip"]);

    expect(fake.requests).toHaveLength(2);
    const repair = fake.requests[1]!;
    const images = repair.body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((c: any) => c.type === "image");
    expect(images).toHaveLength(1);
    expect(images[0].source.type).toBe("base64");
    expect(images[0].source.media_type).toBe("image/png");
    const bytes = Buffer.from(images[0].source.data, "base64");
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(bytes.byteLength).toBeLessThanOrEqual(MAX_TURN_IMAGE_BYTES);
    // The bytes are the preview blob the step produced; nothing else about it is sent.
    const { disk } = await stateOf(s, w.body.worldId);
    const cp = await s.db.query<{ checkpoint: any }>(`SELECT checkpoint FROM agent_job_state WHERE job_id = $1`, [j.jobId]);
    const previewHashes: string[] = (cp.rows[0]?.checkpoint?.steps?.look?.output?.preview?.images ?? []).map((i: any) => i.hash);
    expect(previewHashes.length).toBeGreaterThan(0);
    for (const h of previewHashes) {
      expect(repair.raw).not.toContain(h);
      expect(repair.raw).not.toContain(h.replace("sha256:", ""));
    }
    const sent = await Promise.all(previewHashes.map(async (h) => Buffer.compare(Buffer.from(await disk.getBlob(h)), bytes) === 0));
    expect(sent.some(Boolean)).toBe(true);
    expect(repair.raw).not.toContain(KEY);
    expect(repair.raw).not.toMatch(/sha256:[0-9a-f]{16}|[A-Za-z]:\\\\|\/work\/|SESSION_SECRET|DATABASE_URL/);
    // Transcripts and logs never hold the image data.
    expect(s.logs.join("\n")).not.toContain(images[0].source.data.slice(0, 64));
  }, 180_000);
});
