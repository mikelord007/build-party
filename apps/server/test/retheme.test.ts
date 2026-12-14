/**
 * Alternate worlds (retheme), end to end in fixture mode with the real worker and commit service:
 * build a castle (generated structure), a forest (scatter batches) and a cottage (library prefab),
 * fork the world, ask the fork "make this world sci-fi". The fork keeps every entity, transform,
 * behaviour and the rules, but its visuals and environment change; the parent is untouched; one
 * undo restores the fork's previous look.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldStateHash } from "../src/world/codec.js";
import { rethemeTarget } from "../src/orchestrator/fixture-planner.js";
import { type AgentServer, landmarks, selection, startAgentServer, stateOf, submit, waitJob } from "./agents-helpers.js";
import { type Guest } from "./helpers.js";
import { as, newGuest, proposal } from "./world-helpers.js";

let s: AgentServer;
let owner: Guest;
let worldId: string;

async function commit(wid: string, changes: unknown[]) {
  const host = await s.world.services.registry.acquire(wid, "main");
  try {
    await host.service.drain();
    const [r] = await host.commit([{ ...proposal(wid, host.service.head.revision, changes as never), actor: { userId: owner.userId, role: "owner", via: "manual" } } as never]);
    expect(r!.status).toBe("committed");
  } finally {
    await s.world.services.registry.release(host);
  }
}

async function run(wid: string, prompt: string, hit: [number, number, number] | null = null) {
  const { state } = await stateOf(s, wid);
  const { jobId, r } = await submit(s.baseUrl, owner, wid, { prompt, selection: selection({ revision: state.revision, hit }), baseRevision: state.revision });
  expect(r.status).toBe(202);
  try {
    return await waitJob(s.baseUrl, owner, wid, jobId, ["applied"], 240_000);
  } catch (err) {
    console.log(s.logs.filter((l) => l.includes(jobId) && /"level":"(error|warn)"/.test(l)).slice(-5).join("\n").slice(0, 3000));
    throw err;
  }
}

/** Everything retheme must keep: ids, parents, transforms, bounds, collision, behaviours, rules. */
function layout(st: any) {
  const ents = Object.values(st.entities as Record<string, any>).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { ents: ents.map((e) => ({ id: e.id, parent: e.parent, type: e.type, transform: e.transform, bounds: e.bounds, collision: e.collision, behaviours: e.behaviours, anchors: e.anchors })), rules: st.rules };
}

beforeAll(async () => {
  s = await startAgentServer();
  owner = await newGuest(s.baseUrl, "Ana");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Valley" });
  expect(w.status).toBe(201);
  worldId = w.body.worldId;
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

describe("retheme (alternate worlds)", () => {
  it("the fixture planner recognises alternate-world requests and leaves builds alone", () => {
    expect(rethemeTarget("make this world sci-fi")).toBe("scifi");
    expect(rethemeTarget("underwater version")).toBe("underwater");
    expect(rethemeTarget("turn the island into a winter world")).toBe("winter");
    expect(rethemeTarget("build a sci-fi tower")).toBeNull();
    expect(rethemeTarget("make it snow")).toBeNull();
  });

  it("fork -> retheme: same layout, behaviours and rules; new assets and environment; parent untouched; one undo", async () => {
    const l = await landmarks(s, worldId);
    await run(worldId, "build a castle", l.hilltop as [number, number, number]);
    await run(worldId, "plant a small forest", (l.forestSites[0] ?? [40, 0, 40]) as [number, number, number]);
    const c = l.villageSite;
    await commit(worldId, [{ op: "add", id: "cottage-a", parent: null, prefab: "cottage", params: {}, offset: { position: [c[0], c[1], c[2]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }]);

    const parent0 = await stateOf(s, worldId);
    const parentHash = worldStateHash(parent0.state);
    const save = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/saves`, { label: "before retheme" });
    expect(save.status).toBe(201);
    const fork = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/fork`, { saveId: save.body.save.saveId });
    expect(fork.status).toBe(201);
    const forkId = fork.body.worldId as string;

    const before = (await stateOf(s, forkId)).state as any;
    const ents0 = before.entities as Record<string, any>;
    const castle = Object.values(ents0).find((e) => e.parent === null && e.tags.includes("castle"));
    const batches = Object.values(ents0).filter((e) => e.assets?.instancing);
    expect(castle).toBeTruthy();
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.every((b) => typeof b.assets.recipe === "string")).toBe(true);

    const job = await run(forkId, "make this world sci-fi");
    expect(job.planner.source).toBe("fixture");
    const after = (await stateOf(s, forkId)).state as any;

    // Same entities in the same places doing the same things.
    expect(Object.keys(after.entities).length).toBe(Object.keys(ents0).length);
    expect(layout(after)).toEqual(layout(before));
    // New look.
    expect(after.entities[castle.id].assets.model).not.toBe(castle.assets.model);
    expect(after.entities[castle.id].assets.recipe).not.toBe(castle.assets.recipe);
    for (const b of batches) expect(after.entities[b.id].assets.model).not.toBe(b.assets.model);
    expect(after.entities["cottage-a"].assets.prefab.params.theme).toBe("scifi");
    expect(after.entities["cottage-a"].assets.model).not.toBe(ents0["cottage-a"].assets.model);
    expect(after.environment.theme).toBe("scifi");
    expect(after.environment.sky).not.toEqual(before.environment.sky);
    expect(after.environment.waterColour).toBeTruthy();
    // The parent world is untouched.
    expect(worldStateHash((await stateOf(s, worldId)).state)).toBe(parentHash);

    // One undo restores the previous look.
    await run(forkId, "undo");
    const undone = (await stateOf(s, forkId)).state as any;
    expect(undone.entities[castle.id].assets).toEqual(castle.assets);
    expect(undone.entities["cottage-a"].assets).toEqual(ents0["cottage-a"].assets);
    for (const b of batches) expect(undone.entities[b.id].assets).toEqual(b.assets);
    expect(undone.environment.theme ?? "medieval").toBe(before.environment.theme ?? "medieval");
    expect(undone.environment.sky).toEqual(before.environment.sky);
    expect(layout(undone)).toEqual(layout(before));
  }, 600_000);
});
