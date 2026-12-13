/**
 * Protocol `PrefabResolver` backed by the library and the recipe registry. Resolves library ids
 * (`dragon`, `kart`, `castle`...) and bare recipe kinds (`house`, with recipe params). Results are
 * cached per (id, canonical params).
 */
import { canonicalJson, type Params, type PrefabResolver, type PrefabTemplate } from "@buildparty/protocol";
import { builtToGlb } from "../export.js";
import { getRecipeDefinition, build } from "../recipes/registry.js";
import type { BuiltAsset } from "../recipes/types.js";
import { contentHashSync } from "../util/sha256.js";
import { getPrefabEntry, prefabRecipe } from "./catalogue.js";

export interface PrefabResolverOptions {
  /** Attach `assets.model` (content hash of the exported GLB). Default true. */
  withModel?: boolean;
  /** Allow bare recipe kinds as prefab ids (default true). */
  recipes?: boolean;
  /** Called with the built asset and GLB so a host can store the bytes under the model hash. */
  onBuilt?: (id: string, built: BuiltAsset, glb: Uint8Array | null) => void;
}

function recipeFor(prefab: string, params: Params, allowRecipes: boolean): { kind: string; seed: number; params: Record<string, unknown> } | null {
  const e = getPrefabEntry(prefab);
  if (e) return prefabRecipe(e, params);
  if (!allowRecipes || !getRecipeDefinition(prefab)) return null;
  const { seed, ...rest } = params as Record<string, unknown>;
  return { kind: prefab, seed: typeof seed === "number" && Number.isInteger(seed) && seed >= 0 ? seed >>> 0 : 1, params: rest };
}

/** Flatten a built asset's root into a protocol prefab template. */
export function templateFromBuilt(prefab: string, params: Params, built: BuiltAsset, model?: `sha256:${string}`): PrefabTemplate {
  const root = built.entities[0]!;
  return {
    type: root.type,
    name: root.name,
    bounds: { min: [...built.stats.bounds.min], max: [...built.stats.bounds.max] },
    material: root.material,
    assets: { ...(model ? { model } : {}), recipe: built.recipeHash, prefab: { id: prefab, params } },
    collision: root.collision,
    anchors: root.anchors,
    tags: [...root.tags],
    behaviours: root.behaviours,
  };
}

export function createPrefabResolver(opts: PrefabResolverOptions = {}): PrefabResolver {
  const cache = new Map<string, PrefabTemplate | null>();
  const withModel = opts.withModel ?? true;
  return (prefab, params) => {
    const key = `${prefab}|${canonicalJson(params)}`;
    if (cache.has(key)) return cache.get(key)!;
    let tpl: PrefabTemplate | null = null;
    const r = recipeFor(prefab, params, opts.recipes ?? true);
    if (r) {
      try {
        const built = build(r, { lods: false });
        const glb = withModel ? builtToGlb(built) : null;
        opts.onBuilt?.(prefab, built, glb);
        tpl = templateFromBuilt(prefab, params, built, glb ? contentHashSync(glb) : undefined);
      } catch {
        tpl = null; // invalid params -> unknown prefab (engine reports missingReference)
      }
    }
    cache.set(key, tpl);
    return tpl;
  };
}

/** Shared default resolver instance. */
export const prefabResolver: PrefabResolver = createPrefabResolver();
