/**
 * Server follow-ups to the design review (fixture provider, real PostgreSQL, real worker bundle):
 * avatars left inside a committed build are reported with a safe position (and a hook), an
 * alternatives job is `awaitingChoice` until a variant is chosen or the set discarded, a post-plan
 * high-cost stop carries the estimate in `error.details`, and agent transcript lines say what was
 * built without ids or coordinates.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DisplacedAvatar } from "@buildparty/protocol";
import { thumbnailRegion } from "../src/alternatives/service.js";
import { doneLine, pastTense, previewLine, uniqueLines } from "../src/orchestrator/failure-copy.js";
import type { LiveAvatar } from "../src/orchestrator/orchestrator.js";
import { getAgentState } from "../src/orchestrator/store.js";
import { as, newGuest } from "./helpers.js";
import { events, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

const LEAK = /\d+\.\d+|\(\s*-?\d+\s*,|[a-z]+[-_][0-9a-f]{6,}/i;

describe("agent copy (unit)", () => {
  it("says what was built, once, without ids", () => {
    expect(pastTense("Placing a dragon")).toBe("placed a dragon");
    expect(pastTense("Building a castle")).toBe("built a castle");
    expect(pastTense("Planting 48 pine trees")).toBe("planted 48 pine trees");
    expect(doneLine(["Building a castle", "Planting 48 pine trees"], ["Along the way I moved it a little to find a clear spot.", "Along the way I moved it a little to find a clear spot."])).toBe(
      "Done: built a castle and planted 48 pine trees. Along the way I moved it a little to find a clear spot.",
    );
    expect(doneLine([])).toBe("Done.");
    expect(previewLine(["Placing 2 treasure chests"])).toBe("Here's a preview: placing 2 treasure chests. Apply, adjust or cancel?");
    expect(uniqueLines(["It overlapped Castle (castle-43138f8ff9) at (36.0, 609.1)."])).toEqual(["It overlapped Castle at."]);
  });

  it("frames alternative thumbnails at 1.6x the variant's radius", () => {
    expect(thumbnailRegion({ min: [0, 0, 0], max: [6, 4, 8] })).toEqual({ centre: [3, 4], radius: 8 });
    expect(thumbnailRegion({ min: [10, 0, 10], max: [11, 1, 11] }).radius).toBe(6);
  });
});

let s: AgentServer;
let live: LiveAvatar[] = [];
const displacedCalls: Array<{ jobId: string; displaced: DisplacedAvatar[] }> = [];
/** Job whose avatar should walk into the build right before it commits. */
let walkInJob: string | null = null;

beforeAll(async () => {
  s = await startAgentServer({
    env: { HIGH_COST_CONFIRM_GENERATIONS: "0" },
    agents: {
      avatarPositions: () => live,
      onAvatarsDisplaced: (_w, _b, displaced, jobId) => displacedCalls.push({ jobId, displaced }),
      hooks: {
        beforeCommit: async (jobId) => {
          if (jobId !== walkInJob) return;
          // A friend walks into the middle of the finished (not yet committed) house.
          const st = await getAgentState(s.db, jobId);
          const out = Object.values(st?.checkpoint.steps ?? {})[0]?.output;
          const b = out?.frame ?? out?.anchor?.bounds;
          if (b) live = [{ userId: "usr_friend", position: [(b.min[0] + b.max[0]) / 2, b.min[1] + 0.1, (b.min[2] + b.max[2]) / 2] }];
        },
      },
    },
  });
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

async function newWorld(title: string) {
  const owner = await newGuest(s.baseUrl, "Owner");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title });
  expect(w.status).toBe(201);
  return { owner, worldId: w.body.worldId as string, revision: w.body.revision as number };
}

