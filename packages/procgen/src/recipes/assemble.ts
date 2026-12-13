/**
 * Turns a recipe's {@link AssetSpec} (part tree + mesh closures) into a {@link BuiltAsset}: stable
 * ids, protocol-conformant entities, LOD meshes, instance batches, collision proxies, stats and
 * budget enforcement.
 */
import { type Anchors, type Collision, DEFAULT_LIMITS, DEFAULT_MATERIAL, type EntityContent, EntityContent as EntitySchema, type Material } from "@buildparty/protocol";
import { derive } from "@buildparty/simulation";
import { BudgetExceededError, InvalidMeshError, ProcgenError } from "../errors.js";
import { MeshBuilder } from "../mesh/builder.js";
import { type Mat, Q_IDENTITY, fromTRS, type Q } from "../mesh/matrix.js";
import { meshStats, transformBounds, unionBounds, validateMesh } from "../mesh/ops.js";
import { type Bounds, type MeshData, type V3, emptyBounds, isEmptyBounds } from "../mesh/types.js";
import { contentHashOfJsonSync, contentHashSync } from "../util/sha256.js";
import { AnimationClip as AnimationClipSchema } from "./animation.js";
import { NO_COLLISION, childId, round3, tag } from "./common.js";
import type { AssetSpec, AssetStats, BuildContext, BuiltAsset, CollisionMesh, InstanceBatch, PartInfo, PartSpec } from "./types.js";

/**
 * Detail factor per candidate LOD level (`MeshBuilder.detail`; the level index is `MeshBuilder.lod`).
 * A built asset keeps only the levels that are genuinely coarser than the previous kept level
 * (strictly fewer triangles over all its meshes), so `BuiltAsset.lods[key]` and
 * `stats.lodTriangles` have 1..3 entries and never contain duplicate levels.
 */
export const LOD_DETAILS = [1, 0.5, 0.25] as const;

/** Mesh of `key` at LOD `lod`, clamped to the coarsest level the asset actually has. */
export function lodMesh(built: Pick<BuiltAsset, "lods" | "meshes">, key: string, lod: number): MeshData | undefined {
  const levels = built.lods[key];
  if (levels && levels.length) return levels[Math.max(0, Math.min(lod, levels.length - 1))];
  return built.meshes[key];
}

export type BudgetClass = AssetStats["budgetClass"];
/** Spec 10.5 design budgets (triangles). Protocol limits are the hard cap. */
export const DESIGN_BUDGETS: Readonly<Record<BudgetClass, number>> = { prop: 500, character: 600, building: 3000, landmark: 12000, terrain: 20000 };

interface Normalised {
  kind: string;
  version: number;
  seed: number;
  params: Record<string, unknown>;
}

function buildMesh(seed: number, key: string, fn: (b: MeshBuilder) => void, detail: number, gradient: PartSpec["gradient"], level = 0): MeshData {
  const b = new MeshBuilder(derive(seed, `part:${key}`));
  b.detail = detail;
  b.lod = level;
  fn(b);
  return b.build(gradient === undefined ? {} : { gradient });
}

function roundBounds(b: Bounds): Bounds {
  const lo = (v: number) => Math.floor(v * 1e4) / 1e4;
  const hi = (v: number) => Math.ceil(v * 1e4) / 1e4;
  const fix = (v: number) => (Object.is(v, -0) ? 0 : v);
  return { min: b.min.map((v) => fix(lo(v))) as V3, max: b.max.map((v) => fix(hi(v))) as V3 };
}

