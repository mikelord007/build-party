/**
 * Server-side agent quotas and cost controls: per-world daily generations, per-world and global
 * concurrency (atomic under concurrent submits), global daily spend, job deadlines, per-call output
 * budgets, the high-cost confirmation gate and the `agentUnavailable` error code.
 */
import http from "node:http";
import { createId } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { estimateJobCost, needsHighCostConfirmation } from "../src/orchestrator/submit.js";
import { landmarks, selection, startAgentServer, submit, waitJob, type AgentServer } from "./agents-helpers.js";
import { as, newGuest, testConfig, worldWithRoles } from "./helpers.js";

const sel = selection({ revision: 1, hit: [0, 0, 0] });
const cancel = (s: AgentServer, g: { token: string }, worldId: string, jobId: string) => as(s.baseUrl, g as never).post(`/api/worlds/${worldId}/jobs/${jobId}/cancel`, {});

describe("quotas: world / global limits (jobs stay queued: orchestrator not started)", () => {
  let q: AgentServer;
  beforeAll(async () => {
    q = await startAgentServer({
      env: { QUOTA_GENERATIONS_PER_WORLD_PER_DAY: "3", JOB_CONCURRENCY_PER_USER: "5", JOB_CONCURRENCY_PER_WORLD: "2", JOB_CONCURRENCY_GLOBAL: "3", DAILY_SPEND_CAP_GLOBAL_USD: "1" },
      agents: { autoStart: false },
    });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
  }, 120_000);

  it("per-world and global concurrency hold under concurrent submits; per-world daily generations and global spend are enforced", async () => {
    const w1 = await worldWithRoles(q.baseUrl);
    // 4 concurrent submits into one world (per-world concurrency 2): exactly 2 accepted.
    const burst = await Promise.all([0, 1, 2, 3].map((i) => submit(q.baseUrl, i % 2 ? w1.builder : w1.owner, w1.worldId, { prompt: `build a castle ${i}`, selection: sel })));
    const accepted = burst.filter((b) => b.r.status === 202);
    expect(accepted).toHaveLength(2);
    for (const b of burst.filter((x) => x.r.status !== 202)) {
      expect(b.r.status).toBe(429);
      expect(b.r.body.error.code).toBe("rateLimited");
      expect(b.r.body.error.details.reason).toBe("concurrencyWorld");
    }
    // Global concurrency 3: one more in another world fits, the next does not.
    const w2 = await worldWithRoles(q.baseUrl);
    const g1 = await submit(q.baseUrl, w2.owner, w2.worldId, { prompt: "plant a forest", selection: sel });
    expect(g1.r.status).toBe(202);
    const g2 = await submit(q.baseUrl, w2.builder, w2.worldId, { prompt: "plant a forest", selection: sel });
    expect(g2.r.status).toBe(429);
    expect(g2.r.body.error.details.reason).toBe("concurrencyGlobal");

    // Per-world daily generations (3): w1 has created 2 today; one more fits, then it is refused.
    for (const b of accepted) expect((await cancel(q, b === burst[1] || b === burst[3] ? w1.builder : w1.owner, w1.worldId, b.jobId)).status).toBe(200);
    expect((await cancel(q, w2.owner, w2.worldId, g1.jobId)).status).toBe(200);
    const third = await submit(q.baseUrl, w1.owner, w1.worldId, { prompt: "a third thing", selection: sel });
    expect(third.r.status).toBe(202);
    await cancel(q, w1.owner, w1.worldId, third.jobId);
    const fourth = await submit(q.baseUrl, w1.builder, w1.worldId, { prompt: "a fourth thing", selection: sel });
    expect(fourth.r.status).toBe(429);
    expect(fourth.r.body.error.details).toMatchObject({ reason: "dailyGenerationsWorld", limit: 3 });

    // Global daily spend ($1): someone else spent $1.50 today -> nobody can submit.
    await q.db.query(`INSERT INTO usage_ledger (job_id, category, user_id, world_id, day, provider, estimated_cost_micros) VALUES ('job_spent_elsewhere', 'ai:plan', $1, $2, (now() AT TIME ZONE 'utc')::date, 'anthropic', 1500000)`, [w1.owner.userId, w1.worldId]);
    const spend = await submit(q.baseUrl, w2.owner, w2.worldId, { prompt: "plant a forest", selection: sel });
    expect(spend.r.status).toBe(429);
    expect(spend.r.body.error.details.reason).toBe("dailySpendGlobal");
  }, 120_000);
});

