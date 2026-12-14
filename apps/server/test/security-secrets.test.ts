/**
 * Secrets never leave the control plane (security acceptance 7b).
 *
 * A full agent server runs with FAKE but realistic secret values for every credential variable (also
 * placed in process.env, as `.env` loading does in production), the REAL Anthropic provider + SDK
 * against a FAKE Messages API (local SSE server, scripted responses: no network, no key, no spend),
 * and the real local worker sandbox. Every child process spawn is recorded (argv + env). The test
 * then asserts that none of the secret values (raw, base64, URL-encoded; plus the DATABASE_URL
 * password alone; plus any real `.env` secret values, read in-process and never printed) appear in:
 * server logs and stdout/stderr, job payloads (REST + SSE events), /behind output, /api/config/public,
 * error bodies, config errors and the startup feature table, the full AI request bodies (system
 * prompt, tool definitions, messages) and headers (only the Anthropic key, only in its auth header),
 * and the env/argv of every sandbox / worker process.
 *
 * Assertion messages carry secret NAMES only: `leaks()` returns names, never values.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigError, formatFeatureTable, loadConfig } from "../src/config/config.js";
import { REPO_ENV_FILE } from "../src/config/dotenv.js";
import { APP_ORIGIN, as, call, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

// ---- every child process the server starts (local sandbox runner, worker) -----------------------
interface Spawned {
  file: string;
  args: string[];
  env: Record<string, string | undefined> | null;
}
const spawned = vi.hoisted(() => [] as Spawned[]);
vi.mock("node:child_process", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:child_process")>();
  const record =
    <F extends (...a: any[]) => any>(fn: F) =>
    (...a: any[]) => {
      const args = Array.isArray(a[1]) ? a[1] : [];
      const opts = Array.isArray(a[1]) ? a[2] : a[1];
      spawned.push({ file: String(a[0]), args: args.map(String), env: opts && typeof opts === "object" && opts.env ? { ...opts.env } : null });
      return fn(...a);
    };
  const spawn = record(orig.spawn);
  const execFile = record(orig.execFile);
  const fork = record(orig.fork);
  return { ...orig, spawn, execFile, fork, default: { ...orig, spawn, execFile, fork } };
});

// ---- secrets under test -------------------------------------------------------------------------
const hex = (n: number) => randomBytes(n).toString("hex");
const FAKE: Record<string, string> = {
  SESSION_SECRET: `fake-session-secret-${hex(24)}`,
  ANTHROPIC_API_KEY: `sk-ant-api03-FAKE${hex(24)}`,
  OPENAI_API_KEY: `sk-proj-FAKE${hex(24)}`,
  MESHY_API_KEY: `msy_FAKE${hex(16)}`,
  ARCHIL_API_KEY: `archil_FAKE${hex(20)}`,
  DATABASE_URL: `postgres://bp_app:FakeDbPw${hex(8)}@db.invalid:5432/buildparty`,
};
const CONTROL_PLANE_NAMES = ["ARCHIL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MESHY_API_KEY", "SESSION_SECRET", "DATABASE_URL"];

interface Needle {
  name: string;
  text: string;
}

function needlesFor(name: string, value: string): Needle[] {
  const out: Needle[] = [];
  const add = (label: string, v: string) => {
    if (v.length < 8) return;
    for (const t of new Set([v, encodeURIComponent(v), Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url")])) out.push({ name: label, text: t });
  };
  add(name, value);
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      const pw = decodeURIComponent(new URL(value).password);
      if (pw) add(`${name}.password`, pw);
    }
  } catch {
    /* not a URL */
  }
  return out;
}

/** Real `.env` secret values, read in-process (never printed, never injected into the server). */
function realEnvNeedles(): Needle[] {
  if (!existsSync(REPO_ENV_FILE)) return [];
  const env = parseEnv(readFileSync(REPO_ENV_FILE, "utf8"));
  return Object.entries(env)
    .filter(([k, v]) => /KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/i.test(k) && typeof v === "string" && v.trim().length >= 8)
    .flatMap(([k, v]) => needlesFor(`real:${k}`, String(v).trim()));
}

