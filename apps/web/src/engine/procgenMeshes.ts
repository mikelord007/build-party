/**
 * Procgen-backed MeshProvider.
 *
 * Procgen output depends on the recipe AND its build context (terrain draping, root position,
 * keep-outs), so the recipe hash alone does not identify geometry. Whoever builds an asset (the
 * sandbox fixture today; a network client that receives recipe docs later) registers the
 * `BuiltAsset` in a {@link RecipeStore}; the provider then serves every part entity, instancing batch
 * and LOD of it without building anything twice. Unknown entities fall through to the placeholder
 * provider, so a document with recipes this client never saw still renders.
 *
 * Conversion: one engine MeshPart per procgen material group. `slot: null` groups are vertex-colour
 * only; the procgen material colour becomes the part's `defaultColour` (used when the entity does
 * not set that slot). Vertex colours are sRGB multipliers, as the engine expects.
 *
 * Only type imports from procgen here: the generators stay in the sandbox chunk.
 */
import type { BuiltAsset, MeshData as PgMesh, MaterialDef } from "@buildparty/procgen";
import type { AnimationSet, Finish, MeshData, MeshPart, MeshProvider, MeshRequest, ResolvedMesh, Vec3 } from "./sources";
import { decodePrototypeGlb } from "./glbMesh";

interface EntityRef {
  asset: BuiltAsset;
  /** Part key (`root`, `tower-fl`, `batch-pine`). */
  key: string;
  /** Context salt: "" for context-free recipes, the root id for draped / scattered ones. */
  salt: string;
}

/** Registry of built procgen assets and model GLBs, keyed by entity id / model hash. */
export class RecipeStore {
  private readonly entities = new Map<string, EntityRef>();
  private readonly models = new Map<string, ArrayBuffer>();
  private readonly roots = new Map<string, BuiltAsset>();

  /**
   * Register an asset. `contextual` = its geometry depends on the build context (terrain, position),
   * so GPU meshes are not shared with other instances of the same recipe.
   */
  register(asset: BuiltAsset, opts: { contextual?: boolean } = {}): void {
    const salt = opts.contextual ? `@${asset.rootId}` : "";
    this.roots.set(asset.rootId, asset);
    for (const p of asset.parts) this.entities.set(p.entityId, { asset, key: p.key, salt });
    for (const b of asset.instances) this.entities.set(`${asset.rootId}-batch-${b.batch}`, { asset, key: `batch-${b.batch}`, salt });
  }

  unregister(rootId: string): void {
    const a = this.roots.get(rootId);
    if (!a) return;
    this.roots.delete(rootId);
    for (const [id, ref] of [...this.entities]) if (ref.asset === a) this.entities.delete(id);
  }

  registerModel(hash: string, bytes: ArrayBuffer): void {
    this.models.set(hash, bytes);
  }

  private readonly recipeModels = new Map<string, string>();

  /**
   * A prefab root carries both its recipe hash and the GLB of the whole part tree; its part entities
   * carry only the recipe hash. Remember which model draws a recipe's parts.
   */
  linkRecipeModel(recipeHash: string, modelHash: string): void {
    this.recipeModels.set(recipeHash, modelHash);
  }

  modelForRecipe(recipeHash: string | undefined): string | undefined {
    return recipeHash ? this.recipeModels.get(recipeHash) : undefined;
  }

  lookup(entityId: string | undefined): EntityRef | undefined {
    return entityId ? this.entities.get(entityId) : undefined;
  }

  model(hash: string | undefined): ArrayBuffer | undefined {
    return hash ? this.models.get(hash) : undefined;
  }

  asset(rootId: string): BuiltAsset | undefined {
    return this.roots.get(rootId);
  }

  get size(): number {
    return this.roots.size;
  }
}

function finishOf(m: MaterialDef): Finish {
  if (m.emissive) return "glowing";
  if (m.metalness > 0.5 || m.roughness < 0.4) return "shiny";
  return "matte";
}

function bounds(positions: Float32Array): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let d = 0; d < 3; d++) {
      const v = positions[i + d] as number;
      if (v < (min[d] as number)) min[d] = v;
      if (v > (max[d] as number)) max[d] = v;
    }
  }
  return { min, max };
}