describe("high-cost confirmation and agentUnavailable", () => {
  let q: AgentServer;
  beforeAll(async () => {
    q = await startAgentServer({ agents: { autoStart: false } });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
  }, 120_000);

  it("estimates fan-out generically", () => {
    const cfg = testConfig();
    expect(estimateJobCost(cfg, { prompt: "generate a 3d model of a stone fox statue", costCategory: "expensive" })).toMatchObject({ generations: 1 });
    expect(needsHighCostConfirmation(estimateJobCost(cfg, { prompt: "generate a 3d model of a stone fox statue", costCategory: "expensive" }))).toBe(false);
    expect(estimateJobCost(cfg, { prompt: "generate 6 dragon statues", costCategory: "expensive" }).generations).toBe(6);
    expect(estimateJobCost(cfg, { prompt: "generate a statue of a knight, give me 4 alternatives", costCategory: "expensive" }).generations).toBe(4);
    expect(estimateJobCost(cfg, { prompt: "plant a forest", costCategory: "standard" }).generations).toBe(0);
    // Any alternatives fan-out is a high-cost fan-out (one worker generation per variant), even for
    // procedural kinds: the alternatives service refuses it without the confirmation, so ask up front.
    expect(estimateJobCost(cfg, { prompt: "build a castle", costCategory: "standard", fanOut: 4 })).toMatchObject({ generations: 4, alternatives: 4 });
    expect(needsHighCostConfirmation(estimateJobCost(cfg, { prompt: "build a castle", costCategory: "standard", fanOut: 4 }))).toBe(true);
    expect(needsHighCostConfirmation(estimateJobCost(cfg, { prompt: "build a castle, show me 2 versions", costCategory: "standard" }))).toBe(true);
    expect(needsHighCostConfirmation(estimateJobCost(cfg, { prompt: "build a castle", costCategory: "standard" }))).toBe(false);
    expect(needsHighCostConfirmation(estimateJobCost(cfg, { prompt: "x", costCategory: "expensive", generations: 3 }))).toBe(true);
  });

  it("a high-cost submit needs confirmHighCost: 402 with the estimate, then accepted when confirmed", async () => {
    const w = await worldWithRoles(q.baseUrl);
    const r1 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "generate 6 dragon statues around the lake", selection: sel });
    expect(r1.r.status).toBe(402);
    expect(r1.r.body.error.code).toBe("highCostConfirmationRequired");
    expect(r1.r.body.error.details.confirmField).toBe("confirmHighCost");
    expect(r1.r.body.error.details.estimate).toMatchObject({ costCategory: "expensive", generations: 6, thresholdGenerations: 2 });
    expect(r1.r.body.error.details.estimate.estimatedUsd).toBeGreaterThan(1);
    // Nothing was created.
    expect((await as(q.baseUrl, w.owner).get(`/api/worlds/${w.worldId}/jobs/${r1.jobId}`)).status).toBe(404);
    const r2 = await as(q.baseUrl, w.owner).post(`/api/worlds/${w.worldId}/jobs`, { jobId: r1.jobId, worldId: w.worldId, branchId: "main", baseRevision: 1, prompt: "generate 6 dragon statues around the lake", selection: sel, confirmHighCost: true });
    expect(r2.status).toBe(202);
    // A single generation is not gated.
    const one = await submit(q.baseUrl, w.builder, w.worldId, { prompt: "generate a 3d model of a stone fox statue", selection: sel });
    expect(one.r.status).toBe(202);
  });

  it("submits are refused with 503 agentUnavailable while the provider keeps failing, and accepted again after a success", async () => {
    const w = await worldWithRoles(q.baseUrl);
    const failed = { code: "agentUnavailable", message: "The AI provider is unavailable right now (overloaded).", retryable: true };
    for (let i = 0; i < 3; i++) {
      const id = createId("job");
      await q.db.query(
        `INSERT INTO jobs (job_id, creator_id, world_id, branch_id, idempotency_key, base_revision, status, cost_category, record, updated_at)
         VALUES ($1, $2, $3, 'main', $1, 1, 'failed', 'cheap', $4::jsonb, now())`,
        [id, w.stranger.userId, w.worldId, JSON.stringify({ error: failed })],
      );
    }
    const r = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "plant a forest", selection: sel });
    expect(r.r.status).toBe(503);
    expect(r.r.body.error.code).toBe("agentUnavailable");
    expect(r.r.body.error.details.reason).toBe("providerFailing");
    expect(r.r.headers.get("retry-after")).toBe("30");
    // One job that got past planning closes the breaker.
    const okId = createId("job");
    await q.db.query(
      `INSERT INTO jobs (job_id, creator_id, world_id, branch_id, idempotency_key, base_revision, status, cost_category, record, updated_at)
       VALUES ($1, $2, $3, 'main', $1, 1, 'applied', 'cheap', '{}'::jsonb, now() + interval '1 second')`,
      [okId, w.stranger.userId, w.worldId],
    );
    expect((await submit(q.baseUrl, w.owner, w.worldId, { prompt: "plant a forest", selection: sel })).r.status).toBe(202);
  });
});

