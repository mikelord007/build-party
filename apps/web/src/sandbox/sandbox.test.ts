import { afterEach, describe, expect, it } from "vitest";
import { createId, type ClientProposal } from "@buildparty/protocol";
import { createSandbox as create } from "./index";

const made: ReturnType<typeof create>[] = [];
const createSandbox = (...a: Parameters<typeof create>) => {
  const sb = create(...a);
  made.push(sb);
  return sb;
};
afterEach(() => {
  for (const sb of made.splice(0)) sb.dispose();
});

const identity = { id: "usr_local", name: "Sam", look: { body: "bean", hat: "party", face: "dots", colourSlot: 1 }, role: "owner" } as const;

function moveProposal(sb: ReturnType<typeof create>, id: string, dx: number): ClientProposal {
  const e = sb.world.worldState.entities[id]!;
  const ctx = sb.world.context();
  return {
    schemaVersion: 1,
    operationId: createId("operation"),
    worldId: ctx.worldId,
    branchId: ctx.branchId,
    baseRevision: ctx.baseRevision,
    label: `Move ${e.name}`,
    reads: [],
    changes: [{ op: "move", id, transform: { ...e.transform, position: [e.transform.position[0] + dx, e.transform.position[1], e.transform.position[2]] }, before: { parent: e.parent, transform: e.transform } }],
  } as ClientProposal;
}

describe("sandbox", () => {
  it("seeds the procgen showcase: castle part tree, village, instanced forests with tints", () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const snap = sb.world.snapshot();
    expect(snap.entities.length).toBeGreaterThan(40);
    const tower = snap.entities.find((e) => e.id === "ent_castle-tower-fl");
    expect(tower?.parent).toBe("ent_castle");
    expect(snap.entities.find((e) => e.id === "ent_castle-drawbridge")?.parent).toBe("ent_castle-gate");
    for (const id of ["ent_village", "ent_dragon", "ent_horse", "ent_kart", "ent_chest_1", "ent_chest_2", "ent_chest_3", "ent_path", "ent_spawn"]) expect(snap.entities.some((e) => e.id === id), id).toBe(true);
    const pines = snap.instanceBatches.filter((b) => b.name === "Pine");
    expect(pines.reduce((n, b) => n + b.matrices.length / 16, 0)).toBeGreaterThan(100);
    expect(pines.every((b) => b.tints && b.tints.length === (b.matrices.length / 16) * 3)).toBe(true);
    // Terrain landscaping and the fixture are not on the local user's undo stack.
    expect(sb.world.worldState.terrain.edits.length).toBeGreaterThan(5);
    expect(sb.world.undoState().canUndo).toBe(false);
    // The castle sits on the plateau; the entrance approach is clear of trees.
    const info = sb.showcase!;
    const c = info.corridor;
    const dx = c.to[0] - c.from[0], dz = c.to[1] - c.from[1];
    const len2 = dx * dx + dz * dz;
    let nearest = Infinity;
    for (const b of snap.instanceBatches) {
      for (let i = 0; i < b.matrices.length / 16; i++) {
        const x = b.matrices[i * 16 + 12]!, z = b.matrices[i * 16 + 14]!;
        const k = Math.max(0, Math.min(1, ((x - c.from[0]) * dx + (z - c.from[1]) * dz) / len2));
        nearest = Math.min(nearest, Math.hypot(x - (c.from[0] + dx * k), z - (c.from[1] + dz * k)));
      }
    }
    expect(nearest).toBeGreaterThan(c.halfWidth - 0.01);
  }, 30_000);

  it("serves every procgen part through the RecipeStore without rebuilding", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const tower = sb.world.worldState.entities["ent_castle-tower-fl"]!;
    const req = { entityId: tower.id, entityType: tower.type, name: tower.name, assets: tower.assets, bounds: tower.bounds, material: tower.material, tags: tower.tags };
    const r = await sb.meshes.resolve(req);
    expect(r.kind).toBe("mesh");
    if (r.kind === "mesh") {
      expect(r.data.parts.some((p) => p.slot === "roofColour")).toBe(true);
      expect(r.cacheKey).toBe(sb.meshes.keyFor({ ...req, entityId: "ent_castle-tower-fr" }).replace("tower-fr", "tower-fl"));
    }
    const root = sb.world.worldState.entities["ent_dragon"]!;
    const rr = await sb.meshes.resolve({ entityId: root.id, entityType: root.type, name: root.name, assets: root.assets, bounds: root.bounds, material: root.material, tags: root.tags });
    expect(rr.kind === "mesh" || rr.kind === "none" ? rr.animations?.clips.map((c) => c.name) : []).toContain("flap");
    const pad = sb.world.worldState.entities["ent_spawn"]!;
    const pr = await sb.meshes.resolve({ entityId: pad.id, entityType: pad.type, name: pad.name, assets: pad.assets, bounds: pad.bounds, material: pad.material, tags: pad.tags });
    expect(pr.kind).toBe("glb");
    expect(sb.meshes.stats.fallbacks).toBe(0);
    expect(sb.buildMs).toBeLessThan(5000);
  });

  it("applies a move through the protocol engine and undoes / redoes it per user", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const events: string[] = [];
    sb.world.subscribe((e) => events.push(e.type));
    const x0 = sb.world.worldState.entities["ent_village-well"]!.transform.position[0];
    const r = await sb.world.propose(moveProposal(sb, "ent_village-well", 2));
    expect(r.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_village-well"]!.transform.position[0]).toBeCloseTo(x0 + 2);
    expect(events).toContain("entity.update");
    expect(sb.world.undoState()).toMatchObject({ canUndo: true, undoLabel: "Move Well" });
    const u = await sb.world.undo();
    expect(u.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_village-well"]!.transform.position[0]).toBeCloseTo(x0);
    expect(sb.world.undoState().canRedo).toBe(true);
    const rr = await sb.world.redo();
    expect(rr.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_village-well"]!.transform.position[0]).toBeCloseTo(x0 + 2);
  });

  it("accepts your own later move even when its before-value is stale", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const stale = moveProposal(sb, "ent_village-well", 1);
    await sb.world.propose(moveProposal(sb, "ent_village-well", 3));
    const r = await sb.world.propose({ ...stale, operationId: createId("operation") });
    // Same person: the later edit wins rather than conflicting with themselves.
    expect(r.ok).toBe(true);
  });

  it("changes weather with an undoable env.set", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } }, fixtures: false });
    const r = await sb.setWeather("snow", 0.8);
    expect(r.ok).toBe(true);
    expect(sb.world.worldState.environment.weather).toEqual({ kind: "snow", intensity: 0.8 });
    await sb.world.undo();
    expect(sb.world.worldState.environment.weather.kind).toBe("clear");
  });
});