/** procgen MeshData → engine MeshData (one part per material group). */
export function convertProcgenMesh(m: PgMesh): MeshData {
  const parts: MeshPart[] = [];
  for (const g of m.groups) {
    const def = m.materials[g.material];
    if (!def || g.indexCount === 0) continue;
    const vs = g.vertexStart, vc = g.vertexCount;
    const positions = m.positions.slice(vs * 3, (vs + vc) * 3);
    const normals = m.normals.slice(vs * 3, (vs + vc) * 3);
    const colors = m.colours.slice(vs * 4, (vs + vc) * 4);
    const src = m.indices.subarray(g.indexStart, g.indexStart + g.indexCount);
    const indices = vc < 65536 ? new Uint16Array(src.length) : new Uint32Array(src.length);
    for (let i = 0; i < src.length; i++) indices[i] = (src[i] as number) - vs;
    const part: MeshPart = {
      name: g.material,
      positions,
      normals,
      colors,
      indices,
      slot: def.slot ?? "baseColour",
      finish: finishOf(def),
      defaultColour: def.colour,
      colourSpace: "srgb",
    };
    if (def.slot === null) part.vertexColourOnly = true;
    if (def.opacity !== undefined && def.opacity < 1) part.opacity = def.opacity;
    parts.push(part);
  }
  return { parts, bounds: { min: [...m.bounds.min] as Vec3, max: [...m.bounds.max] as Vec3 } };
}

function defaultClipOf(asset: BuiltAsset, rootType: string): string | null {
  const clips = asset.animations;
  if (!clips.length) return null;
  const idle = clips.find((c) => c.name === "idle");
  if (idle) return idle.name;
  if (rootType === "vehicle") return null;
  const loop = clips.find((c) => c.loop);
  return loop ? loop.name : null;
}

export function animationSetOf(asset: BuiltAsset): AnimationSet | undefined {
  if (!asset.animations.length) return undefined;
  const partIds: Record<string, string> = {};
  for (const p of asset.parts) partIds[p.key] = p.entityId;
  const rootType = asset.entities[0]?.type ?? "prop";
  return {
    clips: asset.animations.map((c) => ({ name: c.name, duration: c.duration, loop: c.loop, tracks: c.tracks })),
    rest: asset.rest as AnimationSet["rest"],
    partIds,
    defaultClip: defaultClipOf(asset, rootType),
  };
}

/** Part key of a procgen part entity (`assets.prefab.params.part`). */
function partOf(req: MeshRequest): string | null {
  const p = (req.assets as { prefab?: { params?: { part?: unknown } } }).prefab?.params?.part;
  return typeof p === "string" && p ? p : null;
}

/** A root whose model is a procgen part-tree GLB (recipe + model; not a part, not an instancing batch). */
function isTreeRoot(req: MeshRequest): boolean {
  return !!req.assets.model && !!req.assets.recipe && !req.assets.instancing && !partOf(req);
}

/**
 * A group with no model of its own (the scenery root, an agent's grouping node): a container, never
 * drawn. The placeholder fallback would draw a block the size of its bounds; for the scenery root
 * that is 512 x 80 x 512 m around the whole island, invisible from inside (back faces) but drawn
 * into the sun's shadow map, which shadowed all ground within the shadow distance (a dark band
 * around the player with a straight far edge).
 */
function isBareGroup(req: MeshRequest): boolean {
  return req.entityType === "group" && !req.assets.model && !req.assets.prefab && !req.assets.instancing;
}

/** MeshProvider over a RecipeStore, with a fallback for everything else. */
export class ProcgenMeshProvider implements MeshProvider {
  private readonly converted = new Map<string, MeshData>();
  /** Counters for diagnostics and tests. */
  readonly stats = { resolved: 0, converted: 0, released: 0, fallbacks: 0 };

  constructor(
    readonly store: RecipeStore,
    private readonly fallback: MeshProvider,
  ) {}

  private meshKeyOf(ref: EntityRef): string | null {
    if (ref.key.startsWith("batch-")) {
      const b = ref.asset.instances.find((i) => `batch-${i.batch}` === ref.key);
      return b ? b.mesh : null;
    }
    return ref.asset.meshes[ref.key] ? ref.key : null;
  }

  keyFor(req: MeshRequest): string {
    // An instancing batch entity draws nothing itself: InstanceView draws its instances. (Drawing its
    // prototype model at the batch transform, or a bounds-sized placeholder, is what put a lone slab
    // labelled "plant (5)" at the middle of networked worlds.)
    if (req.assets.instancing && !req.instancePrototype) return `none:instanced:${req.entityId ?? req.name}`;
    const ref = this.store.lookup(req.entityId);
    if (ref) {
      const mk = this.meshKeyOf(ref);
      return mk ? `pg:${ref.asset.recipeHash}${ref.salt}:${mk}` : `pg-none:${ref.asset.recipeHash}${ref.salt}:${ref.key}`;
    }
    if (req.assets.model && this.store.model(req.assets.model)) return req.instancePrototype ? `proto:${req.assets.model}` : `model:${req.assets.model}${isTreeRoot(req) ? "#tree" : ""}`;
    // A model still downloading (or one that failed): nothing yet, never a bounds-sized stand-in.
    if (req.assets.model) return `model-pending:${req.assets.model}${isTreeRoot(req) ? "#tree" : ""}`;
    const part = partOf(req);
    if (part) {
      const m = this.store.modelForRecipe(req.assets.recipe);
      // A part of a model-backed prefab: its node of the root's GLB, or nothing until the GLB is here
      // (never a bounds-sized placeholder box: those swallowed players on race tracks and mounts).
      if (m) return this.store.model(m) ? `model:${m}#${part}` : `part-pending:${m}#${part}`;
    }
    if (isBareGroup(req)) return `none:group:${req.entityId ?? req.name}`;
    return this.fallback.keyFor(req);
  }

