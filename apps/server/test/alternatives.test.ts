/**
 * Alternatives fan-out and jobs on forks, LOCAL mode (parallel local worker runners; the real
 * worker bundle, no Archil). The Archil `sandbox.fork()` path runs in branching-live.test.ts.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldStateHash } from "../src/world/codec.js";
import { type AgentServer, startAgentServer } from "./agents-helpers.js";
import { type Guest } from "./helpers.js";
import { as, box, newGuest, proposal } from "./world-helpers.js";

async function withHead<T>(s: AgentServer, worldId: string, fn: (h: Awaited<ReturnType<AgentServer["world"]["services"]["registry"]["acquire"]>>) => Promise<T>): Promise<T> {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    await host.service.drain();
    return await fn(host);
  } finally {
    await s.world.services.registry.release(host);
  }
}

describe("alternatives + jobs on forks (local worker)", () => {
  let s: AgentServer;
  let owner: Guest;
  let worldId: string;
  beforeAll(async () => {
    s = await startAgentServer();
    owner = await newGuest(s.baseUrl, "Ana");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Valley" });
    expect(w.status).toBe(201);
    worldId = w.body.worldId;
  });
  afterAll(async () => {
    await s?.stop();
  });

  it("a worker job on a FORK reads the fork's revision (handoff inputs, no mount)", async () => {
    const save = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/saves`, { label: "base" });
    expect(save.status).toBe(201);
    const fork = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/fork`, { saveId: save.body.save.saveId });
    expect(fork.status).toBe(201);
    const forkId = fork.body.worldId as string;
    await withHead(s, forkId, async (h) => {
      const [r] = await h.commit([{ ...proposal(forkId, h.service.head.revision, [{ op: "add", entity: { ...box("fork-marker", [25, 10, 25]), bounds: { min: [-4, 0, -4], max: [4, 4, 4] } } }]), actor: { userId: owner.userId, role: "owner", via: "manual" } } as never]);
      expect(r!.status).toBe("committed");
    });
    const ws = s.world.agents!.workspaces;
    const run = async (wid: string, tag: string) => {
      const head = await withHead(s, wid, async (h) => h.service.head);
      return ws.runTool({ userId: owner.userId, worldId: wid, branchId: "main" }, {
        workerJobId: `forkread-${tag}-${Date.now().toString(36)}`,
        tool: "generateStructure",
        args: { recipe: { kind: "castle", seed: 7, params: {} }, rootId: `probe${tag}`, placement: { position: [25, 25], yawDeg: 0, snap: "ground" }, lods: false, preview: false },
        seed: 7,
        inputs: {},
        world: { revisionId: head.revisionId!, manifestHash: head.manifestHash! },
        timeoutMs: 180_000,
      } as never);
    };
    const onFork = (await run(forkId, "f")) as { exitCode: number; result: { placement: { overlaps: { id: string }[]; terrainSource: string } } };
    expect(onFork.exitCode).toBe(0);
    expect(onFork.result.placement.terrainSource).toBe("mount");
    expect(onFork.result.placement.overlaps.map((o) => o.id)).toContain("fork-marker");
    const onParent = (await run(worldId, "p")) as typeof onFork;
    expect(onParent.exitCode).toBe(0);
    expect(onParent.result.placement.overlaps.map((o) => o.id)).not.toContain("fork-marker");
  }, 300_000);

  it("requires the explicit high-cost confirmation", async () => {
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/alternatives`, { kind: "castle", count: 3, target: { position: [-20, 0, -20] } });
    expect(r.status).toBe(402);
    expect(r.body.error?.code ?? r.body.code).toBe("highCostConfirmationRequired");
    const tooMany = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/alternatives`, { kind: "castle", count: 5, target: { position: [-20, 0, -20] }, confirmHighCost: true });
    expect(tooMany.status).toBe(400);
  });

  it("three distinct variants in parallel, held aside until one is chosen; the others stay retrievable", async () => {
    const before = await withHead(s, worldId, async (h) => ({ head: h.service.head, hash: worldStateHash(h.service.state), ids: Object.keys(h.service.state.entities).sort() }));
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/alternatives`, { kind: "castle", count: 3, target: { position: [-20, 0, -20] }, confirmHighCost: true });
    expect(r.status).toBe(202);
    const setId = r.body.set.setId as string;
    expect(r.body.set.fanout.mode).toBe("local-parallel");
    await s.world.branching.alternatives.settle(setId);
    const got = await as(s.baseUrl, owner).get(`/api/alternatives/${setId}`);
    expect(got.status).toBe(200);
    const set = got.body.set;
    expect(set.status).toBe("ready");
    expect(set.variants).toHaveLength(3);
    for (const v of set.variants) expect(v.status, v.error ?? "").toBe("ready");
    // Distinct job ids, output dirs, seeds, styles and models.
    for (const k of ["workerJobId", "outputDir", "seed", "style", "modelHash", "rootId"]) expect(new Set(set.variants.map((v: Record<string, unknown>) => v[k])).size, k).toBe(3);
    expect(set.variants.map((v: { style: string }) => v.style)).toEqual(["gothic", "japanese", "floating-fantasy"]);
    // Nothing entered the shared world: same head, same state hash, no variant entity (no colliders).
    const mid = await withHead(s, worldId, async (h) => ({ head: h.service.head, hash: worldStateHash(h.service.state), ids: Object.keys(h.service.state.entities).sort() }));
    expect(mid.head.revision).toBe(before.head.revision);
    expect(mid.hash).toBe(before.hash);
    expect(mid.ids).toEqual(before.ids);
    // Thumbnails + ephemeral preview.
    const thumb = await fetch(`${s.baseUrl}${set.variants[0].thumbnail.url}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toMatch(/^image\/(png|webp)$/);
    const prev = await as(s.baseUrl, owner).get(`/api/alternatives/${setId}/variants/1/preview`);
    expect(prev.status).toBe(200);
    expect(prev.body.ephemeral).toBe(true);
    expect(prev.body.state.entities[set.variants[1].rootId]).toBeDefined();
    const model = await fetch(`${s.baseUrl}/api/alternatives/${setId}/assets/${set.variants[2].modelHash}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(model.status).toBe(200);
    expect(model.headers.get("content-type")).toBe("model/gltf-binary");
    // Another user (even a member) cannot see the set.
    const other = await newGuest(s.baseUrl, "Ben");
    expect((await as(s.baseUrl, other).get(`/api/alternatives/${setId}`)).status).toBe(404);
    // Choose #1: becomes one committed revision containing its root.
    const ch = await as(s.baseUrl, owner).post(`/api/alternatives/${setId}/choose`, { index: 1 });
    expect(ch.status).toBe(200);
    expect(ch.body.set.status).toBe("chosen");
    const after = await withHead(s, worldId, async (h) => ({ head: h.service.head, state: h.service.state }));
    expect(after.head.revision).toBe(before.head.revision + 1);
    expect(after.state.entities[set.variants[1].rootId]).toBeDefined();
    expect(after.state.entities[set.variants[0].rootId]).toBeUndefined();
    expect(after.state.entities[set.variants[2].rootId]).toBeUndefined();
    // The others remain retrievable.
    const again = await as(s.baseUrl, owner).get(`/api/alternatives/${setId}`);
    expect(again.body.set.chosen).toMatchObject({ index: 1, revision: after.head.revision });
    for (const i of [0, 2]) {
      const m = await fetch(`${s.baseUrl}/api/alternatives/${setId}/assets/${set.variants[i].modelHash}`, { headers: { authorization: `Bearer ${owner.token}` } });
      expect(m.status).toBe(200);
      const bytes = Buffer.from(await m.arrayBuffer());
      expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(set.variants[i].modelHash);
    }
    const list = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/alternatives`);
    expect(list.body.sets.map((x: { setId: string }) => x.setId)).toContain(setId);
    const behind = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind/branching`);
    expect(behind.body.alternatives[0]).toMatchObject({ setId, provider: "local", variants: 3 });
  }, 600_000);
});