function autoCollision(b: Bounds, mode: Collision["mode"]): Collision {
  const he = round3([(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2]);
  const c = round3([(b.max[0] + b.min[0]) / 2, (b.max[1] + b.min[1]) / 2, (b.max[2] + b.min[2]) / 2]);
  return { shape: { kind: "box", halfExtents: he.map((v) => Math.max(v, 0.01)) as V3, centre: c }, mode, friction: 0.6 };
}

function materialFromMesh(m: MeshData | undefined, override: Partial<Material> | undefined): Material {
  const mat: Material = { ...DEFAULT_MATERIAL };
  let first = true;
  if (m) {
    for (const g of m.groups) {
      const def = m.materials[g.material]!;
      if (first) {
        mat.baseColour = def.colour;
        mat.roughness = def.roughness;
        mat.metalness = def.metalness;
        first = false;
      }
      if (def.slot && def.slot !== "baseColour" && !(def.slot in mat)) (mat as Record<string, unknown>)[def.slot] = def.colour;
      if (def.slot === "baseColour") mat.baseColour = def.colour;
    }
  }
  return { ...mat, ...(override ?? {}) };
}

/** `BPCM` v1 collision mesh encoding: magic, version, vertex count, index count, f32 xyz, u32 indices. */
export function encodeCollisionMesh(positions: Float32Array, indices: Uint32Array): Uint8Array {
  const out = new Uint8Array(16 + positions.byteLength + indices.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x4d435042, true); // "BPCM"
  dv.setUint32(4, 1, true);
  dv.setUint32(8, positions.length / 3, true);
  dv.setUint32(12, indices.length, true);
  for (let i = 0; i < positions.length; i++) dv.setFloat32(16 + i * 4, positions[i]!, true);
  const o = 16 + positions.byteLength;
  for (let i = 0; i < indices.length; i++) dv.setUint32(o + i * 4, indices[i]!, true);
  return out;
}

export function makeCollisionMesh(positions: readonly number[], indices: readonly number[]): CollisionMesh {
  const p = new Float32Array(positions);
  const i = new Uint32Array(indices);
  const bytes = encodeCollisionMesh(p, i);
  return { hash: contentHashSync(bytes), positions: p, indices: i, bytes };
}

export function assemble(recipe: Normalised, spec: AssetSpec, ctx: BuildContext, budgetClass: BudgetClass): BuiltAsset {
  const limits = ctx.limits ?? DEFAULT_LIMITS;
  const rootId = ctx.rootId ?? `${recipe.kind}_${(recipe.seed >>> 0).toString(16).padStart(8, "0")}`;
  const recipeHash = contentHashOfJsonSync(recipe);
  const wantLods = ctx.lods ?? true;

  // Instance batches become parts with an instancing ref.
  const instanceParts: PartSpec[] = (spec.instances ?? []).map((ib) => ({
    key: `batch-${ib.batch}`,
    name: `${ib.batch} (${ib.items.length})`,
    type: "vegetation",
    tags: ["instanced", tag(ib.batch)],
    collision: "none",
    instancing: ib.batch,
  }));

  const all: PartSpec[] = [{ ...spec.root, key: "root" }, ...spec.parts, ...instanceParts];
  const byKey = new Map<string, PartSpec>();
  for (const p of all) {
    if (byKey.has(p.key)) throw new ProcgenError("duplicatePart", `duplicate part key '${p.key}'`);
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(p.key)) throw new ProcgenError("badPartKey", `bad part key '${p.key}'`);
    byKey.set(p.key, p);
  }
  const parentOf = (p: PartSpec): string | null => (p.key === "root" ? null : (p.parent ?? "root"));
  for (const p of all) {
    const par = parentOf(p);
    if (par !== null && !byKey.has(par)) throw new ProcgenError("missingParent", `part '${p.key}' has unknown parent '${par}'`);
  }
  // Order parents before children (stable).
  const ordered: PartSpec[] = [];
  const placed = new Set<string>();
  const depthOf = new Map<string, number>();
  const visit = (p: PartSpec, stack: Set<string>): void => {
    if (placed.has(p.key)) return;
    if (stack.has(p.key)) throw new ProcgenError("cycle", `part cycle at '${p.key}'`);
    stack.add(p.key);
    const par = parentOf(p);
    if (par !== null) visit(byKey.get(par)!, stack);
    depthOf.set(p.key, par === null ? 1 : depthOf.get(par)! + 1);
    placed.add(p.key);
    ordered.push(p);
  };
  for (const p of all) visit(p, new Set());
  const maxDepth = Math.max(...depthOf.values()) + (ctx.parent ? 1 : 0);
  if (maxDepth > limits.maxHierarchyDepth) throw new BudgetExceededError("hierarchyDepth", maxDepth, limits.maxHierarchyDepth);

  // Meshes
  const meshes: Record<string, MeshData> = {};
  const lods: Record<string, MeshData[]> = {};
  const details: readonly number[] = wantLods ? LOD_DETAILS : [1];
  const buildLevels = (key: string, fn: (b: MeshBuilder) => void, gradient: PartSpec["gradient"]): MeshData[] => details.map((d, i) => buildMesh(recipe.seed, key, fn, d, gradient, i));
  for (const p of ordered) {
    if (!p.mesh) continue;
    const levels = buildLevels(p.key, p.mesh, p.gradient);
    const issues = validateMesh(levels[0]!);
    if (issues.length) throw new InvalidMeshError(p.key, issues.map((i) => i.message).join("; "));
    if (levels[0]!.indices.length === 0) continue;
    meshes[p.key] = levels[0]!;
    lods[p.key] = levels;
  }
  const instances: InstanceBatch[] = [];
  for (const ib of spec.instances ?? []) {
    if (ib.items.length > limits.maxInstancesPerBatch) throw new BudgetExceededError("instancesPerBatch", ib.items.length, limits.maxInstancesPerBatch, ib.batch);
    const key = ib.mesh;
    if (!meshes[key]) {
      const levels = buildLevels(key, ib.build, ib.gradient);
      meshes[key] = levels[0]!;
      lods[key] = levels;
    }
    const transforms = new Float32Array(ib.items.length * 8);
    const tints = new Uint8Array(ib.items.length * 3);
    ib.items.forEach((it, i) => {
      transforms.set([...it.position, ...it.rotation, it.scale], i * 8);
      const t = it.tint ?? [1, 1, 1];
      tints.set(t.map((v) => Math.max(0, Math.min(255, Math.round(v * 255)))), i * 3);
    });
    instances.push({ batch: ib.batch, mesh: key, transforms, tints, count: ib.items.length });
  }
  for (const [k, fn] of Object.entries(spec.extraMeshes ?? {})) {
    const levels = buildLevels(k, fn, undefined);
    meshes[k] = levels[0]!;
    lods[k] = levels;
  }
  // Collapse duplicate LOD levels: keep a level only when it is strictly coarser (fewer triangles
  // over every mesh of the asset) than the last kept level. Assets whose recipes cannot simplify
  // further ship fewer levels instead of byte-identical copies.
  let levelCount = details.length;
  if (details.length > 1) {
    const total = (i: number): number => Object.values(lods).reduce((n, l) => n + l[i]!.indices.length / 3, 0);
    const keep = [0];
    for (let i = 1; i < details.length; i++) if (total(i) < total(keep[keep.length - 1]!)) keep.push(i);
    if (keep.length < details.length) for (const k of Object.keys(lods)) lods[k] = keep.map((i) => lods[k]![i]!);
    levelCount = keep.length;
  }

  // Bounds bottom-up
  const local: Record<string, Mat> = {};
  const rest: BuiltAsset["rest"] = {};
  for (const p of ordered) {
    const t = p.key === "root" ? (ctx.position ?? [0, 0, 0]) : (p.position ?? [0, 0, 0]);
    const r = p.key === "root" ? (ctx.rotation ?? Q_IDENTITY) : (p.rotation ?? Q_IDENTITY);
    const s = p.key === "root" ? ([1, 1, 1] as V3) : (p.scale ?? [1, 1, 1]);
    local[p.key] = fromTRS(t, r, s);
    rest[p.key] = { translation: round3(t as V3), rotation: [...r] as Q, scale: [...s] as V3 };
  }
  const own: Record<string, Bounds> = {};
  const sub: Record<string, Bounds> = {};
  for (const p of [...ordered].reverse()) {
    let b = p.bounds ?? (meshes[p.key] ? meshes[p.key]!.bounds : emptyBounds());
    if (p.instancing) {
      const ib = instances.find((i) => i.batch === p.instancing);
      const mb = ib ? meshes[ib.mesh]!.bounds : null;
      if (ib && mb) {
        for (let i = 0; i < ib.count; i++) {
          const o = i * 8;
          const tr = fromTRS([ib.transforms[o]!, ib.transforms[o + 1]!, ib.transforms[o + 2]!], [ib.transforms[o + 3]!, ib.transforms[o + 4]!, ib.transforms[o + 5]!, ib.transforms[o + 6]!], [ib.transforms[o + 7]!, ib.transforms[o + 7]!, ib.transforms[o + 7]!]);
          b = unionBounds(b, transformBounds(mb, tr));
        }
      }
    }
    own[p.key] = b;
    let u = b;
    for (const c of ordered) {
      if (parentOf(c) === p.key && sub[c.key] && !isEmptyBounds(sub[c.key]!)) u = unionBounds(u, transformBounds(sub[c.key]!, local[c.key]!));
    }
    sub[p.key] = u;
  }

  const collisionMeshes: Record<string, CollisionMesh> = {};
  const collisionByKey: Record<string, CollisionMesh> = {};
  for (const [k, cm] of Object.entries(spec.collisionMeshes ?? {})) {
    const m = makeCollisionMesh(cm.positions, cm.indices);
    collisionMeshes[m.hash] = m;
    collisionByKey[k] = m;
  }

  const entities: EntityContent[] = [];
  const parts: PartInfo[] = [];
  for (const p of ordered) {
    const id = p.key === "root" ? rootId : childId(rootId, p.key);
    const par = parentOf(p);
    let bounds = p.key === "root" || !meshes[p.key] ? sub[p.key]! : own[p.key]!;
    if (isEmptyBounds(bounds)) bounds = { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] };
    bounds = roundBounds(bounds);
    let collision: Collision;
    const c = p.collision ?? (meshes[p.key] ? "auto" : "none");
    if (c === "none") collision = NO_COLLISION;
    else if (c === "auto") collision = autoCollision(bounds, "solid");
    else if (c === "trigger") collision = autoCollision(bounds, "trigger");
    else collision = c;
    if (collision.shape.kind === "meshProxy" && collision.shape.mesh.startsWith("key:")) {
      const cm = collisionByKey[collision.shape.mesh.slice(4)];
      if (!cm) throw new ProcgenError("missingCollisionMesh", `part '${p.key}' references unknown collision mesh`);
      collision = { ...collision, shape: { kind: "meshProxy", mesh: cm.hash } };
    }
    const anchors: Anchors = {};
    for (const [k, a] of Object.entries(p.anchors ?? {})) anchors[k] = { position: round3(a.position as V3), ...(a.rotation ? { rotation: a.rotation } : {}) };
    const t = rest[p.key]!;
    const tags = [...new Set((p.tags ?? []).map(tag))].slice(0, 16);
    const e: EntityContent = {
      id,
      parent: p.key === "root" ? (ctx.parent ?? null) : par === "root" ? rootId : childId(rootId, par!),
      group: null,
      type: p.type,
      name: p.name.slice(0, 80),
      transform: { position: t.translation, rotation: t.rotation, scale: t.scale },
      bounds,
      tags,
      material: materialFromMesh(meshes[p.key], p.material),
      assets:
        p.key === "root"
          ? { recipe: recipeHash }
          : { recipe: recipeHash, prefab: { id: recipe.kind, params: { part: p.key } }, ...(p.instancing ? { instancing: { batch: p.instancing } } : {}) },
      collision,
      behaviours: p.behaviours ?? [],
      anchors,
    };
    const parsed = EntitySchema.safeParse(e);
    if (!parsed.success) throw new ProcgenError("invalidEntity", `part '${p.key}' does not conform to EntityContent: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    entities.push(parsed.data);
    parts.push({
      key: p.key,
      entityId: id,
      name: e.name,
      parent: par,
      mesh: meshes[p.key] ? p.key : null,
      triangles: meshes[p.key] ? meshes[p.key]!.indices.length / 3 : 0,
      lodTriangles: (lods[p.key] ?? []).map((m) => m.indices.length / 3),
    });
  }
  if (entities.length > limits.maxEntitiesPerWorld) throw new BudgetExceededError("entities", entities.length, limits.maxEntitiesPerWorld);

  // Stats
  let triangles = 0;
  let vertices = 0;
  let bytes = 0;
  // One entry per kept LOD level (without LODs: [LOD0, 0, 0], as before).
  const lodTriangles: number[] = new Array<number>(wantLods ? levelCount : 3).fill(0);
  for (const [k, m] of Object.entries(meshes)) {
    const s = meshStats(m);
    triangles += s.triangles;
    vertices += s.vertices;
    bytes += s.bytes;
    (lods[k] ?? [m]).forEach((l, i) => (lodTriangles[i] = (lodTriangles[i] ?? 0) + l.indices.length / 3));
  }
  if (triangles > limits.maxTrianglesPerAsset) throw new BudgetExceededError("trianglesPerAsset", triangles, limits.maxTrianglesPerAsset, recipe.kind);
  let instanceTris = 0;
  for (const ib of instances) instanceTris += (meshes[ib.mesh]!.indices.length / 3) * ib.count;
  if (instanceTris > limits.maxTrianglesPerScene) throw new BudgetExceededError("trianglesPerAsset", instanceTris, limits.maxTrianglesPerScene, "instanced scene triangles");
  const rootBounds = roundBounds(isEmptyBounds(sub["root"]!) ? { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] } : sub["root"]!);
  const ext = limits.worldExtent;
  const span = [0, 1, 2].map((k) => rootBounds.max[k]! - rootBounds.min[k]!);
  const maxSpan = Math.max(...[0, 1, 2].map((k) => ext.max[k]! - ext.min[k]!));
  if (Math.max(...span) > maxSpan) throw new BudgetExceededError("worldExtent", Math.max(...span), maxSpan);

  const animations = (spec.animations ?? []).map((a) => {
    const r = AnimationClipSchema.safeParse(a);
    if (!r.success) throw new ProcgenError("invalidAnimation", `animation '${a.name}': ${r.error.issues[0]?.message}`);
    for (const tr of a.tracks) if (!byKey.has(tr.part)) throw new ProcgenError("invalidAnimation", `animation '${a.name}' targets unknown part '${tr.part}'`);
    return a;
  });

  return {
    recipe,
    recipeHash,
    rootId,
    entities,
    meshes,
    lods,
    parts,
    instances,
    animations,
    collisionMeshes,
    rest,
    extras: spec.extras ?? {},
    stats: {
      triangles,
      vertices,
      bytes,
      entities: entities.length,
      parts: parts.length,
      instances: instances.reduce((n, i) => n + i.count, 0),
      lodTriangles,
      bounds: rootBounds,
      budgetClass,
      withinDesignBudget: triangles <= DESIGN_BUDGETS[budgetClass],
    },
  };
}
