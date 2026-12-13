import { builtToGlb, build, contentHashSync, getPrefabEntry, getRecipeDefinition, prefabRecipe, type BuiltAsset } from "@buildparty/procgen";
import { canonicalJson, utf8Encode, type EntityContent, type Params, type PrefabChildTemplate, type PrefabResolver, type PrefabTemplate } from "@buildparty/protocol";

/**
 * Server prefab registry: resolves library ids (`castle`, `kart`, ...) and bare recipe kinds
 * through `@buildparty/procgen`, and expands them to the FULL part tree (root + children) so
 * `applyProposal` adds every part atomically. The exported GLB of each build is kept so the commit
 * service can store it as a `models/<hash>.glb` blob next to the revision that references it.
 */
export class ServerPrefabs {
  private readonly cache = new Map<string, PrefabTemplate | null>();
  private readonly blobs = new Map<string, { kind: "model" | "recipe" | "collision"; bytes: Uint8Array }>();

  constructor(private readonly opts: { withModel?: boolean; maxCached?: number } = {}) {}

  readonly resolve: PrefabResolver = (prefab: string, params: Params) => {
    const key = `${prefab}|${canonicalJson(params)}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    let tpl: PrefabTemplate | null = null;
    const recipe = recipeFor(prefab, params);
    if (recipe) {
      try {
        const built = build(recipe, { lods: false });
        const recipeBytes = utf8Encode(canonicalJson(built.recipe));
        if (contentHashSync(recipeBytes) === built.recipeHash) this.remember(built.recipeHash, "recipe", recipeBytes);
        // meshProxy colliders (BPCM v1): stored next to the revision so rooms / clients can load them.
        for (const m of Object.values(built.collisionMeshes ?? {})) this.remember(contentHashSync(m.bytes), "collision", m.bytes);
        let model: string | undefined;
        if (this.opts.withModel ?? true) {
          const glb = builtToGlb(built);
          model = contentHashSync(glb);
          this.remember(model, "model", glb);
        }
        tpl = templateFromBuiltTree(prefab, params, built, model);
      } catch {
        tpl = null; // invalid params -> unknown prefab (engine reports missingReference)
      }
    }
    if (this.cache.size >= (this.opts.maxCached ?? 500)) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(key, tpl);
    return tpl;
  };

  private remember(hash: string, kind: "model" | "recipe" | "collision", bytes: Uint8Array): void {
    if (this.blobs.size >= 2_000) this.blobs.delete(this.blobs.keys().next().value as string);
    this.blobs.set(hash, { kind, bytes });
  }

  /** Bytes of a model GLB / recipe document produced by {@link resolve}, if this process built it. */
  blobFor(hash: string): { kind: "model" | "recipe" | "collision"; bytes: Uint8Array } | undefined {
    return this.blobs.get(hash);
  }
}

function recipeFor(prefab: string, params: Params): { kind: string; seed: number; params: Record<string, unknown> } | null {
  const e = getPrefabEntry(prefab);
  if (e) return prefabRecipe(e, params);
  if (!getRecipeDefinition(prefab)) return null;
  const { seed, ...rest } = params as Record<string, unknown>;
  return { kind: prefab, seed: typeof seed === "number" && Number.isInteger(seed) && seed >= 0 ? seed >>> 0 : 1, params: rest };
}

const PART_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

function partKey(raw: string, used: Set<string>): string {
  let k = raw.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 40) || "part";
  if (!PART_KEY.test(k)) k = "part";
  let candidate = k;
  for (let i = 2; used.has(candidate); i++) candidate = `${k}-${i}`;
  used.add(candidate);
  return candidate;
}

/** Root template (as procgen's `templateFromBuilt`) plus every child part as a tree. */
export function templateFromBuiltTree(prefab: string, params: Params, built: BuiltAsset, model?: string): PrefabTemplate {
  const root = built.entities[0] as EntityContent;
  const keyById = new Map<string, string>([[root.id, ""]]);
  const used = new Set<string>();
  const byEntity = new Map(built.parts.map((p) => [p.entityId, p.key]));
  const children: PrefabChildTemplate[] = [];
  for (const e of built.entities.slice(1)) {
    const key = partKey(byEntity.get(e.id) ?? e.id.slice(root.id.length + 1), used);
    keyById.set(e.id, key);
    const parentKey = e.parent === null || e.parent === root.id ? null : (keyById.get(e.parent) ?? null);
    children.push({
      key,
      parentKey,
      transform: e.transform,
      type: e.type,
      name: e.name,
      bounds: e.bounds,
      material: e.material,
      assets: e.assets,
      collision: e.collision,
      anchors: e.anchors,
      tags: [...e.tags],
      behaviours: e.behaviours,
    });
  }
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
    ...(children.length > 0 ? { children } : {}),
  };
}
