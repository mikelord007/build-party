import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildTerrain, heightAt } from "@buildparty/simulation";
import { describe, expect, it } from "vitest";
import { editRecord, flatTerrain, islandTerrain, result, runTool } from "./helpers.js";

const trench = {
  descriptor: flatTerrain(96, 97),
  edits: [editRecord(1, { kind: "lower", region: { shape: "polygon", points: [[-6, 1.2], [6, 1.2], [6, 5.8], [-6, 5.8]] }, strength: 4, falloff: 0.4 })],
};
const g0 = buildTerrain(trench.descriptor, trench.edits).heightfield;
const ground = heightAt(g0, 0, -3);

describe("simulate", () => {
  it("bridgeClearance passes over a lowered drawbridge and fails when it is raised", async () => {
    const base = { test: "bridgeClearance", from: [0, ground + 0.05, -3], to: [0, ground, 10] };
    const scene = (pose: "open" | "closed") => ({ terrain: trench, recipes: [{ recipe: { kind: "bridge", params: { variant: "drawbridge", length: 7 } }, position: [0, 0], poses: { drawbridge: pose } }] });
    const lowered = result(await runTool("simulate", { ...base, scene: scene("open") }));
    expect(lowered.pass).toBe(true);
    expect(lowered.metrics.maxDrop).toBeLessThan(0.5);
    const raised = result(await runTool("simulate", { ...base, scene: scene("closed") }));
    expect(raised.pass).toBe(false);
    expect(raised.reason).toMatch(/dropped|stuck|arrive/);
    // and with no bridge at all the walker falls into the trench
    const none = result(await runTool("simulate", { ...base, scene: { terrain: trench } }));
    expect(none.pass).toBe(false);
    expect(none.metrics.maxDrop).toBeGreaterThan(1.5);
  });

  it("entranceUsable fails when trees block the approach and passes after a scatter with a corridor keep-out", async () => {
    const terrain = { descriptor: flatTerrain(160, 81) };
    const castle = await runTool("generateStructure", { recipe: { kind: "castle", seed: 3 }, rootId: "castle_main", placement: { position: [0, 0], yawDeg: 0 }, terrain, lods: false, preview: false });
    const c = result(castle);
    const e = c.anchors.entrance;
    const dir = [Math.sin((e.yawDeg * Math.PI) / 180), Math.cos((e.yawDeg * Math.PI) / 180)];
    const from: [number, number] = [e.position[0], e.position[2]];
    const to: [number, number] = [from[0] + dir[0]! * 22, from[1] + dir[1]! * 22];
    const forest = (corridors: unknown[]) => ({
      prototypes: [{ recipe: { kind: "plant", params: { variant: "pine" } } }],
      area: { kind: "rect", min: [-30, c.bounds.world.max[2] - 2], max: [30, c.bounds.world.max[2] + 30] },
      count: 400,
      minSpacing: 2.5,
      corridors,
      obstacles: [c.bounds.world],
      terrain,
    });
    const scene = (path: string, bytes: Uint8Array) => ({
      files: { [path]: bytes },
      args: { test: "entranceUsable", structureId: "castle_main", length: 20, halfWidth: 2.5, scene: { terrain, recipes: [{ recipe: { kind: "castle", seed: 3 }, rootId: "castle_main", position: c.transform.position, yawDeg: 0 }], instanceFiles: [{ path, radius: 0.5, height: 5 }] } },
    });
    const blocked = await runTool("scatterInstances", forest([]), { seed: 5 });
    const bres = result(blocked);
    const s1 = scene("in/trees.json", readFileSync(join(blocked.jobDir, bres.batches[0].instances.path)));
    const fail = result(await runTool("simulate", s1.args, {}, s1.files));
    expect(fail.pass).toBe(false);
    expect(fail.metrics.blockers).toBeGreaterThan(0);
    expect((fail.details as any).blockers[0].type).toBe("vegetation");

    const cleared = await runTool("scatterInstances", forest([{ from, to, halfWidth: 3.5 }]), { seed: 5 });
    const cres = result(cleared);
    expect(cres.rejected.reasons.corridor).toBeGreaterThan(0);
    const s2 = scene("in/trees.json", readFileSync(join(cleared.jobDir, cres.batches[0].instances.path)));
    const pass = result(await runTool("simulate", s2.args, {}, s2.files));
    expect(pass.reason).toMatch(/clear/);
    expect(pass.pass).toBe(true);
    expect(pass.metrics.walked).toBe(true);
  });

  it("trackDriveable completes a lap on a generated track", async () => {
    const res = result(await runTool("simulate", { test: "trackDriveable", scene: { terrain: { descriptor: flatTerrain(200, 101) }, recipes: [{ recipe: { kind: "race-track", seed: 4, params: { size: 40, checkpoints: 5, hills: 0 } }, position: [0, 0] }] }, maxSeconds: 200 }));
    expect(res.reason).toMatch(/completed/);
    expect(res.pass).toBe(true);
    expect(res.metrics.checkpointsHit).toBe(5);
    expect(res.metrics.avgSpeed).toBeGreaterThan(4);
  });

  it("spawnSafe accepts dry ground and rejects a point in the sea", async () => {
    const terrain = { descriptor: islandTerrain() };
    const hf = buildTerrain(terrain.descriptor, []).heightfield;
    const h = (x: number, z: number) => heightAt(hf, x, z);
    const ok = result(await runTool("simulate", { test: "spawnSafe", scene: { terrain }, points: [[0, h(0, 0) + 0.1, 0]] }));
    expect(ok.pass).toBe(true);
    const bad = result(await runTool("simulate", { test: "spawnSafe", scene: { terrain }, points: [[0, h(0, 0) + 0.1, 0], [124, 0.5, 124]] }));
    expect(bad.pass).toBe(false);
    expect(bad.metrics.safe).toBe(1);
  });

  it("reachability finds a path to a chest on the ground but not one on top of a tall tower", async () => {
    const terrain = { descriptor: flatTerrain(96, 49) };
    const g = heightAt(buildTerrain(terrain.descriptor, []).heightfield, 0, 0);
    const ok = result(await runTool("simulate", { test: "reachability", scene: { terrain }, spawn: [0, g + 0.05, 0], targets: [{ id: "chest", position: [12, g, 8] }], gridStep: 1, maxRadius: 30 }));
    expect(ok.pass).toBe(true);
    const tower = result(await runTool("simulate", { test: "reachability", scene: { terrain, recipes: [{ recipe: { kind: "tower", seed: 1 }, position: [12, 0] }] }, spawn: [0, g + 0.05, 0], targets: [{ id: "roof", position: [12, g + 14, 0] }], gridStep: 1, maxRadius: 30, simulate: false }));
    expect(tower.pass).toBe(false);
  });
});
