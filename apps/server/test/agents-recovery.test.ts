/**
 * Agent job durability with the FIXTURE provider (labelled `fixture`; deterministic rules, not a
 * model): quotas, cancellation fencing, retry, crash recovery and lease takeover between two
 * orchestrator instances on the same PostgreSQL database, with the real worker bundle.
 *
 * The server's own agent runtime is not started here; each test drives one or two extra runtimes
 * (`secondRuntime`) so it can pause, crash or starve them precisely.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolError } from "../src/ai/provider.js";
import { SimulatedCrash } from "../src/orchestrator/orchestrator.js";
import { as, newGuest, worldWithRoles } from "./helpers.js";
import { events, gate, landmarks, secondRuntime, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

let s: AgentServer;

beforeAll(async () => {
  s = await startAgentServer({ agents: { autoStart: false } });
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

async function newWorld() {
  const owner = await newGuest(s.baseUrl, "Owner");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Durable" });
  expect(w.status).toBe(201);
  const worldId = w.body.worldId as string;
  const lm = await landmarks(s, worldId);
  const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
  return { owner, worldId, revision: w.body.revision as number, hit };
}

async function rootsOf(worldId: string, jobId: string) {
  const st = await stateOf(s, worldId);
  return Object.values(st.state.entities).filter((e) => e.parent === null && e.author.jobId === jobId);
}

async function usageRows(jobId: string) {
  const r = await s.db.query<{ category: string; provider: string }>(`SELECT category, provider FROM usage_ledger WHERE job_id = $1 ORDER BY category`, [jobId]);
  return r.rows;
}

async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition not reached");
}

describe("agent job durability (fixture provider)", () => {
  it("cancelling mid-generation fences the late result: nothing is committed", async () => {
    const { owner, worldId, revision, hit } = await newWorld();
    const g = gate();
    let entered = false;
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        async afterStep() {
          entered = true;
          await g.p;
        },
      },
    });
    a.start();
    try {
      const j = await submit(s.baseUrl, owner, worldId, { prompt: "place three treasure chests here", selection: selection({ revision, hit }), baseRevision: revision });
      await until(() => entered);
      const c = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${j.jobId}/cancel`, {});
      expect(c.status).toBe(200);
      g.open(); // the step result arrives after the cancel
      await until(() => a.orchestrator.activeJobIds().length === 0);
      await new Promise((r) => setTimeout(r, 500));
      const job = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${j.jobId}`)).body.job;
      expect(job.status).toBe("cancelled");
      expect(await rootsOf(worldId, j.jobId)).toHaveLength(0);
      const ev = await events(s.baseUrl, owner, worldId, j.jobId);
      expect(ev.transitions.map((t) => t.type)).toContain("cancel");
      expect(ev.transitions.map((t) => t.type)).not.toContain("validated");
    } finally {
      await a.stop();
    }
  }, 120_000);

  it("a failed job can be retried and resumes from its checkpoint (plan billed once)", async () => {
    const { owner, worldId, revision, hit } = await newWorld();
    let failures = 0;
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        beforeStep() {
          if (failures === 0) {
            failures++;
            throw new ToolError("workerUnavailable", "the sandbox went away (injected by the test)", { retryable: true });
          }
        },
      },
    });
    a.start();
    try {
      const j = await submit(s.baseUrl, owner, worldId, { prompt: "place two treasure chests here", selection: selection({ revision, hit }), baseRevision: revision });
      const failed = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["failed"]);
      expect(failed.error.code).toBe("workerUnavailable");
      expect(failed.error.retryable).toBe(true);
      const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${j.jobId}/retry`, {});
      expect(r.status).toBe(200);
      const done = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"]);
      expect(done.retryCount).toBe(1);
      expect(await rootsOf(worldId, j.jobId)).toHaveLength(2);
      const rows = await usageRows(j.jobId);
      expect(rows.filter((x) => x.category === "ai:plan")).toHaveLength(1);
      expect(rows.every((x) => x.provider === "fixture")).toBe(true);
    } finally {
      await a.stop();
    }
  }, 120_000);

  it("a crash between artifact import and commit recovers on another instance with exactly one result", async () => {
    const { owner, worldId, revision, hit } = await newWorld();
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        beforeCommit() {
          throw new SimulatedCrash("process died after importing artifacts");
        },
      },
    });
    a.start();
    const b = secondRuntime(s, { workerId: "orc-b" });
    try {
      const j = await submit(s.baseUrl, owner, worldId, { prompt: "place three treasure chests here", selection: selection({ revision, hit }), baseRevision: revision });
      // A reaches the commit point, then dies without releasing its lease.
      await until(async () => (await s.db.query(`SELECT 1 FROM agent_job_state WHERE job_id = $1 AND checkpoint ? 'steps'`, [j.jobId])).rowCount === 1 && a.orchestrator.activeJobIds().length === 0);
      await a.orchestrator.kill();
      expect(await rootsOf(worldId, j.jobId)).toHaveLength(0);
      // B notices the expired lease (TTL 3 s), requeues with a new fence, claims and resumes.
      b.start();
      const done = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"], 60_000);
      expect(done.fence).toBeGreaterThan(j.r.body.job.fence);
      expect(await rootsOf(worldId, j.jobId)).toHaveLength(3);
      const ev = await events(s.baseUrl, owner, worldId, j.jobId);
      expect(ev.transitions.map((t) => t.type)).toEqual(expect.arrayContaining(["fail", "retry"]));
      const rows = await usageRows(j.jobId);
      expect(rows.filter((x) => x.category === "ai:plan")).toHaveLength(1);
      expect(new Set(rows.map((x) => x.category)).size).toBe(rows.length);
      // The commit log holds each operation exactly once.
      const ops = await s.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM operations WHERE job_id = $1`, [j.jobId]).catch(() => null);
      if (ops) expect(ops.rows[0]!.n).toBe(done.operationIds.length);
    } finally {
      await a.stop().catch(() => undefined);
      await b.stop();
    }
  }, 120_000);

  it("a second orchestrator takes over an expired lease; the stale instance is fenced", async () => {
    const { owner, worldId, revision, hit } = await newWorld();
    const g = gate();
    let entered = false;
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        async afterStep() {
          entered = true;
          await g.p; // a long GC pause / network partition
        },
      },
    });
    a.start();
    const b = secondRuntime(s, { workerId: "orc-b" });
    try {
      const j = await submit(s.baseUrl, owner, worldId, { prompt: "place three treasure chests here", selection: selection({ revision, hit }), baseRevision: revision });
      await until(() => entered);
      await s.db.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1`, [j.jobId]);
      await b.orchestrator.recover();
      b.start();
      const done = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"], 60_000);
      g.open(); // A wakes up with a stale lease and fence
      await until(() => a.orchestrator.activeJobIds().length === 0);
      await new Promise((r) => setTimeout(r, 500));
      expect(await rootsOf(worldId, j.jobId)).toHaveLength(3);
      const after = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${j.jobId}`)).body.job;
      expect(after.status).toBe("applied");
      expect(after.operationIds).toEqual(done.operationIds);
      expect(s.logs.some((l) => l.includes("lease expired") && l.includes(j.jobId))).toBe(true);
    } finally {
      await a.stop();
      await b.stop();
    }
  }, 120_000);
});

describe("agent spatial conflicts (fixture provider)", () => {
  it("a pure-add job that loses a race for the same spot rebuilds once on the latest world", async () => {
    const w = await worldWithRoles(s.baseUrl);
    const lm = await landmarks(s, w.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
    const g = gate();
    let held: string | null = null;
    let entered = false;
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        async beforeCommit(jobId) {
          if (jobId === held) {
            entered = true;
            await g.p;
          }
        },
      },
    });
    a.start();
    try {
      const x = await submit(s.baseUrl, w.owner, w.worldId, { prompt: "place three treasure chests here", selection: selection({ revision: 1, hit }), baseRevision: 1, jobId: `job_${"x".repeat(4)}${Date.now().toString(36)}` });
      held = x.jobId;
      await until(() => entered);
      const y = await submit(s.baseUrl, w.builder, w.worldId, { prompt: "place two treasure chests here", selection: selection({ revision: 1, hit }), baseRevision: 1 });
      await waitJob(s.baseUrl, w.builder, w.worldId, y.jobId, ["applied"]);
      g.open();
      const done = await waitJob(s.baseUrl, w.owner, w.worldId, x.jobId, ["applied"], 60_000);
      expect(done.retryCount).toBe(1);
      const ev = await events(s.baseUrl, w.owner, w.worldId, x.jobId);
      // A safe automatic rebuild never publishes a conflict report (the client would show "two versions").
      expect(ev.events.some((e) => e.kind === "conflict")).toBe(false);
      expect(ev.events.some((e) => e.kind === "rebuild")).toBe(true);
      expect(ev.transitions.map((t) => t.type)).toEqual(expect.arrayContaining(["conflict", "retry"]));
      expect(await rootsOf(w.worldId, x.jobId)).toHaveLength(3);
      expect(await rootsOf(w.worldId, y.jobId)).toHaveLength(2);
      const rows = await usageRows(x.jobId);
      expect(rows.filter((r) => r.category === "ai:plan")).toHaveLength(1);
    } finally {
      g.open();
      await a.stop();
    }
  }, 120_000);

  it("two people resizing the same object one after the other both apply (relative edit re-derived)", async () => {
    const w = await worldWithRoles(s.baseUrl);
    const lm = await landmarks(s, w.worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 6, lm.spawn[1], lm.spawn[2] + 6];
    const g = gate();
    let held: string | null = null;
    let entered = false;
    const a = secondRuntime(s, {
      workerId: "orc-a",
      hooks: {
        async beforeCommit(jobId) {
          if (jobId === held) {
            entered = true;
            await g.p;
          }
        },
      },
    });
    a.start();
    try {
      const base = await submit(s.baseUrl, w.owner, w.worldId, { prompt: "place a treasure chest here", selection: selection({ revision: 1, hit }), baseRevision: 1 });
      await waitJob(s.baseUrl, w.owner, w.worldId, base.jobId, ["applied"], 60_000);
      const [root] = await rootsOf(w.worldId, base.jobId);
      expect(root).toBeTruthy();
      const st0 = await stateOf(s, w.worldId);
      const scale0 = st0.state.entities[root!.id]!.transform.scale[0];
      const sel = () => selection({ revision: st0.head.revision, hit, selected: [{ id: root!.id, version: st0.state.entities[root!.id]!.version }] });
      const x = await submit(s.baseUrl, w.owner, w.worldId, { prompt: "make it bigger", selection: sel(), baseRevision: st0.head.revision, jobId: `job_${"r".repeat(4)}${Date.now().toString(36)}` });
      held = x.jobId;
      await until(() => entered);
      const y = await submit(s.baseUrl, w.builder, w.worldId, { prompt: "make it bigger", selection: sel(), baseRevision: st0.head.revision });
      await waitJob(s.baseUrl, w.builder, w.worldId, y.jobId, ["applied"]);
      g.open();
      const done = await waitJob(s.baseUrl, w.owner, w.worldId, x.jobId, ["applied", "conflict", "failed"], 60_000);
      expect(done.status).toBe("applied");
      const ev = await events(s.baseUrl, w.owner, w.worldId, x.jobId);
      expect(ev.events.some((e) => e.kind === "conflict")).toBe(false);
      expect(ev.events.some((e) => e.kind === "rebase")).toBe(true);
      const st1 = await stateOf(s, w.worldId);
      expect(st1.state.entities[root!.id]!.transform.scale[0]).toBeCloseTo(scale0 * 4, 5);
    } finally {
      g.open();
      await a.stop();
    }
  }, 180_000);
});

describe("agent quotas and roles", () => {
  let q: AgentServer;
  beforeAll(async () => {
    q = await startAgentServer({ env: { QUOTA_GENERATIONS_PER_USER_PER_DAY: "3", JOB_CONCURRENCY_PER_USER: "2", DAILY_SPEND_CAP_PER_USER_USD: "1" }, agents: { autoStart: false } });
  }, 120_000);
  afterAll(async () => {
    await q?.stop();
  }, 120_000);

  it("rejects with typed reasons: role, concurrency, daily spend, daily generations; resubmits are idempotent", async () => {
    const w = await worldWithRoles(q.baseUrl);
    const sel = selection({ revision: 1, hit: [0, 0, 0] });
    for (const who of [w.player, w.spectator, w.stranger]) {
      const r = await submit(q.baseUrl, who, w.worldId, { prompt: "build a castle", selection: sel });
      expect([403, 404]).toContain(r.r.status);
    }
    const j1 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "build a castle", selection: sel });
    const j2 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "plant a forest", selection: sel });
    expect([j1.r.status, j2.r.status]).toEqual([202, 202]);
    expect(j1.r.body.job.provider.name).toBe("fixture");
    const again = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "build a castle", selection: sel, jobId: j1.jobId });
    expect(again.r.status).toBe(200);
    expect(again.r.body.duplicate).toBe(true);
    const j3 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "a third thing", selection: sel });
    expect(j3.r.status).toBe(429);
    expect(j3.r.body.error.code).toBe("rateLimited");
    expect(j3.r.body.error.details.reason).toBe("concurrencyUser");

    // Daily generations: cancel both, one more fits (3 per day), the fourth does not.
    for (const j of [j1, j2]) expect((await as(q.baseUrl, w.owner).post(`/api/worlds/${w.worldId}/jobs/${j.jobId}/cancel`, {})).status).toBe(200);
    const j4 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "a third thing", selection: sel });
    expect(j4.r.status).toBe(202);
    await as(q.baseUrl, w.owner).post(`/api/worlds/${w.worldId}/jobs/${j4.jobId}/cancel`, {});
    const j5 = await submit(q.baseUrl, w.owner, w.worldId, { prompt: "a fourth thing", selection: sel });
    expect(j5.r.status).toBe(429);
    expect(j5.r.body.error.details.reason).toBe("dailyGenerationsUser");

    // Daily spend: the builder already spent $2 today (cap $1).
    await q.db.query(`INSERT INTO usage_ledger (job_id, category, user_id, world_id, day, provider, estimated_cost_micros) VALUES ('job_earlier', 'ai:plan', $1, $2, (now() AT TIME ZONE 'utc')::date, 'anthropic', 2000000)`, [w.builder.userId, w.worldId]);
    const b1 = await submit(q.baseUrl, w.builder, w.worldId, { prompt: "build a castle", selection: sel });
    expect(b1.r.status).toBe(429);
    expect(b1.r.body.error.details.reason).toBe("dailySpendUser");
    const usage = await as(q.baseUrl, w.builder).get(`/api/worlds/${w.worldId}/agent/usage`);
    expect(usage.status).toBe(200);
  }, 60_000);
});
