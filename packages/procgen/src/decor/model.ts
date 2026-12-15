/**
 * Decoration assets for one species: the instanced prototype GLB (all LOD levels in one file, colours
 * baked into vertex colours so a species draws in ONE call per tile and level), the instance
 * document of a batch, and its simple collision (vertical prisms for trunks and boulders only).
 *
 * GLB layout: scene node `lod0`; off-scene `lods` group with `lod1`, `lod2` (when coarser). Vertex
 * colours are stored as authored sRGB bytes (`extras.buildParty.decor.colourSpace = "srgb"`): the
 * instanced renderer multiplies them in directly. Emissive / transparent groups (glowing mushrooms,
 * ice) keep their own material so their finish survives.
 */
import { build } from "../recipes/registry.js";
import { DECOR_INFO, type DecorSpecies } from "../recipes/decor.js";
import { type Theme } from "../recipes/palette.js";
import { makeCollisionMesh } from "../recipes/assemble.js";
import { type GlbNode, writeGlb } from "../glb/writer.js";
import { hexToRgb } from "../util/colour.js";
import { cos as dcos, hypot as dhypot, sin as dsin } from "../util/dmath.js";
import type { MaterialDef, MeshData } from "../mesh/types.js";
import type { DecorItem } from "./plan.js";

export interface DecorModel {
  species: DecorSpecies;
  glb: Uint8Array;
  recipe: { kind: string; version: number; seed: number; params: Record<string, unknown> };
  recipeHash: `sha256:${string}`;
  /** Triangles per LOD level. */
  triangles: number[];
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

const BAKED: MaterialDef = { slot: null, colour: "#FFFFFF", roughness: 0.85, metalness: 0 };

/** Merge every plain opaque group into one vertex-coloured group (material colour x vertex colour). */
export function bakeDecorMesh(m: MeshData): MeshData {
  const keepOwn = (d: MaterialDef) => !!d.emissive || (d.opacity !== undefined && d.opacity < 1) || d.metalness > 0.5;
  const colours = new Uint8Array(m.colours);
  const plain: number[] = [];
  const own = new Map<string, number[]>();
  for (const g of m.groups) {
    const def = m.materials[g.material];
    if (!def || g.indexCount === 0) continue;
    if (keepOwn(def)) {
      const arr = own.get(g.material) ?? [];
      for (let i = g.indexStart; i < g.indexStart + g.indexCount; i++) arr.push(m.indices[i]!);
      own.set(g.material, arr);
      continue;
    }
    const [r, gg, b] = hexToRgb(def.colour);
    for (let v = g.vertexStart; v < g.vertexStart + g.vertexCount; v++) {
      colours[v * 4] = Math.round((m.colours[v * 4]! * r));
      colours[v * 4 + 1] = Math.round((m.colours[v * 4 + 1]! * gg));
      colours[v * 4 + 2] = Math.round((m.colours[v * 4 + 2]! * b));
    }
    for (let i = g.indexStart; i < g.indexStart + g.indexCount; i++) plain.push(m.indices[i]!);
  }
  // Re-pack: groups must own contiguous vertex ranges, so copy vertices per group.
  const lists: Array<[string, MaterialDef, number[]]> = [];
  if (plain.length) lists.push(["decor", BAKED, plain]);
  for (const [k, idx] of own) lists.push([k, m.materials[k]!, idx]);
  let vCount = 0;
  const remaps = lists.map(([, , idx]) => {
    const map = new Map<number, number>();
    for (const i of idx) if (!map.has(i)) map.set(i, vCount + map.size);
    vCount += map.size;
    return map;
  });
  const positions = new Float32Array(vCount * 3);
  const normals = new Float32Array(vCount * 3);
  const outColours = new Uint8Array(vCount * 4);
  const indices = new Uint32Array(lists.reduce((n, l) => n + l[2].length, 0));
  const groups: MeshData["groups"] = [];
  const materials: Record<string, MaterialDef> = {};
  let iOff = 0;
  let vOff = 0;
  lists.forEach(([name, def, idx], li) => {
    const map = remaps[li]!;
    for (const [src, dst] of map) {
      positions.set(m.positions.subarray(src * 3, src * 3 + 3), dst * 3);
      normals.set(m.normals.subarray(src * 3, src * 3 + 3), dst * 3);
      outColours.set(colours.subarray(src * 4, src * 4 + 4), dst * 4);
    }
    for (let k = 0; k < idx.length; k++) indices[iOff + k] = map.get(idx[k]!)!;
    groups.push({ material: name, vertexStart: vOff, vertexCount: map.size, indexStart: iOff, indexCount: idx.length });
    materials[name] = def;
    iOff += idx.length;
    vOff += map.size;
  });
  return { positions, normals, colours: outColours, indices, groups, materials, bounds: m.bounds };
}

/** Build one species' prototype GLB (deterministic: equal inputs give equal bytes). */
export function decorModel(species: DecorSpecies, theme: Theme): DecorModel {
  const built = build({ kind: "decor", params: { species, theme } }, { lods: true });
  const key = Object.keys(built.meshes).includes("root") ? "root" : Object.keys(built.meshes)[0]!;
  const levels = (built.lods[key]?.length ? built.lods[key]! : [built.meshes[key]!]).map(bakeDecorMesh);
  const tri = (m: MeshData) => m.indices.length / 3;
  const kept: MeshData[] = [];
  for (const l of levels) if (!kept.length || tri(l) < tri(kept[kept.length - 1]!) * 0.92) kept.push(l);
  const roots: GlbNode[] = [{ name: "lod0", mesh: kept[0]!, extras: { lod: 0 } }];
  const offScene: GlbNode[] = kept.length > 1 ? [{ name: "lods", children: kept.slice(1).map((mesh, i) => ({ name: `lod${i + 1}`, mesh, extras: { lod: i + 1 } })) }] : [];
  const b = built.stats.bounds;
  const glb = writeGlb({
    roots,
    offScene,
    colourSpace: "srgb",
    extras: { buildParty: { decor: { species, lods: kept.length, colourSpace: "srgb" }, recipe: built.recipe, recipeHash: built.recipeHash } },
  });
  return {
    species,
    glb,
    recipe: built.recipe,
    recipeHash: built.recipeHash,
    triangles: kept.map(tri),
    bounds: { min: [b.min[0], b.min[1], b.min[2]], max: [b.max[0], b.max[1], b.max[2]] },
  };
}

/** Instance document of one decoration batch (stored as an `object` blob, linked from the entity). */
export interface DecorInstanceDoc {
  schemaVersion: 1;
  kind: "instance-batch";
  batch: string;
  prototype: { kind: "decor"; species: DecorSpecies; recipeHash: string };
  model: string;
  radius: number;
  height: number;
  count: number;
  /** Render hints for the client (so it needs no species table): cast shadows, cull distance (m). */
  shadows: boolean;
  cullDistance: number | null;
  /** [x, y, z, yawDeg, scale, r, g, b] (tint multipliers, 1 = none). */
  items: DecorItem[];
}

export function decorInstanceDoc(batch: string, species: DecorSpecies, model: string, recipeHash: string, items: readonly DecorItem[]): DecorInstanceDoc {
  const info = DECOR_INFO[species];
  return { schemaVersion: 1, kind: "instance-batch", batch, prototype: { kind: "decor", species, recipeHash }, model, radius: info.radius, height: info.height, count: items.length, shadows: info.shadows, cullDistance: info.cullDistance, items: items.map((i) => [...i] as DecorItem) };
}

/** World-space AABB of a batch's instances (prototype bounds x scale). */
export function decorBatchBounds(model: Pick<DecorModel, "bounds">, items: readonly DecorItem[]): { min: [number, number, number]; max: [number, number, number] } | null {
  if (!items.length) return null;
  const b = model.bounds;
  const rad = Math.max(Math.abs(b.min[0]), Math.abs(b.max[0]), Math.abs(b.min[2]), Math.abs(b.max[2]));
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const it of items) {
    const s = it[4];
    lo[0] = Math.min(lo[0], it[0] - rad * s);
    lo[1] = Math.min(lo[1], it[1] + b.min[1] * s);
    lo[2] = Math.min(lo[2], it[2] - rad * s);
    hi[0] = Math.max(hi[0], it[0] + rad * s);
    hi[1] = Math.max(hi[1], it[1] + b.max[1] * s);
    hi[2] = Math.max(hi[2], it[2] + rad * s);
  }
  const r = (v: number) => Math.round(v * 100) / 100;
  return { min: [r(lo[0]), r(lo[1]), r(lo[2])], max: [r(hi[0]), r(hi[1]), r(hi[2])] };
}

