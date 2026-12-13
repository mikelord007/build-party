/**
 * Sandbox showcase world, built from `@buildparty/procgen` on the real terrain (local fixture
 * content for the offline sandbox; nothing here is AI output):
 *
 * - the hilltop is reshaped into a walkable cone with a flat plateau (terrain `flatten` edits);
 * - a classic castle (moat, gatehouse, drawbridge) on the plateau, gate facing the spawn;
 * - a procgen village at `villageSite`, a short path, a spawn pad served as a procgen GLB (model path);
 * - instanced pine/oak forests at every `forestSites` entry plus castle woods around the hill whose
 *   scatter corridor keeps the castle approach clear;
 * - a dragon (perched by the castle), a horse, a kart and three treasure chests.
 *
 * Every BuiltAsset is registered in the RecipeStore so the MeshProvider serves the exact meshes,
 * LODs, instance batches and clips that were placed, without building anything twice.
 */
import type { EntityContent, TerrainEdit } from "@buildparty/protocol";
import { type BuiltAsset, build, buildPrefab, buildToGlb, getPrefabEntry, makeCollisionMesh, prefabRecipe } from "@buildparty/procgen";
import { type GeneratedTerrain, heightAt, isInsideTerrain } from "@buildparty/simulation";
import type { InstanceBatch, Vec3 } from "../engine/sources";
import type { RecipeStore } from "../engine/procgenMeshes";

export function yawQuat(deg: number): [number, number, number, number] {
  const h = (deg * Math.PI) / 360;
  return [0, Math.sin(h), 0, Math.cos(h)];
}

/** Rotate an XZ offset by a protocol yaw (0 = +Z, 90 = +X). */
function rotXZ(x: number, z: number, yawDeg: number): [number, number] {
  const a = (yawDeg * Math.PI) / 180;
  return [x * Math.cos(a) + z * Math.sin(a), -x * Math.sin(a) + z * Math.cos(a)];
}

/** Showcase layout constants (all derived from terrain landmarks at build time). */
export const SHOWCASE = {
  /** Castle plateau height and radius; cone slope down to the surrounding land. */
  plateauHeight: 24,
  plateauRadius: 28,
  coneSlope: 0.38,
};

/**
 * Terrain edits that turn the steep hilltop into a castle plateau with walkable flanks (worst
 * slope about 36 degrees, under the 40 degree walk limit): concentric `flatten` rings whose soft
 * edges overlap into a cone, then the plateau itself.
 */
export function showcaseTerrainEdits(base: GeneratedTerrain): TerrainEdit[] {
  const [hx, , hz] = base.landmarks.hilltop;
  const { plateauHeight: H, plateauRadius: P, coneSlope: slope } = SHOWCASE;
  const F = 12, step = 4;
  const outer = P + (H - 3) / slope;
  const edits: TerrainEdit[] = [];
  for (let R = outer + F; R > P; R -= step) {
    const inner = R - F;
    const T = Math.max(3, H - slope * Math.max(0, inner - P) - slope * F * 0.5);
    edits.push({ kind: "flatten", region: { shape: "circle", centre: [hx, hz], radius: Math.round(R * 100) / 100 }, falloff: F, strength: 1, targetHeight: Math.round(T * 100) / 100 });
  }
  edits.push({ kind: "flatten", region: { shape: "circle", centre: [hx, hz], radius: P + 4 }, falloff: 4, strength: 1, targetHeight: H });
  return edits;
}

export interface ShowcaseInfo {
  castleId: string;
  gateYawDeg: number;
  /** World XZ of the castle entrance (outer end of the lowered drawbridge) and the courtyard. */
  entrance: Vec3;
  courtyard: Vec3;
  /** Approach corridor kept clear of trees: from the entrance down the hill. */
  corridor: { from: [number, number]; to: [number, number]; halfWidth: number };
  dragonPerch: Vec3;
  spawn: Vec3;
  spawnYawDeg: number;
  lake: { centre: Vec3; radius: number };
  /** Build timings (ms) per asset, for reports. */
  timings: Record<string, number>;
}