describe("avatars inside a committed build", () => {
  it("are listed in the result with a safe position, and the hook is called", async () => {
    const { owner, worldId, revision } = await newWorld("Walk in");
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 12, lm.spawn[1], lm.spawn[2] + 12];
    live = [];
    const { jobId } = await submit(s.baseUrl, owner, worldId, { prompt: "build a house here", selection: selection({ revision, hit }), baseRevision: revision });
    walkInJob = jobId;
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"]);
    walkInJob = null;
    const displaced = job.result.displaced as DisplacedAvatar[];
    expect(displaced.map((d) => d.userId)).toEqual(["usr_friend"]);
    // The safe spot is outside every solid part of the house.
    const { state } = await stateOf(s, worldId);
    const p = displaced[0]!.position;
    for (const e of Object.values(state.entities)) {
      if (e.collision.mode !== "solid" || e.collision.shape.kind === "none") continue;
      const { worldBounds } = await import("@buildparty/protocol");
      const b = worldBounds(state, e.id);
      const inside = p[0] > b.min[0] && p[0] < b.max[0] && p[2] > b.min[2] && p[2] < b.max[2] && p[1] > b.min[1] - 1.8 && p[1] < b.max[1];
      expect(inside).toBe(false);
    }
    expect(displacedCalls.find((c) => c.jobId === jobId)?.displaced).toEqual(displaced);
    const ev = await events(s.baseUrl, owner, worldId, jobId);
    expect(ev.events.find((e) => e.kind === "done")?.payload.displaced).toEqual(displaced);
    live = [];

    // Transcript: says what was built; no ids or coordinates anywhere.
    const thread = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`);
    const agent = (thread.body.messages as Array<{ author: string; body: string }>).filter((m) => m.author === "agent");
    expect(agent.at(-1)?.body).toMatch(/^Done: built a house\./);
    for (const m of agent) expect(m.body).not.toMatch(LEAK);
  }, 240_000);
});

describe("post-plan high-cost stop", () => {
  it("carries the estimate in error.details, with a human message", async () => {
    const { owner, worldId, revision } = await newWorld("Cost");
    const j = await submit(s.baseUrl, owner, worldId, { prompt: "generate a dragon statue", selection: selection({ revision, hit: [0, 0, 0] }), baseRevision: revision, costHint: "cheap" });
    expect(j.r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, worldId, j.jobId, ["failed"], 60_000);
    expect(job.error.code).toBe("highCostConfirmationRequired");
    expect(job.error.category).toBe("needsConfirmation");
    expect(job.error.details.estimate).toMatchObject({ costCategory: expect.any(String), generations: 1, estimatedUsd: expect.any(Number), thresholdGenerations: 0, thresholdUsd: expect.any(Number) });
    expect(job.error.message).toMatch(/^This needs a costly generation/);
    expect(job.error.message).not.toMatch(/[a-z]+[-_][0-9a-f]{6,}|\(\s*-?\d+\s*,/i);
  }, 120_000);
});

describe("alternatives job awaiting a choice", () => {
  it("is applied with awaitingChoice: true until the set is discarded", async () => {
    const { owner, worldId, revision } = await newWorld("Choice");
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 10, lm.spawn[1], lm.spawn[2] + 10];
    const jobId = `job_ch${Date.now().toString(36)}`;
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs`, { jobId, worldId, branchId: "main", baseRevision: revision, prompt: "build a house here and show me 3 alternatives", selection: selection({ revision, hit }), confirmHighCost: true });
    expect(r.status).toBe(202);
    const pre = await waitJob(s.baseUrl, owner, worldId, jobId, ["preview", "applied"], 300_000);
    if (pre.status === "preview") {
      const ev0 = await events(s.baseUrl, owner, worldId, jobId);
      expect(ev0.events.some((e) => e.kind === "preview")).toBe(true);
      expect((await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${jobId}/decision`, { decision: "apply" })).status).toBeLessThan(300);
    }
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"], 300_000);
    expect(job.awaitingChoice).toBe(true);
    expect(job.alternatives).toMatchObject({ setId: expect.stringMatching(/^alt-/) });
    const setId = job.alternatives.setId as string;
    const ev = await events(s.baseUrl, owner, worldId, jobId);
    expect(ev.events.find((e) => e.kind === "done")?.payload.awaitingChoice).toBe(true);
    const thread = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`);
    const agent = (thread.body.messages as Array<{ author: string; body: string }>).filter((m) => m.author === "agent");
    expect(agent.at(-1)?.body).toMatch(/3 options to compare: pick one, or discard them all\./);
    if (pre.status === "preview") expect(agent.some((m) => /^Here's a preview: building a house\. Apply, adjust or cancel\?$/.test(m.body))).toBe(true);
    for (const m of agent) expect(m.body).not.toMatch(LEAK);
    // The list view agrees.
    const list = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs?mine=1`);
    expect(list.body.jobs.find((x: { jobId: string }) => x.jobId === jobId)?.awaitingChoice).toBe(true);

    await s.world.branching.alternatives.settle(setId);
    expect((await as(s.baseUrl, owner).post(`/api/alternatives/${setId}/discard`, {})).status).toBeLessThan(300);
    const after = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${jobId}`)).body.job;
    expect(after.status).toBe("applied");
    expect(after.awaitingChoice).toBe(false);
    expect(after.alternatives).toEqual({ setId, status: "discarded" });
  }, 400_000);
});
