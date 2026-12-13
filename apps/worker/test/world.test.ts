import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { result, runTool } from "./helpers.js";
import { makeTinyWorld } from "./world-fixture.js";

describe("world mount (read-only pinned revision)", async () => {
  const w = await makeTinyWorld();
  const worldRef = { mount: w.mount, revisionId: w.revisionId, manifestHash: w.manifestHash };

  it("inspectWorld answers summary, region, terrain and landmark queries", async () => {
    const sum = result(await runTool("inspectWorld", { query: "summary" }, { worldRef }));
    expect(sum.revisionId).toBe(w.revisionId);
    expect(sum.data.entities).toBeGreaterThan(5);
    expect(sum.data.roots).toBe(1);
    expect(sum.data.terrain.generator).toBe("island");
    const region = result(await runTool("inspectWorld", { query: "entitiesInRegion", region: { centre: [10, -8], radius: 40 }, types: ["structure"], limit: 5 }, { worldRef }));
    expect(region.data.entities.length).toBeGreaterThan(0);
    expect(region.data.entities[0].id).toMatch(/^castle_w/);
    const samples = result(await runTool("inspectWorld", { query: "terrainSamples", points: [[0, 0], [500, 500]] }, { worldRef }));
    expect(samples.data[0].inside).toBe(true);
    expect(samples.data[1].inside).toBe(false);
    const grid = result(await runTool("inspectWorld", { query: "terrainGrid", min: [-10, -10], max: [10, 10], step: 5 }, { worldRef }));
    expect(grid.data.heights.length).toBe(25);
    const lm = result(await runTool("inspectWorld", { query: "landmarks" }, { worldRef }));
    expect(lm.data.spawn).toHaveLength(3);
  });

  it("places against world entities and keeps an entity's approach clear", async () => {
    const g = result(await runTool("generateStructure", { recipe: { kind: "tower", seed: 1 }, placement: { position: [12, -6] }, preview: false }, { worldRef }));
    expect(g.placement.terrainSource).toBe("mount");
    expect(g.placement.overlaps.map((o: any) => o.id)).toContain(w.castleId);
    const s = result(await runTool("scatterInstances", { prototypes: [{ recipe: { kind: "plant", params: { variant: "oak" } } }], area: { kind: "circle", centre: [10, -8], radius: 45 }, count: 150, minSpacing: 3, anchorCorridors: [{ entityId: w.castleId, length: 20, halfWidth: 3 }] }, { worldRef, seed: 3 }));
    expect(s.corridors).toHaveLength(1);
    expect(s.rejected.reasons.obstacle).toBeGreaterThan(0); // the castle itself
    expect(s.placed).toBeGreaterThan(10);
    const bad = await runTool("scatterInstances", { prototypes: [{ recipe: { kind: "rock" } }], area: { kind: "circle", centre: [0, 0], radius: 10 }, count: 5, minSpacing: 2, anchorCorridors: [{ entityId: "nope", length: 5, halfWidth: 1 }] }, { worldRef });
    expect(bad.output!.error!.code).toBe("placementFailed");
  });

  it("rejects a world that does not match the pinned manifest hash", async () => {
    const wrong = await runTool("inspectWorld", { query: "summary" }, { worldRef: { ...worldRef, manifestHash: `sha256:${"0".repeat(64)}` } });
    expect(wrong.exitCode).toBe(2);
    expect(wrong.output!.error!.code).toBe("worldIntegrity");
    const missing = await runTool("inspectWorld", { query: "summary" }, { worldRef: { ...worldRef, revisionId: "rev_9999" } });
    expect(missing.output!.error!.code).toBe("worldUnavailable");
    const traversal = await runTool("inspectWorld", { query: "summary" }, { worldRef: { ...worldRef, revisionId: "../x" } });
    expect(traversal.exitCode).toBe(2);
    // A tampered blob is detected by hash.
    const m = JSON.parse(readFileSync(join(w.mount, "revisions", w.revisionId, "manifest.json"), "utf8"));
    const p = join(w.mount, "objects", `${m.terrain.descriptor.slice(7)}.json`);
    const orig = readFileSync(p);
    writeFileSync(p, orig.toString().replace('"seed":9', '"seed":8'));
    try {
      const t = await runTool("inspectWorld", { query: "summary" }, { worldRef });
      expect(t.output!.error!.code).toBe("worldIntegrity");
    } finally {
      writeFileSync(p, orig);
    }
  });
});
