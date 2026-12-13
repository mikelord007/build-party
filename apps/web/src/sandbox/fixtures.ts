/**
 * Sandbox fixture world: a castle (keep with east/west towers and walls as children) on the
 * hilltop, a small village, a GLB-path statue, a spawn pad and instanced forests and rocks at the
 * terrain landmarks. Purely local test content for the single-player sandbox.
 */
import type { EntityContent, EntityType, Material } from "@buildparty/protocol";
import { type GeneratedTerrain, footprintHeightRange, heightAt, isInsideTerrain, scatterPoints, slopeTanAt } from "@buildparty/simulation";
import type { InstanceBatch, Vec3 } from "../engine/sources";
import { DEFAULT_ALBEDOS as A } from "../engine/palette";

export interface FixtureSpec {
  id: string;
  name: string;
  type: EntityType;
  parent?: string | null;
  group?: string | null;
  position: Vec3;
  yawDeg?: number;
  scale?: number;
  size: Vec3;
  tags?: string[];
  material: Partial<Material> & { baseColour: string };
}

export function yawQuat(deg: number): [number, number, number, number] {
  const h = (deg * Math.PI) / 360;
  return [0, Math.sin(h), 0, Math.cos(h)];
}

export function content(s: FixtureSpec): EntityContent {
  const [w, h, d] = s.size;
  return {
    id: s.id,
    parent: s.parent ?? null,
    group: s.group ?? null,
    type: s.type,
    name: s.name,
    transform: { position: s.position, rotation: yawQuat(s.yawDeg ?? 0), scale: [s.scale ?? 1, s.scale ?? 1, s.scale ?? 1] },
    bounds: { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] },
    tags: s.tags ?? [],
    material: { roughness: 0.85, metalness: 0, opacity: 1, ...s.material },
    assets: {},
    collision: { shape: { kind: "box" }, mode: "solid", friction: 0.8 },
    behaviours: [],
    anchors: {},
  } as EntityContent;
}

function groundAt(t: GeneratedTerrain, x: number, z: number, halfX = 1, halfZ = 1): number {
  const hf = t.heightfield;
  if (!isInsideTerrain(hf, x, z)) return hf.seaLevel;
  return footprintHeightRange(hf, [x, z], halfX, halfZ).min;
}

/** Column-major TRS with yaw only and uniform scale. */
export function yawScaleMatrix(x: number, y: number, z: number, yawDeg: number, s: number): number[] {
  const a = (yawDeg * Math.PI) / 180;
  const c = Math.cos(a) * s, sn = Math.sin(a) * s;
  return [c, 0, -sn, 0, 0, s, 0, 0, sn, 0, c, 0, x, y, z, 1];
}

export interface Fixture {
  entities: EntityContent[];
  batches: InstanceBatch[];
}