export interface Fixture {
  entities: EntityContent[];
  batches: InstanceBatch[];
  /** Collision proxy meshes (gatehouse arch etc.) by content hash, for the physics world. */
  collisionMeshes: Map<string, { vertices: Float32Array; indices: Uint32Array }>;
  info: ShowcaseInfo;
}

function ground(t: GeneratedTerrain, x: number, z: number): number {
  const hf = t.heightfield;
  return isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : hf.seaLevel;
}

/** Lowest terrain under a small footprint (so props never float). */
function groundMin(t: GeneratedTerrain, x: number, z: number, r: number): number {
  let m = Infinity;
  for (const [dx, dz] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]] as const) m = Math.min(m, ground(t, x + dx, z + dz));
  return m;
}

/** Box triangle soup (12 triangles) appended to a collision mesh. */
function pushBox(pos: number[], idx: number[], min: Vec3, max: Vec3): void {
  const b = pos.length / 3;
  for (let k = 0; k < 8; k++) pos.push(k & 1 ? max[0] : min[0], k & 2 ? max[1] : min[1], k & 4 ? max[2] : min[2]);
  const f = [0, 2, 3, 0, 3, 1, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 6, 7, 2, 7, 3, 0, 4, 6, 0, 6, 2, 1, 3, 7, 1, 7, 5];
  for (const i of f) idx.push(b + i);
}

/**
 * Gatehouse collider with a walk-through arch. procgen gives the gatehouse one solid box, which
 * would seal the courtyard; this proxy keeps the piers and the lintel and leaves the passage open
 * (request for procgen: emit an arch meshProxy for gatehouses).
 */
function gateArch(): { positions: number[]; indices: number[] } {
  const pos: number[] = [], idx: number[] = [];
  const half = 3.25, gap = 1.8, d = 2.1, h = 8.4, lintel = 4.7;
  pushBox(pos, idx, [-half, 0, -d], [-gap, h, d]);
  pushBox(pos, idx, [gap, 0, -d], [half, h, d]);
  pushBox(pos, idx, [-gap, lintel, -d], [gap, h, d]);
  return { positions: pos, indices: idx };
}

function setRoot(a: BuiltAsset, patch: Partial<EntityContent>): void {
  a.entities[0] = { ...(a.entities[0] as EntityContent), ...patch } as EntityContent;
}

/** World matrices (column-major) from procgen instance transforms (root-relative, yaw-free root). */
function instanceMatrices(transforms: Float32Array, count: number, origin: Vec3): Float32Array {
  const out = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) {
    const o = i * 8;
    const x = transforms[o] as number, y = transforms[o + 1] as number, z = transforms[o + 2] as number;
    const qx = transforms[o + 3] as number, qy = transforms[o + 4] as number, qz = transforms[o + 5] as number, qw = transforms[o + 6] as number;
    const s = transforms[o + 7] as number;
    const m = i * 16;
    out[m] = (1 - 2 * (qy * qy + qz * qz)) * s;
    out[m + 1] = 2 * (qx * qy + qz * qw) * s;
    out[m + 2] = 2 * (qx * qz - qy * qw) * s;
    out[m + 4] = 2 * (qx * qy - qz * qw) * s;
    out[m + 5] = (1 - 2 * (qx * qx + qz * qz)) * s;
    out[m + 6] = 2 * (qy * qz + qx * qw) * s;
    out[m + 8] = 2 * (qx * qz + qy * qw) * s;
    out[m + 9] = 2 * (qy * qz - qx * qw) * s;
    out[m + 10] = (1 - 2 * (qx * qx + qy * qy)) * s;
    out[m + 12] = x + origin[0];
    out[m + 13] = y + origin[1];
    out[m + 14] = z + origin[2];
    out[m + 15] = 1;
  }
  return out;
}

