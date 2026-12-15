/**
 * Shared worlds: a prefab root carries the GLB of its whole part tree; its part entities carry only
 * the recipe hash. Parts must draw their node of that GLB (never a bounds-sized placeholder box,
 * which swallowed racers on the race-track deck), and nothing while the GLB downloads.
 */
import { describe, expect, it } from "vitest";
// Source import: the test needs the scenery model builder, which the web bundle never ships.
import { decorModel } from "../../../../packages/procgen/src/decor/model";
import { ProcgenMeshProvider, RecipeStore } from "./procgenMeshes";
import type { MeshProvider, MeshRequest } from "./sources";

const fallback: MeshProvider = {
  keyFor: () => "ph:block",
  resolve: async () => ({ kind: "none", cacheKey: "ph:block" }),
};
const base = { entityType: "prop", bounds: { min: [0, 0, 0], max: [1, 1, 1] }, material: { baseColour: "#FFFFFF" }, tags: [] } as unknown as Omit<MeshRequest, "assets" | "name">;
const root = { ...base, entityId: "ent_t", name: "Race track", assets: { model: "sha256:m1", recipe: "sha256:r1", prefab: { id: "race-track", params: {} } } } as unknown as MeshRequest;
const kerbs = { ...base, entityId: "ent_t-kerbs", name: "Kerbs", assets: { recipe: "sha256:r1", prefab: { id: "race-track", params: { part: "kerbs" } } } } as unknown as MeshRequest;
const batch = { ...base, entityId: "ent_f-b", name: "Pines", assets: { model: "sha256:m2", recipe: "sha256:r2", instancing: { batch: "pine" } } } as unknown as MeshRequest;

describe("part-tree GLBs", () => {
  it("parts draw nothing while the tree GLB downloads, then their own node of it", async () => {
    const store = new RecipeStore();
    const p = new ProcgenMeshProvider(store, fallback);
    // Unknown recipe: the old fallback (nothing links it to a model).
    expect(p.keyFor(kerbs)).toBe("ph:block");
    store.linkRecipeModel("sha256:r1", "sha256:m1");
    expect(p.keyFor(kerbs)).toBe("part-pending:sha256:m1#kerbs");
    expect((await p.resolve(kerbs)).kind).toBe("none");
    expect(p.keyFor(root)).toBe("model-pending:sha256:m1#tree");
    expect((await p.resolve(root)).kind).toBe("none");
    expect(p.pending(kerbs)).toBe(true);
    store.registerModel("sha256:m1", new ArrayBuffer(8));
    expect(p.pending(kerbs)).toBe(false);
    const part = await p.resolve(kerbs);
    expect(part).toMatchObject({ kind: "glb", cacheKey: "model:sha256:m1", node: "kerbs" });
    const r = await p.resolve(root);
    expect(r).toMatchObject({ kind: "glb", cacheKey: "model:sha256:m1", tree: true });
    expect(p.keyFor(root)).not.toBe(p.keyFor(kerbs));
  });

  it("instancing batch entities draw nothing themselves; the instanced renderer gets typed meshes", async () => {
    const store = new RecipeStore();
    const glb = decorModel("pine", "medieval").glb;
    store.registerModel("sha256:m2", glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) as ArrayBuffer);
    const p = new ProcgenMeshProvider(store, fallback);
    // The batch entity itself: nothing (never the lone prototype at the origin, never a placeholder).
    expect((await p.resolve(batch)).kind).toBe("none");
    expect(p.keyFor(batch)).toMatch(/^none:instanced:/);
    // The instanced renderer's prototype request: typed meshes with LOD levels.
    const r = await p.resolve({ ...batch, instancePrototype: true });
    expect(r.kind).toBe("mesh");
    if (r.kind !== "mesh") return;
    expect(r.data.parts.length).toBeGreaterThan(0);
    expect(r.data.parts[0]!.colors?.length).toBe((r.data.parts[0]!.positions.length / 3) * 4);
    expect(r.data.bounds.max[1]).toBeGreaterThan(1);
  });

  it("a model-backed entity whose model has not arrived draws nothing (no placeholder slab)", async () => {
    const p = new ProcgenMeshProvider(new RecipeStore(), fallback);
    const generated = { ...base, entityId: "ent_g", name: "Statue", assets: { model: "sha256:m7" } } as unknown as MeshRequest;
    expect(p.keyFor(generated)).toBe("model-pending:sha256:m7");
    expect((await p.resolve(generated)).kind).toBe("none");
  });

  it("a bare group (the scenery root) draws nothing: never a bounds-sized block casting a world-wide shadow", async () => {
    const p = new ProcgenMeshProvider(new RecipeStore(), { keyFor: () => "ph:block", resolve: async () => { throw new Error("fallback must not be asked"); } });
    const scenery = { ...base, entityType: "group", entityId: "scenery", name: "Scenery (temperate)", bounds: { min: [-256, -20, -256], max: [256, 60, 256] }, tags: ["decor", "scenery", "noPick"], assets: {} } as unknown as MeshRequest;
    expect(p.keyFor(scenery)).toBe("none:group:scenery");
    expect((await p.resolve(scenery)).kind).toBe("none");
  });

  it("a re-themed model counts as pending until its bytes arrive", () => {
    const store = new RecipeStore();
    const p = new ProcgenMeshProvider(store, fallback);
    expect(p.pending({ ...batch, assets: { ...batch.assets, model: "sha256:m9" } } as MeshRequest)).toBe(true);
  });
});
