/**
 * The agent `requestAlternatives` tool end to end (fixture planner, local worker runners):
 * the job's high-cost confirmation is persisted in its options and is what lets the tool start
 * the held-aside alternatives set; without it the submit is refused with a typed 402.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, type Guest, newGuest } from "./helpers.js";
import { type AgentServer, landmarks, selection, startAgentServer, submit, waitJob } from "./agents-helpers.js";

describe("agent requestAlternatives (fixture planner, local runners)", () => {
  let s: AgentServer;
  let owner: Guest;
  let worldId: string;
  let revision: number;
  let hit: [number, number, number];
  beforeAll(async () => {
    s = await startAgentServer();
    owner = await newGuest(s.baseUrl, "Alt");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Alternatives" });
    expect(w.status).toBe(201);
    worldId = w.body.worldId;
    revision = w.body.revision;
    const lm = await landmarks(s, worldId);
    hit = [lm.spawn[0] + 10, lm.spawn[1], lm.spawn[2] + 10];
  });
  afterAll(async () => {
    await s?.stop();
  });

  const prompt = "build a house here and show me 3 alternatives";

  it("refuses the fan-out without the explicit confirmation (typed 402 with the estimate)", async () => {
    const j = await submit(s.baseUrl, owner, worldId, { prompt, selection: selection({ revision, hit }), baseRevision: revision });
    expect(j.r.status).toBe(402);
    const err = j.r.body.error ?? j.r.body;
    expect(err.code).toBe("highCostConfirmationRequired");
    expect(err.details?.estimate?.generations).toBeGreaterThanOrEqual(3);
    expect(err.details?.estimate?.alternatives).toBe(3);
  });

  it("with confirmHighCost the confirmation is persisted and the tool starts a held-aside set", async () => {
    const jobId = `job_alt${Date.now().toString(36)}`;
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs`, { jobId, worldId, branchId: "main", baseRevision: revision, prompt, selection: selection({ revision, hit }), confirmHighCost: true });
    expect(r.status).toBe(202);
    const persisted = await s.db.query<{ c: boolean | null }>(`SELECT (options->>'highCostConfirmed')::boolean AS c FROM agent_job_state WHERE job_id = $1`, [jobId]);
    expect(persisted.rows[0]?.c).toBe(true);
    // The fan-out is flagged expensive, so the job stops at preview for the creator's decision.
    const pre = await waitJob(s.baseUrl, owner, worldId, jobId, ["preview", "applied"], 300_000);
    if (pre.status === "preview") expect((await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${jobId}/decision`, { decision: "apply" })).status).toBeLessThan(300);
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"], 300_000);
    expect(job.steps.map((x: { key: string; status: string }) => `${x.key}:${x.status}`)).toContain("alternatives:done");
    const sets = await s.db.query<{ id: string }>(`SELECT id FROM alternative_sets WHERE world_id = $1 AND created_by = $2`, [worldId, owner.userId]);
    expect(sets.rows.length).toBe(1);
    const setId = sets.rows[0]!.id;
    await s.world.branching.alternatives.settle(setId);
    const got = await as(s.baseUrl, owner).get(`/api/alternatives/${setId}`);
    expect(got.status).toBe(200);
    expect(got.body.set.variants).toHaveLength(3);
  }, 400_000);
});
