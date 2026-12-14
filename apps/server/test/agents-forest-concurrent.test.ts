/**
 * Four builders prompt at once in a world that already has a castle (fixture planner, real worker,
 * real checks and commits): "Plant a forest around the castle" runs its entranceUsable check while
 * another builder's treasure chests (placed in front of Dev, who stands on the castle approach) are
 * committed into the approach corridor.
 *
 * Root cause of the old behaviour: the forest's check tests the WHOLE world, so the chests made it
 * fail; the repair could only widen the forest's own corridor (which never helped), and after the
 * repairs the step ended `skipped` with "I couldn't confirm this check" plus a misleading "cleared a
 * wider path". Now the check asks whether the entrance is STILL clear after this job: no blocker is
 * the forest's and the same check without the forest fails too (baseline run), so the step is `done`
 * with a pass for this job's changes, marked `unchangedByThisJob`, and an honest note naming the
 * real blockers. The check-entrance step is gated (orchestrator beforeStep hook) until the chests
 * job has committed, so the interleaving is deterministic.
 */
import { createId, resolveAnchor } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest, type Guest } from "./helpers.js";
import { events, gate, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

let s: AgentServer;
let forestJobId = "";
const hold = gate();

beforeAll(async () => {
  s = await startAgentServer({
    agents: {
      hooks: {
        async beforeStep(jobId, stepId) {
          if (jobId === forestJobId && stepId === "check-entrance") await hold.p;
        },
      },
    },
  });
}, 120_000);

afterAll(async () => {
  hold.open();
  await s?.stop();
}, 120_000);

describe("forest around an existing castle while four builders run jobs at once", () => {
  it("another builder's chests on the approach: the forest's entrance check is done (unchanged by this job), not skipped", async () => {
    const owner = await newGuest(s.baseUrl, "Ana");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Busy Castle", terrain: { kind: "island", seed: 7 } });
    expect(w.status).toBe(201);
    const worldId = w.body.worldId as string;
    const lm = await landmarks(s, worldId);
    const village = (lm.villageSite ?? lm.spawn)!;
    // The castle "here", 45 m from the village toward the hill, facing the owner (as in the web test).
    const hx = lm.hilltop![0] - village[0], hz = lm.hilltop![2] - village[2], hl = Math.hypot(hx, hz);
    const here: [number, number, number] = [village[0] + (hx / hl) * 45, lm.hilltop![1], village[2] + (hz / hl) * 45];
    const facingCastle = (Math.atan2(hx, hz) * 180) / Math.PI;
    const castle = await submit(s.baseUrl, owner, worldId, { prompt: "Build a castle here", selection: selection({ revision: w.body.revision, hit: here, player: { position: [village[0], village[1], village[2]], facingYawDeg: facingCastle } }), baseRevision: w.body.revision });
    const cj = await waitJob(s.baseUrl, owner, worldId, castle.jobId, ["applied", "preview"], 240_000);
    if (cj.status === "preview") expect((await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${castle.jobId}/decision`, { decision: "apply" })).status).toBe(200);
    await waitJob(s.baseUrl, owner, worldId, castle.jobId, ["applied"], 240_000);

    const inv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 3 });
    const builders: Guest[] = [owner];
    for (const n of ["Ben", "Caro", "Dev"]) {
      const g = await newGuest(s.baseUrl, n);
      expect((await as(s.baseUrl, g).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
      builders.push(g);
    }

    // Dev stands 10 m out on the castle approach, looking away from the gate.
    const { state: st0, head } = await stateOf(s, worldId);
    const castleId = Object.values(st0.entities).find((e) => e.parent === null && e.tags.includes("castle"))!.id;
    const ea = resolveAnchor(st0, castleId, "entrance")!;
    const q = ea.rotation;
    const fx = 2 * (q[0]! * q[2]! + q[3]! * q[1]!), fz = 1 - 2 * (q[0]! * q[0]! + q[1]! * q[1]!), fl = Math.hypot(fx, fz) || 1;
    const dev: [number, number, number] = [ea.position[0]! + (fx / fl) * 10, ea.position[1]!, ea.position[2]! + (fz / fl) * 10];
    const devYaw = (Math.atan2(fx, fz) * 180) / Math.PI;
    const players: Array<{ position: [number, number, number]; facingYawDeg: number }> = [
      { position: [village[0], village[1], village[2]], facingYawDeg: facingCastle },
      { position: [village[0] + 3, village[1], village[2] + 4], facingYawDeg: 0 },
      { position: [village[0] + 6, village[1], village[2] + 4], facingYawDeg: 0 },
      { position: dev, facingYawDeg: devYaw },
    ];
    const texts = ["Build a house here for the four of us", "Plant a forest around the castle please", "Caro would love a dragon beside the castle", "Add 3 treasure chests near Dev"];
    const ids = texts.map(() => createId("job"));
    forestJobId = ids[1]!;
    const r0 = head.revision;
    const subs = await Promise.all(builders.map((g, i) => submit(s.baseUrl, g, worldId, { jobId: ids[i]!, prompt: texts[i]!, selection: selection({ revision: r0, player: players[i]! }), baseRevision: r0 })));
    for (const [i, x] of subs.entries()) expect(x.r.status, texts[i]).toBe(202);

    // The chests land on the approach and commit before the forest checks the entrance.
    const chests = await waitJob(s.baseUrl, builders[3]!, worldId, ids[3]!, ["applied"], 240_000);
    expect(chests.status).toBe("applied");
    hold.open();
    const jobs = await Promise.all(subs.map((x, i) => waitJob(s.baseUrl, builders[i]!, worldId, x.jobId, ["applied", "failed"], 300_000)));
    const forest = jobs[1];
    process.stdout.write(`\n[forest] ${JSON.stringify({ status: forest.status, steps: forest.steps.map((x: any) => [x.key, x.label, x.status]), notes: forest.result?.notes })}\n`);
    expect(forest.status).toBe("applied");
    const step = forest.steps.find((x: any) => /entrance/i.test(x.label));
    expect(step.label).toBe("Checking the castle entrance is still clear");
    expect(step.status).toBe("done");
    const notes = (forest.result.notes as string[]).join(" ");
    expect(notes).not.toMatch(/couldn't confirm/);
    expect(notes).not.toMatch(/cleared a wider path/);
    expect(notes).toMatch(/^The castle entrance is blocked by Treasure chest \d(, Treasure chest \d)*, but not by what I just added\.$/);

    const ev = await events(s.baseUrl, builders[1]!, worldId, ids[1]!);
    expect(ev.events.some((e) => e.kind === "repair")).toBe(false);
    const done = ev.events.filter((e) => e.kind === "step" && e.payload.stepId === "check-entrance" && e.payload.status === "done").at(-1)!.payload;
    expect(done.check).toMatchObject({ test: "entranceUsable", pass: true, metrics: { scope: "thisJob", unchangedByThisJob: true, worldPass: false } });
    expect(done.check.reason).toMatch(/^not caused by this job: the approach is blocked by Treasure chest/);
    expect(done.check.metrics.blockers).toBeGreaterThan(0);
  }, 900_000);
});
