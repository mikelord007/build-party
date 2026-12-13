/**
 * Personal agents end to end with the FIXTURE provider (deterministic rules, labelled `fixture`
 * everywhere; not a model), real PostgreSQL, local disk storage, the real worker bundle in local
 * sandboxes, the real commit service and real rooms.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPendingEntity } from "@buildparty/protocol";
import { as, newGuest } from "./helpers.js";
import { events, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";
import { joinWorld } from "./world-helpers.js";

let s: AgentServer;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

async function newWorld(title = "Agent World") {
  const owner = await newGuest(s.baseUrl, "Owner");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title });
  expect(w.status).toBe(201);
  return { owner, worldId: w.body.worldId as string, revision: w.body.revision as number };
}

describe("agent jobs (fixture provider)", () => {
  it("builds a castle on the selected hill, committed with its blobs on disk", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const hill = lm.hilltop!;
    const sel = selection({ revision, hit: [hill[0], hill[1], hill[2]], player: { position: [hill[0], hill[1], hill[2] - 50], facingYawDeg: 0 } });
    const { jobId, r } = await submit(s.baseUrl, owner, worldId, { prompt: "build a castle here", selection: sel, baseRevision: revision });
    expect(r.status).toBe(202);
    expect(r.body.job.provider.name).toBe("fixture");
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"]);
    expect(job.planner.source).toBe("fixture");
    expect(job.provider).toEqual({ name: "fixture" });
    const { state, assets, disk } = await stateOf(s, worldId);
    const castles = Object.values(state.entities).filter((e) => e.parent === null && e.tags.includes("castle"));
    expect(castles).toHaveLength(1);
    const c = castles[0]!;
    // "here" = the ORIGINAL frozen hit point.
    expect(Math.hypot(c.transform.position[0] - hill[0], c.transform.position[2] - hill[2])).toBeLessThan(1.5);
    expect(c.author.via).toBe("agent");
    expect(c.author.jobId).toBe(jobId);
    const model = c.assets.model ?? Object.values(state.entities).find((e) => e.parent === c.id && e.assets.model)?.assets.model;
    expect(model).toBeTruthy();
    expect(assets.some((a) => a.hash === model)).toBe(true);
    const bytes = await disk.getBlob(model!);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    const ev = await events(s.baseUrl, owner, worldId, jobId);
    // The entrance check ran in the real worker; it either passed or was repaired / reported truthfully.
    const checks = ev.events.filter((e) => e.kind === "step" && e.payload.stepId === "check-entrance");
    expect(checks.length).toBeGreaterThan(0);
    const passed = checks.some((e) => e.payload.check?.pass === true);
    if (!passed) expect(job.result.notes.join(" ")).toMatch(/couldn't confirm/);
    expect(ev.transitions.map((t) => t.status)).toEqual(expect.arrayContaining(["planning", "generating", "validating", "committing", "applied"]));
    const thread = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`);
    expect(thread.body.messages.some((m: any) => m.author === "agent" && m.body.includes("[fixture planner"))).toBe(true);
    const usage = await s.db.query(`SELECT category, provider, estimated_cost_micros::int AS cost FROM usage_ledger WHERE job_id = $1`, [jobId]);
    expect(usage.rows.map((r: any) => r.category)).toContain("ai:plan");
    expect(new Set(usage.rows.map((r: any) => r.category)).size).toBe(usage.rows.length);
    for (const row of usage.rows) expect(row).toMatchObject({ provider: "fixture", cost: 0 });
    console.log("castle check passed:", passed, "repairs:", JSON.stringify(job.planner.repairs), "notes:", job.result.notes);
  }, 180_000);

  it("towers beside the gate (real gapViolation -> repair), only the left one blue, a forest around the castle", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const site = lm.villageSite ?? lm.spawn;
    const hit: [number, number, number] = [site[0], site[1], site[2]];
    const player = { position: [site[0], site[1], site[2] - 60] as [number, number, number], facingYawDeg: 0 };
    const c = await submit(s.baseUrl, owner, worldId, { prompt: "build a castle here", selection: selection({ revision, hit, player }), baseRevision: revision });
    await waitJob(s.baseUrl, owner, worldId, c.jobId, ["applied"]);
    let st = await stateOf(s, worldId);

    // 1) Two towers beside the gate, room for horses: naive offsets violate the gap in the REAL worker.
    const t = await submit(s.baseUrl, owner, worldId, { prompt: "put two little towers beside the gate but leave room for horses", selection: selection({ revision: st.head.revision, hit, player }), baseRevision: st.head.revision });
    const tj = await waitJob(s.baseUrl, owner, worldId, t.jobId, ["applied"]);
    expect(tj.planner.repairs[0]).toMatchObject({ code: "gapViolation", action: "retry", stepId: "towers" });
    const tev = await events(s.baseUrl, owner, worldId, t.jobId);
    expect(tev.events.some((e) => e.kind === "step" && e.payload.status === "failed" && e.payload.code === "gapViolation")).toBe(true);
    expect(tev.events.some((e) => e.kind === "repair")).toBe(true);
    st = await stateOf(s, worldId);
    const comp = Object.values(st.state.entities).find((e) => e.parent === null && e.author.jobId === t.jobId)!;
    const parts = Object.values(st.state.entities).filter((e) => e.parent === comp.id);
    expect(parts.length).toBe(2);

    // 2) "make only the left one blue": selection = both towers, player looking +Z (left = +X side).
    const centre = comp.transform.position;
    const p2 = { position: [centre[0], centre[1], centre[2] - 40] as [number, number, number], facingYawDeg: 0 };
    const { worldBounds } = await import("@buildparty/protocol");
    const cx = (id: string) => {
      const b = worldBounds(st.state, id);
      return (b.min[0] + b.max[0]) / 2;
    };
    const [left, right] = [...parts].sort((a, b) => cx(b.id) - cx(a.id));
    const paint = await submit(s.baseUrl, owner, worldId, {
      prompt: "make only the left one blue",
      selection: selection({ revision: st.head.revision, selected: parts.map((p) => ({ id: p.id, version: p.version })), player: p2 }),
      baseRevision: st.head.revision,
    });
    const pj = await waitJob(s.baseUrl, owner, worldId, paint.jobId, ["applied"]);
    expect(pj.planner.fastPath).toBe(true);
    st = await stateOf(s, worldId);
    const leftTree = [left!.id, ...Object.values(st.state.entities).filter((e) => e.parent === left!.id).map((e) => e.id)];
    for (const id of leftTree) expect(st.state.entities[id]!.material.baseColour.toUpperCase()).toBe("#3060D0");
    expect(st.state.entities[right!.id]!.material.baseColour.toUpperCase()).not.toBe("#3060D0");

    // 3) Forest around the castle, keeping the entrance clear (entrance check in the real worker).
    const fo = await submit(s.baseUrl, owner, worldId, { prompt: "plant a forest around the castle", selection: selection({ revision: st.head.revision, player }), baseRevision: st.head.revision });
    const fj = await waitJob(s.baseUrl, owner, worldId, fo.jobId, ["applied"]);
    st = await stateOf(s, worldId);
    const forest = Object.values(st.state.entities).filter((e) => e.author.jobId === fo.jobId);
    expect(forest.length).toBeGreaterThan(0);
    const fev = await events(s.baseUrl, owner, worldId, fo.jobId);
    expect(fev.events.some((e) => e.kind === "step" && e.payload.stepId === "check-entrance")).toBe(true);
    console.log("forest notes", fj.result.notes, "repairs", JSON.stringify(fj.planner.repairs));
  }, 300_000);

  it("four builders at once, submitted out of order, with forest -> castle and dragon -> castle dependencies", async () => {
    const owner = await newGuest(s.baseUrl, "A");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Busy" });
    const worldId = w.body.worldId as string;
    const inv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 3 });
    const others = [];
    for (const n of ["B", "C", "D"]) {
      const g = await newGuest(s.baseUrl, n);
      expect((await as(s.baseUrl, g).post("/api/invites/redeem", { token: inv.body.token })).status).toBe(200);
      others.push(g);
    }
    const [b, c, d] = others as [typeof owner, typeof owner, typeof owner];
    const lm = await landmarks(s, worldId);
    const site = lm.villageSite ?? lm.spawn;
    const rev = w.body.revision as number;
    const player = { position: [site[0], site[1], site[2] - 60] as [number, number, number], facingYawDeg: 0 };
    // Chests go to the landmark farthest from the castle site, so they never overlap it.
    const far = Object.values(lm).filter((v): v is [number, number, number] => Array.isArray(v) && v.length === 3 && typeof v[0] === "number")
      .sort((p, q) => Math.hypot(q[0] - site[0], q[2] - site[2]) - Math.hypot(p[0] - site[0], p[2] - site[2]))[0]!;
    const chestsAt: [number, number, number] = [far[0], far[1], far[2]];
    // Out of order: dependents first, the castle last.
    const forest = await submit(s.baseUrl, b, worldId, { prompt: "plant a forest around the castle", selection: selection({ revision: rev, player }), baseRevision: rev });
    const dragon = await submit(s.baseUrl, c, worldId, { prompt: "put a dragon next to the castle", selection: selection({ revision: rev, player }), baseRevision: rev });
    const chests = await submit(s.baseUrl, d, worldId, { prompt: "place three treasure chests here", selection: selection({ revision: rev, hit: chestsAt }), baseRevision: rev });
    const castle = await submit(s.baseUrl, owner, worldId, { prompt: "build a castle here", selection: selection({ revision: rev, hit: [site[0], site[1], site[2]], player }), baseRevision: rev });
    for (const x of [forest, dragon, chests, castle]) expect(x.r.status).toBe(202);
    const [fj, dj, cj, kj] = await Promise.all([
      waitJob(s.baseUrl, b, worldId, forest.jobId, ["applied"], 240_000),
      waitJob(s.baseUrl, c, worldId, dragon.jobId, ["applied"], 240_000),
      waitJob(s.baseUrl, d, worldId, chests.jobId, ["applied"], 240_000),
      waitJob(s.baseUrl, owner, worldId, castle.jobId, ["applied"], 240_000),
    ]);
    expect(fj.appliedRevision).toBeGreaterThan(kj.appliedRevision);
    expect(dj.appliedRevision).toBeGreaterThan(kj.appliedRevision);
    expect(cj.status).toBe("applied");
    for (const [g, id] of [[b, forest.jobId], [c, dragon.jobId]] as const) {
      const ev = await events(s.baseUrl, g, worldId, id);
      expect(ev.events.some((e) => e.kind === "waiting" && /castle/.test(e.payload.label))).toBe(true);
    }
    const st = await stateOf(s, worldId);
    expect(Object.values(st.state.entities).filter((e) => e.parent === null && e.tags.includes("castle"))).toHaveLength(1);
    expect(Object.values(st.state.entities).filter((e) => e.parent === null && e.author.jobId === chests.jobId)).toHaveLength(3);
    const drag = Object.values(st.state.entities).find((e) => e.parent === null && e.author.jobId === dragon.jobId)!;
    expect(drag.assets.prefab?.id).toBe("dragon");
  }, 300_000);

  it("keeps the private prompt out of room broadcasts and other players' responses", async () => {
    const owner = await newGuest(s.baseUrl, "Owner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Secrets" });
    const worldId = w.body.worldId as string;
    const inv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/invites`, { role: "builder", expiresInSec: 3600, maxUses: 1 });
    const other = await newGuest(s.baseUrl, "Other");
    await as(s.baseUrl, other).post("/api/invites/redeem", { token: inv.body.token });
    const mine = await joinWorld(s, owner, worldId);
    const theirs = await joinWorld(s, other, worldId);
    try {
      const lm = await landmarks(s, worldId);
      const secret = "zebracorn";
      const job = await submit(s.baseUrl, owner, worldId, { prompt: `place two treasure chests here for the ${secret} party`, selection: selection({ revision: w.body.revision, hit: [lm.spawn[0] + 5, lm.spawn[1], lm.spawn[2] + 5] }), baseRevision: w.body.revision });
      await waitJob(s.baseUrl, owner, worldId, job.jobId, ["applied"]);
      await mine.until(() => mine.msgs.some((m) => m.type === "job.progress" && m.payload.status === "applied"), 10_000);
      await new Promise((r) => setTimeout(r, 300));
      expect(theirs.msgs.some((m) => m.type === "job.progress")).toBe(false);
      expect(JSON.stringify(theirs.msgs)).not.toContain(secret);
      expect(JSON.stringify(mine.msgs)).not.toContain(secret);
      expect(JSON.stringify((theirs.room.state as any).toJSON?.() ?? {})).not.toContain(secret);
      const list = await as(s.baseUrl, other).get(`/api/worlds/${worldId}/jobs`);
      expect(list.status).toBe(200);
      expect(list.body.jobs.length).toBeGreaterThan(0);
      expect(JSON.stringify(list.body)).not.toContain(secret);
      const detail = await as(s.baseUrl, other).get(`/api/worlds/${worldId}/jobs/${job.jobId}`);
      expect(detail.body.job.label).toBeTruthy();
      expect(JSON.stringify(detail.body)).not.toContain(secret);
      expect((await as(s.baseUrl, other).get(`/api/worlds/${worldId}/jobs/${job.jobId}/events`)).status).toBe(404);
      const thread = await as(s.baseUrl, other).get(`/api/worlds/${worldId}/agent/thread`);
      expect(JSON.stringify(thread.body)).not.toContain(secret);
      const own = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`);
      expect(JSON.stringify(own.body)).toContain(secret);
      // Operation labels in history are prompt-free templates too.
      const hist = await as(s.baseUrl, other).get(`/api/worlds/${worldId}/branches/main/revisions`);
      expect(JSON.stringify(hist.body)).not.toContain(secret);
    } finally {
      await mine.room.leave();
      await theirs.room.leave();
    }
  }, 180_000);

  it("asks one clarifying question and resumes with the answer", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 4, lm.spawn[1], lm.spawn[2] + 4];
    const j = await submit(s.baseUrl, owner, worldId, { prompt: "make it better", selection: selection({ revision, hit }), baseRevision: revision });
    let job: any;
    for (let i = 0; i < 200; i++) {
      job = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${j.jobId}`)).body.job;
      if (job.waitingOn === "clarification") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(job.status).toBe("planning");
    expect(job.clarification.question).toMatch(/what would you like/i);
    const a = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${j.jobId}/answer`, { answer: "a treasure chest here please" });
    expect(a.status).toBe(200);
    await waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied"]);
    const st = await stateOf(s, worldId);
    expect(Object.values(st.state.entities).some((e) => e.author.jobId === j.jobId && e.assets.prefab?.id === "treasure-chest")).toBe(true);
    const thread = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`)).body.messages.map((m: any) => m.body);
    expect(thread).toEqual(expect.arrayContaining(["make it better", "a treasure chest here please"]));
  }, 120_000);

  it("previews as non-colliding ghosts, then Apply makes them real and Cancel removes them", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const hit: [number, number, number] = [lm.spawn[0] + 8, lm.spawn[1], lm.spawn[2] + 2];
    const a = await submit(s.baseUrl, owner, worldId, { prompt: "place two treasure chests here", selection: selection({ revision, hit }), baseRevision: revision, preview: true });
    const pj = await waitJob(s.baseUrl, owner, worldId, a.jobId, ["preview"]);
    expect(pj.preview.affected.length).toBeGreaterThan(0);
    let st = await stateOf(s, worldId);
    const ghosts = Object.values(st.state.entities).filter((e) => e.author.jobId === a.jobId);
    expect(ghosts.length).toBeGreaterThan(1);
    for (const g of ghosts) expect(isPendingEntity(g)).toBe(true);
    expect((await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${a.jobId}/decision`, { decision: "apply" })).status).toBe(200);
    await waitJob(s.baseUrl, owner, worldId, a.jobId, ["applied"]);
    st = await stateOf(s, worldId);
    for (const g of ghosts) expect(isPendingEntity(st.state.entities[g.id]!)).toBe(false);

    const b = await submit(s.baseUrl, owner, worldId, { prompt: "place three treasure chests here", selection: selection({ revision: st.head.revision, hit: [hit[0] + 10, hit[1], hit[2]] }), baseRevision: st.head.revision, preview: true });
    await waitJob(s.baseUrl, owner, worldId, b.jobId, ["preview"]);
    st = await stateOf(s, worldId);
    expect(Object.values(st.state.entities).filter((e) => e.author.jobId === b.jobId).length).toBeGreaterThan(0);
    const cancel = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/jobs/${b.jobId}/decision`, { decision: "cancel" });
    expect(cancel.status).toBe(200);
    expect(cancel.body.job.status).toBe("cancelled");
    st = await stateOf(s, worldId);
    expect(Object.values(st.state.entities).filter((e) => e.author.jobId === b.jobId)).toHaveLength(0);
  }, 120_000);

  it("builds a world from its creation prompt in independent pieces", async () => {
    const owner = await newGuest(s.baseUrl, "Maker");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Kingdom", prompt: "a snowy kingdom with a castle" });
    expect(w.status).toBe(201);
    const worldId = w.body.worldId as string;
    let jobs: any[] = [];
    for (let i = 0; i < 100 && jobs.length === 0; i++) {
      jobs = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs?mine=1`)).body.jobs;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(jobs.length).toBeGreaterThanOrEqual(3);
    const done = await Promise.all(jobs.map((j) => waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied", "failed"], 240_000)));
    const byPiece = Object.fromEntries(done.map((j) => [j.prompt.replace("World setup: ", ""), j]));
    console.log("world pieces", Object.entries(byPiece).map(([k, j]: any) => `${k}:${j.status}${j.error ? `(${j.error.code})` : ""}`).join(" "));
    expect(byPiece.castle.status).toBe("applied");
    expect(byPiece.environment.status).toBe("applied");
    for (const j of done) expect(j.kind).toBe("world_piece");
    expect(new Set(done.map((j) => j.groupId)).size).toBe(1);
    const st = await stateOf(s, worldId);
    expect(st.state.environment.weather.kind).toBe("snow");
  }, 300_000);
});