const NEEDLES: Needle[] = [...Object.entries(FAKE).flatMap(([k, v]) => needlesFor(k, v)), ...realEnvNeedles()];

/** Names (never values) of the secrets found in `text`. */
function leaks(text: string, needles: Needle[] = NEEDLES): string[] {
  return [...new Set(needles.filter((n) => text.includes(n.text)).map((n) => n.name))].sort();
}

// ---- fake Anthropic Messages API (FIXTURE) --------------------------------------------------------
interface Captured {
  raw: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}
class FakeAnthropic {
  server!: http.Server;
  base = "";
  requests: Captured[] = [];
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
    this.requests.push({ raw, body, headers: req.headers });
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

/** Read an SSE stream for `ms`, then abort; returns the text received. */
async function readSse(url: string, token: string, ms: number): Promise<{ status: number; text: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  let text = "";
  let status = 0;
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" }, signal: ac.signal });
    status = res.status;
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch {
    /* aborted after ms */
  } finally {
    clearTimeout(timer);
  }
  return { status, text };
}

describe("secrets never leave the control plane", () => {
  const fake = new FakeAnthropic();
  let s: AgentServer;
  const out: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const origWrite = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };

  beforeAll(async () => {
    // Production loads .env into process.env: do the same with the fake values (restored after).
    for (const [k, v] of Object.entries(FAKE)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    process.stdout.write = ((chunk: any, ...rest: any[]) => (out.push(String(chunk)), origWrite.out(chunk, ...rest))) as typeof process.stdout.write;
    process.stderr.write = ((chunk: any, ...rest: any[]) => (out.push(String(chunk)), origWrite.err(chunk, ...rest))) as typeof process.stderr.write;
    await fake.start();
    s = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ...FAKE }, agents: { aiBaseURL: fake.base } });
  }, 120_000);

  afterAll(async () => {
    await s?.stop();
    await fake.stop();
    process.stdout.write = origWrite.out;
    process.stderr.write = origWrite.err;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 120_000);

  it("the fake secrets are live in the server config (the test is meaningful)", () => {
    expect(s.config.ai.anthropicApiKey).toBe(FAKE.ANTHROPIC_API_KEY);
    expect(s.config.session.secret).toBe(FAKE.SESSION_SECRET);
    expect(s.config.storage.archilApiKey).toBe(FAKE.ARCHIL_API_KEY);
    expect(s.config.assets.meshyApiKey).toBe(FAKE.MESHY_API_KEY);
    // Every fake value (and the DB password alone) is registered with the log redactor.
    const registered = s.config.secretValues;
    expect(Object.keys(FAKE).filter((k) => !registered.includes(FAKE[k]!))).toEqual([]);
    expect(registered.includes(new URL(FAKE.DATABASE_URL!).password)).toBe(true);
    // Serialising the config never shows a value.
    expect(leaks(JSON.stringify(s.config))).toEqual([]);
    // Self-check of the detector (names only): raw, base64 and URL-encoded forms are all found.
    expect(leaks(`a ${FAKE.SESSION_SECRET} b`)).toEqual(["SESSION_SECRET"]);
    expect(leaks(Buffer.from(FAKE.MESHY_API_KEY!).toString("base64"))).toEqual(["MESHY_API_KEY"]);
    expect(leaks(`pw=${encodeURIComponent(new URL(FAKE.DATABASE_URL!).password)}`)).toEqual(["DATABASE_URL.password"]);
  });

  it("a full run leaks nothing: logs, jobs (REST + SSE), behind, public config, errors, AI requests, sandbox env", async () => {
    const corpus: Record<string, string> = {};
    const owner = await newGuest(s.baseUrl, "Owner");
    const stranger = await newGuest(s.baseUrl, "Stranger");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Secretless" });
    expect(w.status).toBe(201);
    const worldId: string = w.body.worldId;
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 8, lm.spawn[1], lm.spawn[2] + 8];

    const goodPlan = {
      reply: "Building a small tower where you pointed.",
      intent: "build",
      costCategory: "cheap",
      clarification: null,
      affectedEntityIds: [],
      produces: ["tower"],
      steps: [{ id: "tower", tool: "generateStructure", label: "Building a tower", argsJson: JSON.stringify({ kind: "tower", params: {}, place: { at: "hit" } }), dependsOn: [], waitFor: null }],
      successConditions: [],
      preview: false,
    };
    const badPlan = { ...goodPlan, steps: [{ ...goodPlan.steps[0]!, argsJson: "{not json" }] };
    fake.respond = (body) => {
      const msgs = JSON.stringify(body.messages);
      if (msgs.includes("MARK_BAD")) return { stop: "end_turn", content: [{ type: "text", text: JSON.stringify(badPlan) }] };
      const sawTool = body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_result"));
      return sawTool
        ? { stop: "end_turn", content: [{ type: "text", text: JSON.stringify(goodPlan) }] }
        : { stop: "tool_use", content: [{ type: "tool_use", id: "toolu_fixture_1", name: "inspectWorld", input: { query: "summary", near: null, radius: null } }] };
    };

    // Job 1: model plan -> worker tool in the local sandbox -> applied.
    const j1 = await submit(s.baseUrl, owner, worldId, { prompt: "put a small tower here", selection: selection({ revision: w.body.revision, hit }), baseRevision: w.body.revision });
    expect(j1.r.status).toBe(202);
    corpus["job submit response"] = JSON.stringify(j1.r.body);
    const job1 = await waitJob(s.baseUrl, owner, worldId, j1.jobId, ["applied"], 150_000);
    expect(job1.planner.source).toBe("model");
    // Job 2: invalid plan -> corrective round -> typed failure (error payloads).
    const head = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}`);
    const rev = (await stateOf(s, worldId)).head.revision;
    const j2 = await submit(s.baseUrl, owner, worldId, { prompt: "MARK_BAD place a chest", selection: selection({ revision: rev, hit }), baseRevision: rev });
    const job2 = await waitJob(s.baseUrl, owner, worldId, j2.jobId, ["failed"], 60_000);
    expect(job2.error.code).toBe("planInvalid");

    // REST + SSE job payloads.
    for (const id of [j1.jobId, j2.jobId]) {
      corpus[`job ${id}`] = JSON.stringify((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${id}`)).body);
      corpus[`job events ${id}`] = JSON.stringify((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${id}/events`)).body);
      const sse = await readSse(`${s.baseUrl}/api/worlds/${worldId}/jobs/${id}/events`, owner.token, 1500);
      expect(sse.status).toBe(200);
      expect(sse.text).toContain("data:");
      corpus[`job SSE ${id}`] = sse.text;
    }
    corpus["job list"] = JSON.stringify((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs`)).body);
    // Behind the world.
    const behind = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind`);
    expect(behind.status).toBe(200);
    corpus["/behind"] = JSON.stringify(behind.body);
    corpus["/behind/branching"] = JSON.stringify((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind/branching`)).body);
    // Public config, health, session, world.
    const pub = await call(s.baseUrl, "GET", "/api/config/public");
    expect(pub.status).toBe(200);
    corpus["/api/config/public"] = JSON.stringify(pub.body);
    corpus["/api/health"] = JSON.stringify((await call(s.baseUrl, "GET", "/api/health")).body);
    corpus["/api/session"] = JSON.stringify((await as(s.baseUrl, owner).get("/api/session")).body);
    corpus["world"] = JSON.stringify(head.body);
    // Error bodies.
    const errors = [
      await call(s.baseUrl, "GET", "/api/does-not-exist"),
      await call(s.baseUrl, "POST", "/api/worlds", undefined, { token: owner.token, rawBody: "{nope" }),
      await call(s.baseUrl, "POST", "/api/worlds", { title: "x", description: "y".repeat(40_000) }, { token: owner.token }),
      await call(s.baseUrl, "GET", `/api/worlds/${worldId}/jobs`),
      await as(s.baseUrl, stranger).get(`/api/worlds/${worldId}/behind`),
      await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/job_doesnotexist`),
      await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs`, { prompt: 42, selection: "nope" }),
      await call(s.baseUrl, "POST", "/api/worlds", { title: "x" }, { cookie: owner.cookie, origin: "http://evil.test" }),
      await call(s.baseUrl, "GET", "/api/session", undefined, { token: "bps_notavalidsessiontoken0000" }),
    ];
    expect(errors.map((e) => e.status >= 400)).toEqual(errors.map(() => true));
    corpus["error bodies"] = JSON.stringify(errors.map((e) => ({ status: e.status, body: e.body })));
    // Config errors and the startup table (printed by main.ts) never show values.
    let configError = "";
    try {
      loadConfig({ NODE_ENV: "production", APP_ORIGIN, ...FAKE, SESSION_SECRET: `short${hex(4)}`, PORT: FAKE.MESHY_API_KEY!, AI_PROVIDER: FAKE.OPENAI_API_KEY!, STORAGE_GATEWAY_URL: FAKE.ARCHIL_API_KEY! }, { persistDevSecret: false });
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      configError = String((e as Error).message);
    }
    expect(configError).toMatch(/PORT/);
    corpus["config error"] = configError;
    const loaded = loadConfig({ NODE_ENV: "test", APP_ORIGIN, AI_PROVIDER: "anthropic", ...FAKE }, { persistDevSecret: false });
    corpus["startup feature table"] = formatFeatureTable(loaded.config, loaded.diagnostics) + loaded.diagnostics.warnings.join("\n");

    // Logs (structured, through the redactor) and anything written to stdout/stderr.
    expect(s.logs.length).toBeGreaterThan(10);
    corpus["server logs"] = s.logs.join("\n");
    corpus["stdout/stderr"] = out.join("");

    const found = Object.entries(corpus)
      .map(([where, text]) => [where, leaks(text)] as const)
      .filter(([, names]) => names.length > 0)
      .map(([where, names]) => `${where}: ${names.join(",")}`);
    expect(found).toEqual([]);

    // Everything sent to the AI provider: system prompt, tool definitions, messages, headers.
    expect(fake.requests.length).toBeGreaterThanOrEqual(3);
    expect(fake.requests[0]!.body.system).toBeTruthy();
    expect(fake.requests[0]!.body.tools.length).toBeGreaterThan(0);
    // The capture covers the conversation: the user's prompt reached the messages, not the system prompt.
    expect(fake.requests[0]!.raw).toContain("put a small tower here");
    expect(JSON.stringify(fake.requests[0]!.body.system)).not.toContain("put a small tower here");
    const aiFindings: string[] = [];
    fake.requests.forEach((r, i) => {
      for (const n of leaks(r.raw)) aiFindings.push(`request ${i} body: ${n}`);
      for (const name of CONTROL_PLANE_NAMES) if (r.raw.includes(name)) aiFindings.push(`request ${i} body names ${name}`);
      for (const [h, v] of Object.entries(r.headers)) {
        const names = leaks(String(v));
        const allowed = h === "x-api-key" || h === "authorization" ? ["ANTHROPIC_API_KEY"] : [];
        for (const n of names) if (!allowed.includes(n)) aiFindings.push(`request ${i} header ${h}: ${n}`);
      }
    });
    expect(aiFindings).toEqual([]);
    // The key does go out, but only as the provider credential header.
    expect(leaks(String(fake.requests[0]!.headers["x-api-key"] ?? fake.requests[0]!.headers.authorization))).toEqual(["ANTHROPIC_API_KEY"]);

    // Env and argv of every process the server spawned (the worker runs in the local sandbox).
    const workerRuns = spawned.filter((p) => p.args.some((a) => a.endsWith("worker.bundle.mjs")));
    expect(workerRuns.length).toBeGreaterThanOrEqual(1);
    const spawnFindings: string[] = [];
    spawned.forEach((p, i) => {
      if (p.env === null) spawnFindings.push(`spawn ${i}: inherits the full server env`);
      const env = p.env ?? {};
      for (const k of Object.keys(env)) if (/KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL|CREDENTIAL/i.test(k)) spawnFindings.push(`spawn ${i}: env name ${k}`);
      for (const n of leaks(JSON.stringify(env))) spawnFindings.push(`spawn ${i}: env value ${n}`);
      for (const n of leaks(JSON.stringify(p.args))) spawnFindings.push(`spawn ${i}: argv ${n}`);
    });
    expect(spawnFindings).toEqual([]);
  }, 240_000);
});