export function buildFixture(t: GeneratedTerrain): Fixture {
  const lm = t.landmarks;
  const hf = t.heightfield;
  const out: EntityContent[] = [];
  // Castle on the hilltop. Children use keep-local coordinates.
  const [hx, , hz] = lm.hilltop;
  const keepY = groundAt(t, hx, hz, 6, 6);
  out.push(content({ id: "ent_castle", name: "Castle", type: "structure", group: "castle", position: [hx, keepY, hz], size: [10, 9, 10], tags: ["keep"], material: { baseColour: A.stone, roofColour: A.roof, trimColour: A.stoneShade } }));
  const towerAt = (id: string, name: string, lx: number, lz: number) => {
    const gy = groundAt(t, hx + lx, hz + lz, 2, 2) - keepY;
    out.push(content({ id, name, type: "structure", parent: "ent_castle", group: "castle", position: [lx, Math.min(0, gy), lz], size: [4, 13, 4], tags: ["tower"], material: { baseColour: A.stone, roofColour: A.roofAlt, trimColour: A.stoneShade } }));
  };
  towerAt("ent_east_tower", "East tower", 11, 0);
  towerAt("ent_west_tower", "West tower", -11, 0);
  out.push(content({ id: "ent_north_wall", name: "North wall", type: "structure", parent: "ent_castle", group: "castle", position: [0, Math.min(0, groundAt(t, hx, hz + 9, 9, 1) - keepY), 9], size: [18, 4, 1.2], tags: ["wall"], material: { baseColour: A.stone, trimColour: A.stoneShade } }));
  out.push(content({ id: "ent_south_wall", name: "South wall", type: "structure", parent: "ent_castle", group: "castle", position: [0, Math.min(0, groundAt(t, hx, hz - 9, 9, 1) - keepY), -9], size: [18, 4, 1.2], tags: ["wall"], material: { baseColour: A.stone, trimColour: A.stoneShade } }));

  // Village.
  const [vx, , vz] = lm.villageSite;
  const houses: [string, string, number, number, number, string][] = [
    ["ent_bakery", "Bakery", -8, 6, 160, A.roof],
    ["ent_red_house", "Red house", 8, 7, 200, A.roofAlt],
    ["ent_smithy", "Smithy", -9, -7, 20, A.roof],
    ["ent_cottage", "Cottage", 9, -6, -20, A.roofAlt],
  ];
  for (const [id, name, dx, dz, yaw, roof] of houses) {
    const x = vx + dx, z = vz + dz;
    out.push(content({ id, name, type: "structure", group: "village", position: [x, groundAt(t, x, z, 2.5, 2.5), z], yawDeg: yaw, size: [5, 5.5, 5], tags: ["house"], material: { baseColour: "#F2E2C4", roofColour: roof, doorColour: A.woodDark, windowColour: "#FFD27A" } }));
  }
  out.push(content({ id: "ent_market", name: "Market stall", type: "prop", group: "village", position: [vx + 1, groundAt(t, vx + 1, vz + 3, 1.5, 1), vz + 3], yawDeg: 180, size: [3, 2.6, 2], tags: ["stall"], material: { baseColour: A.wood, accentColour: "#FF6B4A" } }));
  out.push(content({ id: "ent_well", name: "Well", type: "prop", group: "village", position: [vx, groundAt(t, vx, vz, 1, 1), vz], size: [2, 2.4, 2], material: { baseColour: A.stone, roofColour: A.roof, trimColour: A.wood } }));
  out.push(content({ id: "ent_chest", name: "Treasure chest", type: "collectible", group: "village", position: [vx - 3, groundAt(t, vx - 3, vz - 2, 0.5, 0.5), vz - 2], yawDeg: 30, size: [1, 0.8, 0.7], tags: ["chest"], material: { baseColour: A.wood, metalColour: A.treasure } }));
  out.push(content({ id: "ent_lantern", name: "Lantern", type: "light", group: "village", position: [vx + 3, groundAt(t, vx + 3, vz - 1, 0.3, 0.3), vz - 1], size: [0.5, 2.4, 0.5], tags: ["lantern"], material: { baseColour: A.woodDark, glowColour: "#FFD27A" } }));
  // GLB path: the statue is served by the placeholder provider as GLB bytes.
  const sx = vx - 2, sz = vz + 10;
  out.push(content({ id: "ent_statue", name: "Statue", type: "prop", group: "village", position: [sx, groundAt(t, sx, sz, 1, 1), sz], yawDeg: 180, size: [1.6, 3.2, 1.6], tags: ["statue", "glb"], material: { baseColour: A.stone, accentColour: A.treasure } }));
  // Spawn pad.
  const [px, , pz] = lm.spawn;
  out.push(content({ id: "ent_spawn", name: "Spawn pad", type: "spawn", position: [px, heightAt(hf, px, pz) - 0.05, pz], size: [3, 0.3, 3], tags: ["spawn"], material: { baseColour: "#FFC94A" } }));

  // Instanced forests and rocks.
  const keepOut = [{ kind: "circle" as const, centre: [hx, hz] as [number, number], radius: 22 }, { kind: "circle" as const, centre: [vx, vz] as [number, number], radius: 20 }, { kind: "circle" as const, centre: [px, pz] as [number, number], radius: 6 }];
  const pines: number[] = [];
  const rounds: number[] = [];
  lm.forestSites.forEach((site, i) => {
    const pts = scatterPoints({
      seed: `forest-${i}`,
      area: { kind: "circle", centre: [site[0], site[2]], radius: 26 },
      minSpacing: 3.2,
      maxPoints: 70,
      itemRadius: 1,
      keepOut: keepOut as never,
      ground: { terrain: hf, maxSlopeDeg: 32, waterLevel: hf.seaLevel, minHeightAboveWater: 1.5 },
    });
    pts.forEach((p, k) => {
      const h = hash(p[0], p[2]);
      const s = 0.8 + h * 0.55;
      const arr = (i + k) % 3 === 0 ? rounds : pines;
      arr.push(...yawScaleMatrix(p[0], p[1] - 0.1, p[2], h * 360, s));
    });
  });
  const rocks: number[] = [];
  const rockPts = scatterPoints({
    seed: "rocks",
    area: { kind: "circle", centre: [0, 0], radius: 200 },
    minSpacing: 9,
    maxPoints: 90,
    itemRadius: 1,
    keepOut: keepOut as never,
    ground: { terrain: hf, waterLevel: hf.seaLevel - 2 },
  });
  for (const p of rockPts) {
    if (slopeTanAt(hf, p[0], p[2]) < 0.2 && hash(p[0], p[2]) > 0.45) continue;
    const h = hash(p[2], p[0]);
    rocks.push(...yawScaleMatrix(p[0], p[1] - 0.25, p[2], h * 360, 0.6 + h * 1.1));
  }
  const batch = (batchId: string, name: string, type: EntityType, m: number[], size: Vec3, material: Material): InstanceBatch => ({
    batchId,
    name,
    entityType: type,
    assets: {},
    material,
    bounds: { min: [-size[0] / 2, 0, -size[2] / 2], max: [size[0] / 2, size[1], size[2] / 2] },
    matrices: new Float32Array(m),
    castShadows: true,
  });
  const mat = (base: string, extra: Partial<Material> = {}): Material => ({ baseColour: base, roughness: 0.9, metalness: 0, opacity: 1, ...extra });
  const batches = [
    batch("forest-pines", "Pine", "vegetation", pines, [3, 7.5, 3], mat(A.leaf, { foliageColour: A.leaf, trunkColour: A.wood })),
    batch("forest-oaks", "Tree", "vegetation", rounds, [4, 6, 4], mat(A.leafLight, { foliageColour: A.leafLight, trunkColour: A.wood })),
    batch("rocks", "Rock", "terrainFeature", rocks, [2.2, 1.4, 2], mat(A.rock)),
  ];
  return { entities: out, batches };
}

function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}