/**
 * Build the showcase on terrain `t` (already landscaped). `landmarks` must come from the
 * un-edited terrain: the edits move the computed hilltop, so recomputed landmarks would drift.
 */
export function buildFixture(t: GeneratedTerrain, store: RecipeStore, landmarks: GeneratedTerrain["landmarks"] = t.landmarks): Fixture {
  const lm = landmarks;
  const hf = t.heightfield;
  const timings: Record<string, number> = {};
  const entities: EntityContent[] = [];
  const batches: InstanceBatch[] = [];
  const collisionMeshes = new Map<string, { vertices: Float32Array; indices: Uint32Array }>();
  const timed = <T>(name: string, fn: () => T): T => {
    const t0 = performance.now();
    const r = fn();
    timings[name] = Math.round((performance.now() - t0) * 10) / 10;
    return r;
  };
  const add = (a: BuiltAsset, contextual = false) => {
    store.register(a, { contextual });
    for (const [hash, cm] of Object.entries(a.collisionMeshes)) collisionMeshes.set(hash, { vertices: cm.positions, indices: cm.indices });
    entities.push(...a.entities.map((e) => ({ ...e }) as EntityContent));
  };

  // --- Spawn: south of the village. The first frame looks over the village to the castle hill,
  // with the lake and the forest edge to the left (composition checked with screenshots).
  const [hx, , hz] = lm.hilltop;
  const [vx, , vz] = lm.villageSite;
  const lakeC: Vec3 = lm.lakeCentre ? [lm.lakeCentre[0], lm.lakeSurface ?? 0, lm.lakeCentre[2]] : [hx - 120, 0, hz];
  const lakeR = lm.lakeRadius ?? 20;
  const spawnXZ: [number, number] = [vx - 21, vz - 92];
  const spawn: Vec3 = [spawnXZ[0], ground(t, spawnXZ[0], spawnXZ[1]), spawnXZ[1]];
  const angTo = (p: readonly number[]) => (Math.atan2((p[0] as number) - spawn[0], (p[2] as number) - spawn[2]) * 180) / Math.PI;
  const spawnYawDeg = angTo(lm.hilltop) * 0.62 + angTo(lakeC) * 0.38;

  // --- Castle on the plateau, gate facing the spawn.
  const H = SHOWCASE.plateauHeight;
  const gateYawDeg = (Math.atan2(spawn[0] - hx, spawn[2] - hz) * 180) / Math.PI;
  const castle = timed("castle", () => buildPrefab("castle", {}, { rootId: "ent_castle", position: [hx, H, hz], rotation: yawQuat(gateYawDeg) }));
  setRoot(castle, { name: "Castle" });
  // Gatehouse: arch collider instead of a solid box.
  const arch = gateArch();
  const archMesh = makeCollisionMesh(arch.positions, arch.indices);
  collisionMeshes.set(archMesh.hash, { vertices: archMesh.positions, indices: archMesh.indices });
  castle.entities = castle.entities.map((e) => (e.id === "ent_castle-gate" ? ({ ...e, collision: { ...e.collision, shape: { kind: "meshProxy", mesh: archMesh.hash } } } as EntityContent) : e));
  add(castle);
  const anchorWorld = (local: Vec3): Vec3 => {
    const [x, z] = rotXZ(local[0], local[2], gateYawDeg);
    return [hx + x, H + local[1], hz + z];
  };
  const entrance = anchorWorld([0, 0, 24.3]);
  const courtyard = anchorWorld([0, 0, 4]);

  // --- Village.
  const village = timed("village", () => build({ kind: "village", seed: 3, params: {} }, { terrain: hf, position: [vx, ground(t, vx, vz), vz], rootId: "ent_village" }));
  add(village, true);

  // --- Path from the spawn towards the village.
  const vRel: [number, number] = [vx - spawn[0], vz - spawn[2]];
  const pathPts: [number, number][] = [0.06, 0.25, 0.45, 0.62, 0.74].map((k, i) => [vRel[0] * k + (i % 2 ? 2.5 : -1.5), vRel[1] * k]);
  const path = timed("path", () => build({ kind: "path", seed: 7, params: { points: pathPts, width: 2.4 } }, { terrain: hf, position: [spawn[0], 0, spawn[2]], rootId: "ent_path" }));
  setRoot(path, { name: "Path" });
  add(path, true);

  // --- Spawn pad: served as a procgen GLB through `assets.model` (exercises the GLB path).
  const padEntry = getPrefabEntry("spawn-pad");
  if (padEntry) {
    const pad = timed("spawn-pad", () => buildToGlb(prefabRecipe(padEntry), { rootId: "ent_spawn" }));
    store.registerModel(pad.manifest.glbHash, pad.glb.buffer.slice(pad.glb.byteOffset, pad.glb.byteOffset + pad.glb.byteLength) as ArrayBuffer);
    const root = pad.built.entities[0] as EntityContent;
    entities.push({ ...root, name: "Spawn pad", transform: { ...root.transform, position: [spawn[0], groundMin(t, spawn[0], spawn[2], 4) - 0.02, spawn[2]], rotation: yawQuat(spawnYawDeg) }, assets: { model: pad.manifest.glbHash }, collision: { shape: { kind: "box", halfExtents: [4.6, 0.2, 4.6], centre: [0, 0.15, 0] }, mode: "solid", friction: 0.8 } } as EntityContent);
  }

  // --- Dragon perched beside the castle approach (the authority flies it around the castle).
  const perchLocal = anchorWorld([9, 0, 32]);
  const dragonPerch: Vec3 = [perchLocal[0], ground(t, perchLocal[0], perchLocal[2]), perchLocal[2]];
  const dragon = timed("dragon", () => buildPrefab("dragon", {}, { rootId: "ent_dragon", position: dragonPerch, rotation: yawQuat(gateYawDeg) }));
  add(dragon);

  // --- Horse at the village edge, kart by the path, chests.
  const horseXZ: [number, number] = [vx - 16, vz - 12];
  const horse = timed("horse", () => buildPrefab("horse", {}, { rootId: "ent_horse", position: [horseXZ[0], ground(t, horseXZ[0], horseXZ[1]), horseXZ[1]], rotation: yawQuat(spawnYawDeg + 40) }));
  add(horse);
  const kartXZ: [number, number] = [spawn[0] + 7, spawn[2] - 2];
  const kart = timed("kart", () => buildPrefab("kart", {}, { rootId: "ent_kart", position: [kartXZ[0], ground(t, kartXZ[0], kartXZ[1]), kartXZ[1]], rotation: yawQuat(spawnYawDeg) }));
  add(kart);
  const chestSpots: [string, Vec3, number][] = [
    ["ent_chest_1", courtyard, gateYawDeg + 180],
    ["ent_chest_2", [vx + 3, 0, vz - 4], 30],
    ["ent_chest_3", [lakeC[0] + lakeR + 4, 0, lakeC[2]], -90],
  ];
  for (const [id, p, yaw] of chestSpots) {
    const y = id === "ent_chest_1" ? H : groundMin(t, p[0], p[2], 0.6);
    const chest = timed(id, () => buildPrefab("treasure-chest", {}, { rootId: id, position: [p[0], y, p[2]], rotation: yawQuat(yaw) }));
    add(chest);
  }

  // --- Forests: instanced scatter at every forest site, plus castle woods with a clear approach.
  const keepVillage = { kind: "circle" as const, centre: [vx, vz] as [number, number], radius: 30 };
  const keepSpawn = { kind: "circle" as const, centre: [spawn[0], spawn[2]] as [number, number], radius: 14 };
  const corridorTo = anchorWorld([0, 0, 24.3 + 60]);
  const corridor = { from: [entrance[0], entrance[2]] as [number, number], to: [corridorTo[0], corridorTo[2]] as [number, number], halfWidth: 4.5 };
  const sites: { id: string; centre: [number, number]; area: { kind: "circle"; centre: [number, number]; radius: number } | { kind: "ring"; centre: [number, number]; inner: number; outer: number }; max: number; corridor?: boolean }[] = lm.forestSites.map((s, i) => ({
    id: `ent_forest_${i + 1}`,
    centre: [s[0], s[2]],
    area: { kind: "circle", centre: [0, 0], radius: 28 },
    max: 70,
  }));
  sites.push({ id: "ent_castle_woods", centre: [hx, hz], area: { kind: "ring", centre: [0, 0], inner: SHOWCASE.plateauRadius + 7, outer: SHOWCASE.plateauRadius + 46 }, max: 140, corridor: true });
  for (const [i, site] of sites.entries()) {
    const origin: Vec3 = [site.centre[0], ground(t, site.centre[0], site.centre[1]), site.centre[1]];
    const rel = (p: [number, number]): [number, number] => [p[0] - origin[0], p[1] - origin[2]];
    const keepOut = [keepVillage, keepSpawn]
      .map((k) => ({ kind: "circle" as const, centre: rel(k.centre), radius: k.radius }))
      .filter((k) => Math.hypot(k.centre[0], k.centre[1]) < 120);
    const params = {
      area: site.area,
      items: [
        { kind: "pine", weight: i % 2 ? 3 : 2, scale: [0.85, 1.35] },
        { kind: "oak", weight: i % 2 ? 1 : 2, scale: [0.8, 1.2] },
        { kind: "bush", weight: 1, scale: [0.8, 1.2] },
      ],
      spacing: 3.6,
      maxItems: site.max,
      keepOut,
      corridors: site.corridor ? [{ from: rel(corridor.from), to: rel(corridor.to), halfWidth: corridor.halfWidth }] : [],
    };
    const forest = timed(site.id, () => build({ kind: "scatter", seed: 11 + i, params }, { terrain: hf, position: origin, rootId: site.id }));
    store.register(forest, { contextual: true });
    for (const inst of forest.instances) {
      const ent = forest.entities.find((e) => e.id === `${site.id}-batch-${inst.batch}`);
      if (!ent || inst.count === 0) continue;
      const lod0 = forest.meshes[inst.mesh];
      batches.push({
        batchId: `${site.id}-${inst.batch}`,
        entityId: ent.id,
        name: inst.batch === "pine" ? "Pine" : inst.batch === "oak" ? "Oak" : inst.batch === "bush" ? "Bush" : inst.batch,
        entityType: "vegetation",
        assets: ent.assets,
        material: ent.material,
        bounds: lod0 ? { min: [...lod0.bounds.min] as Vec3, max: [...lod0.bounds.max] as Vec3 } : ent.bounds,
        matrices: instanceMatrices(inst.transforms, inst.count, origin),
        tints: inst.tints,
        castShadows: inst.batch !== "bush",
      });
    }
  }

  const fy = (spawnYawDeg * Math.PI) / 180;
  const ps: [number, number] = [spawn[0] + Math.sin(fy) * 4, spawn[2] + Math.cos(fy) * 4];
  const playerSpawn: Vec3 = [ps[0], Math.max(ground(t, ps[0], ps[1]), groundMin(t, spawn[0], spawn[2], 4) + 0.35), ps[1]];
  return {
    entities,
    batches,
    collisionMeshes,
    info: {
      castleId: "ent_castle",
      gateYawDeg,
      entrance,
      courtyard,
      corridor,
      dragonPerch,
      // The player arrives on the front half of the pad, its arch behind the camera.
      spawn: playerSpawn,
      spawnYawDeg,
      lake: { centre: lakeC, radius: lakeR },
      timings,
    },
  };
}