  pending(req: MeshRequest): boolean {
    if (this.store.lookup(req.entityId)) return false;
    if (req.assets.model) return !this.store.model(req.assets.model);
    const m = partOf(req) ? this.store.modelForRecipe(req.assets.recipe) : undefined;
    return !!m && !this.store.model(m);
  }

  private convert(key: string, mesh: PgMesh): MeshData {
    let d = this.converted.get(key);
    if (!d) {
      d = convertProcgenMesh(mesh);
      this.converted.set(key, d);
      this.stats.converted++;
    }
    return d;
  }

  async resolve(req: MeshRequest): Promise<ResolvedMesh> {
    this.stats.resolved++;
    if (req.assets.instancing && !req.instancePrototype) return { kind: "none", cacheKey: this.keyFor(req) };
    const ref = this.store.lookup(req.entityId);
    if (ref) {
      const cacheKey = this.keyFor(req);
      const animations = ref.key === "root" ? animationSetOf(ref.asset) : undefined;
      const mk = this.meshKeyOf(ref);
      if (!mk) return animations ? { kind: "none", cacheKey, animations } : { kind: "none", cacheKey };
      const lod0 = ref.asset.meshes[mk];
      if (!lod0) return { kind: "none", cacheKey };
      const data = this.convert(cacheKey, lod0);
      const levels = ref.asset.lods[mk] ?? [];
      const lods: { cacheKey: string; data: MeshData }[] = [];
      for (let i = 1; i < levels.length; i++) {
        const lm = levels[i] as PgMesh;
        // Skip levels that save almost nothing (castle walls are already minimal).
        if (lm.indices.length > lod0.indices.length * 0.92) continue;
        const k = `${cacheKey}#lod${i}`;
        lods.push({ cacheKey: k, data: this.convert(k, lm) });
      }
      return { kind: "mesh", cacheKey, data, ...(lods.length ? { lods } : {}), ...(animations ? { animations } : {}) };
    }
    const bytes = this.store.model(req.assets.model);
    if (bytes && req.instancePrototype) {
      // Instanced prototype from a model GLB (networked scenery / scatter batches): typed meshes.
      const cacheKey = `proto:${req.assets.model}`;
      try {
        let data = this.converted.get(cacheKey);
        const lods: { cacheKey: string; data: MeshData }[] = [];
        if (!data) {
          const d = decodePrototypeGlb(bytes);
          data = d.data;
          this.converted.set(cacheKey, data);
          d.lods.forEach((l, i) => this.converted.set(`${cacheKey}#lod${i + 1}`, l));
          this.stats.converted++;
        }
        for (let i = 1; i < 4; i++) {
          const l = this.converted.get(`${cacheKey}#lod${i}`);
          if (l) lods.push({ cacheKey: `${cacheKey}#lod${i}`, data: l });
        }
        return { kind: "mesh", cacheKey, data, ...(lods.length ? { lods } : {}) };
      } catch (err) {
        console.warn("instanced prototype could not be decoded", req.assets.model, err);
        return { kind: "none", cacheKey };
      }
    }
    if (req.assets.model && !bytes) return { kind: "none", cacheKey: this.keyFor(req) };
    if (bytes) return { kind: "glb", cacheKey: `model:${req.assets.model}`, bytes: bytes.slice(0), colourSpace: "linear", ...(isTreeRoot(req) ? { tree: true } : {}) };
    if (req.assets.model && isTreeRoot(req)) return { kind: "none", cacheKey: `model-pending:${req.assets.model}#tree` };
    const part = partOf(req);
    const m = part ? this.store.modelForRecipe(req.assets.recipe) : undefined;
    if (part && m) {
      const tree = this.store.model(m);
      // Same cacheKey as the root: one parsed GLB container shared by the root and all its parts.
      if (tree) return { kind: "glb", cacheKey: `model:${m}`, bytes: tree.slice(0), colourSpace: "linear", node: part };
      return { kind: "none", cacheKey: `part-pending:${m}#${part}` };
    }
    if (isBareGroup(req)) return { kind: "none", cacheKey: this.keyFor(req) };
    this.stats.fallbacks++;
    return this.fallback.resolve(req);
  }

  release(cacheKey: string): void {
    if (this.converted.delete(cacheKey)) this.stats.released++;
    for (const k of [...this.converted.keys()]) if (k.startsWith(`${cacheKey}#lod`)) this.converted.delete(k);
  }

  get cpuCacheSize(): number {
    return this.converted.size;
  }
}