describe("deadlines", () => {
  let q: AgentServer;
  beforeAll(async () => {
    q = await startAgentServer({ env: { JOB_DEADLINE_SEC: "2" } });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
  }, 120_000);

  it("a job past JOB_DEADLINE_SEC fails with deadlineExceeded", async () => {
    const owner = await newGuest(q.baseUrl, "Late");
    const w = await as(q.baseUrl, owner).post("/api/worlds", { title: "Deadline", startEmpty: true });
    const lm = await landmarks(q, w.body.worldId);
    // Waits for a castle nobody is building: the 2 s deadline fires before the 5 s orphan check.
    const t0 = Date.now();
    const j = await submit(q.baseUrl, owner, w.body.worldId, { prompt: "plant a forest around the castle", selection: selection({ revision: w.body.revision, hit: lm.spawn as [number, number, number] }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const job = await waitJob(q.baseUrl, owner, w.body.worldId, j.jobId, ["failed"], 60_000);
    expect(job.error.code).toBe("deadlineExceeded");
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(job.operationIds).toEqual([]);
  }, 120_000);
});

describe("cost gates while a job runs", () => {
  let q: AgentServer;
  beforeAll(async () => {
    // Any expensive generation needs confirmation; one generation costs more than the per-user daily cap.
    q = await startAgentServer({ env: { HIGH_COST_CONFIRM_GENERATIONS: "0", HIGH_COST_CONFIRM_USD: "100", ASSET_GENERATION_COST_USD: "3", DAILY_SPEND_CAP_PER_USER_USD: "2" } });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
  }, 120_000);

  const newWorld = async (name: string) => {
    const owner = await newGuest(q.baseUrl, name);
    const w = await as(q.baseUrl, owner).post("/api/worlds", { title: name });
    return { owner, worldId: w.body.worldId as string, sel: selection({ revision: w.body.revision, hit: [0, 0, 0] }), rev: w.body.revision as number };
  };

  it("a plan with more generations than the submit estimate stops with highCostConfirmationRequired; retry with confirmHighCost goes past the gate", async () => {
    const { owner, worldId, sel: s, rev } = await newWorld("PlanGate");
    // costHint "cheap" passes the submit-time gate; the plan (one generateModel) is what is gated.
    const j = await submit(q.baseUrl, owner, worldId, { prompt: "generate a dragon statue", selection: s, baseRevision: rev, costHint: "cheap" });
    expect(j.r.status).toBe(202);
    const job = await waitJob(q.baseUrl, owner, worldId, j.jobId, ["failed"], 60_000);
    expect(job.error.code).toBe("highCostConfirmationRequired");
    expect(job.error.retryable).toBe(true);
    expect(job.operationIds).toEqual([]);
    const ev = await q.db.query<{ payload: any }>(`SELECT payload FROM agent_job_progress WHERE job_id = $1 AND kind = 'highCost'`, [j.jobId]);
    expect(ev.rows[0]?.payload?.estimate).toMatchObject({ generations: 1, thresholdGenerations: 0 });

    const r = await as(q.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${j.jobId}/retry`, { confirmHighCost: true });
    expect(r.status).toBe(200);
    // Past the gate, the costly step hits the daily spend cap instead (one generation = $3 > $2 cap).
    const after = await waitJob(q.baseUrl, owner, worldId, j.jobId, ["failed", "applied", "preview"], 60_000);
    expect(after.error?.code).not.toBe("highCostConfirmationRequired");
    expect(after.error?.code).toBe("dailySpendUser");
  }, 120_000);

  it("a costly step that would cross the daily spend cap stops the running job with the typed quota error and commits nothing", async () => {
    const { owner, worldId, sel: s, rev } = await newWorld("SpendGate");
    const j = await submit(q.baseUrl, owner, worldId, { prompt: "generate a dragon statue", selection: s, baseRevision: rev, costHint: "cheap" });
    expect(j.r.status).toBe(202);
    await waitJob(q.baseUrl, owner, worldId, j.jobId, ["failed"], 60_000);
    expect((await as(q.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${j.jobId}/retry`, { confirmHighCost: true })).status).toBe(200);
    const job = await waitJob(q.baseUrl, owner, worldId, j.jobId, ["failed", "applied", "preview"], 60_000);
    expect(job.status).toBe("failed");
    expect(job.error.code).toBe("dailySpendUser");
    expect(job.error.retryable).toBe(false);
    expect(job.operationIds).toEqual([]);
    const w = await as(q.baseUrl, owner).get(`/api/worlds/${worldId}`);
    expect(w.body.revision ?? rev).toBe(rev);
  }, 120_000);
});

/** Minimal fake Anthropic Messages API: scripted HTTP status / stop reasons (no network, no key). */
class FakeMessages {
  server!: http.Server;
  base = "";
  bodies: any[] = [];
  mode: "overloaded" | "maxTokens" = "overloaded";
  async start() {
    this.server = http.createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      if (!req.url!.startsWith("/v1/messages")) return void res.writeHead(404).end();
      const body = JSON.parse(raw);
      this.bodies.push(body);
      if (this.mode === "overloaded") {
        res.writeHead(529, { "content-type": "application/json", "retry-after-ms": "1", "request-id": "req_fixture_overloaded" });
        res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded (fixture)" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_fixture_trunc" });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", { type: "message_start", message: { id: "msg_fx", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"reply": "trunc' } });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: body.max_tokens } });
      send("message_stop", { type: "message_stop" });
      res.end();
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

describe("provider failures and output budgets (fake Messages API)", () => {
  const fake = new FakeMessages();
  let q: AgentServer;
  beforeAll(async () => {
    await fake.start();
    q = await startAgentServer({ env: { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-fixture-not-a-real-key" }, agents: { aiBaseURL: fake.base } });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
    await fake.stop();
  }, 120_000);

  it("an overloaded provider fails the job with agentUnavailable (retryable)", async () => {
    fake.mode = "overloaded";
    const owner = await newGuest(q.baseUrl, "Down");
    const w = await as(q.baseUrl, owner).post("/api/worlds", { title: "Down" });
    const j = await submit(q.baseUrl, owner, w.body.worldId, { prompt: "make the whole place feel spooky somehow", selection: selection({ revision: w.body.revision, hit: [0, 0, 0] }), baseRevision: w.body.revision });
    expect(j.r.status).toBe(202);
    const job = await waitJob(q.baseUrl, owner, w.body.worldId, j.jobId, ["failed"], 90_000);
    expect(job.error.code).toBe("agentUnavailable");
    expect(job.error.retryable).toBe(true);
  }, 120_000);

  it("every model call carries a bounded max_tokens; hitting it is a typed failure, never a partial apply", async () => {
    fake.mode = "maxTokens";
    fake.bodies = [];
    const owner = await newGuest(q.baseUrl, "Long");
    const w = await as(q.baseUrl, owner).post("/api/worlds", { title: "Long" });
    const j = await submit(q.baseUrl, owner, w.body.worldId, { prompt: "make the whole place feel cosy somehow", selection: selection({ revision: w.body.revision, hit: [0, 0, 0] }), baseRevision: w.body.revision });
    const job = await waitJob(q.baseUrl, owner, w.body.worldId, j.jobId, ["failed"], 90_000);
    expect(job.error.code).toBe("ai_output_truncated");
    expect(job.operationIds).toEqual([]);
    expect(fake.bodies.length).toBeGreaterThan(0);
    for (const b of fake.bodies) {
      expect(b.max_tokens).toBeGreaterThan(0);
      expect(b.max_tokens).toBeLessThanOrEqual(16_000);
    }
  }, 120_000);
});
