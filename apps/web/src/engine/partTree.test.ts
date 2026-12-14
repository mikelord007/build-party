/**
 * Shared worlds: a prefab root carries the GLB of its whole part tree; its part entities carry only
 * the recipe hash. Parts must draw their node of that GLB (never a bounds-sized placeholder box,
 * which swallowed racers on the race-track deck), and nothing while the GLB downloads.
 */
import { describe, expect, it } from "vitest";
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

  it("instancing batches are not part trees", async () => {
    const store = new RecipeStore();
    store.registerModel("sha256:m2", new ArrayBuffer(8));
    const r = await new ProcgenMeshProvider(store, fallback).resolve(batch);
    expect(r).toMatchObject({ kind: "glb", cacheKey: "model:sha256:m2" });
    expect((r as { tree?: boolean }).tree).toBeUndefined();
  });

  it("a re-themed model counts as pending until its bytes arrive", () => {
    const store = new RecipeStore();
    const p = new ProcgenMeshProvider(store, fallback);
    expect(p.pending({ ...batch, assets: { ...batch.assets, model: "sha256:m9" } } as MeshRequest)).toBe(true);
  });
});