/**
 * Simple collision of a batch: one hexagonal prism per instance (trunk or solid footprint) in world
 * space. Null when the species is walk-through. A few thousand triangles for a whole forest.
 */
export function decorCollision(species: DecorSpecies, items: readonly DecorItem[]): ReturnType<typeof makeCollisionMesh> | null {
  const c = DECOR_INFO[species].collider;
  if (!c || !items.length) return null;
  const positions: number[] = [];
  const indices: number[] = [];
  const SIDES = 6;
  for (const it of items) {
    const [x, y, z, , s] = it;
    const r = c.radius * s;
    const h = c.height * s;
    const base = positions.length / 3;
    for (let k = 0; k < SIDES; k++) {
      const a = (k / SIDES) * Math.PI * 2;
      const px = x + dcos(a) * r;
      const pz = z + dsin(a) * r;
      positions.push(px, y - 0.3, pz, px, y + h, pz);
    }
    for (let k = 0; k < SIDES; k++) {
      const a0 = base + k * 2;
      const a1 = base + ((k + 1) % SIDES) * 2;
      indices.push(a0, a1, a0 + 1, a1, a1 + 1, a0 + 1);
    }
    for (let k = 1; k < SIDES - 1; k++) {
      indices.push(base + 1, base + (k + 1) * 2 + 1, base + k * 2 + 1);
      indices.push(base, base + k * 2, base + (k + 1) * 2);
    }
  }
  return makeCollisionMesh(positions, indices);
}
