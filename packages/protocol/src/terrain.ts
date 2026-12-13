import { z } from "zod";
import { ContentHash, Id, JobId, OperationId, UserId } from "./ids.js";
import { RevisionNumber, Vec2XZ, Vec3 } from "./primitives.js";

export const SURFACE_TYPES = ["grass", "sand", "rock", "snow", "water", "ice", "dirt"] as const;
export const SurfaceType = z.enum(SURFACE_TYPES);
export type SurfaceType = z.infer<typeof SurfaceType>;

/**
 * Island generator recipe parameters. All optional: missing values take the generator's
 * documented defaults for `generator.version` (see @buildparty/simulation `DEFAULT_ISLAND_PARAMS`).
 * Distances in metres unless noted.
 */
export const IslandParams = z.strictObject({
  /** Island radius as a fraction of half the terrain size. */
  islandRadius: z.number().min(0.1).max(1).optional(),
  /** Width of the sandy beach band (m). */
  beachWidth: z.number().min(0).max(100).optional(),
  /** Height of the gentle plains above sea level (m). */
  plainsHeight: z.number().min(0.5).max(50).optional(),
  /** Hill peak height above sea level (m). */
  hillHeight: z.number().min(0).max(200).optional(),
  /** Hill footprint radius (m). */
  hillRadius: z.number().min(5).max(500).optional(),
  /** Lake basin radius (m); 0 disables the lake. */
  lakeRadius: z.number().min(0).max(300).optional(),
  /** Lake depth below the lake surface (m). */
  lakeDepth: z.number().min(0).max(50).optional(),
  /** Seabed depth below sea level (m). */
  seabedDepth: z.number().min(1).max(200).optional(),
  /** Amplitude of rolling noise on the plains (m). */
  roughness: z.number().min(0).max(20).optional(),
  /** Feature size of the rolling noise (m). */
  noiseScale: z.number().min(4).max(1000).optional(),
  octaves: z.number().int().min(1).max(8).optional(),
  /** Floating-island variant: altitude of the plateau and depth of the void below (m). */
  floatAltitude: z.number().min(0).max(500).optional(),
});
export type IslandParams = z.infer<typeof IslandParams>;

export const TerrainGenerator = z.strictObject({
  kind: z.enum(["island", "flat", "floatingIsland"]),
  /** Generator algorithm version; bump when output for the same params would change. */
  version: z.literal(1),
  params: IslandParams,
});
export type TerrainGenerator = z.infer<typeof TerrainGenerator>;

/**
 * Heightfield description. The grid is square, centred on the world origin, covering
 * x, z in [-sizeMetres/2, +sizeMetres/2] with `resolution` samples per side
 * (sample (i, j) sits at x = -size/2 + i * size/(resolution-1), z likewise; index = j * resolution + i).
 */
export const TerrainDescriptor = z.strictObject({
  schemaVersion: z.literal(1),
  sizeMetres: z.number().min(16).max(4096),
  resolution: z.number().int().min(2).max(2049),
  /** Unsigned 32-bit seed. */
  seed: z.number().int().min(0).max(0xffffffff),
  generator: TerrainGenerator,
  /** Hash of the baked, encoded height grid (generator output + all edits), if baked. */
  baked: ContentHash.nullable(),
  seaLevel: z.number().min(-1000).max(1000),
});
export type TerrainDescriptor = z.infer<typeof TerrainDescriptor>;

export const TerrainRegion = z.discriminatedUnion("shape", [
  z.strictObject({ shape: z.literal("circle"), centre: Vec2XZ, radius: z.number().gt(0).max(1000) }),
  /** Simple polygon on the XZ plane (winding irrelevant), 3..64 vertices. */
  z.strictObject({ shape: z.literal("polygon"), points: z.array(Vec2XZ).min(3).max(64) }),
]);
export type TerrainRegion = z.infer<typeof TerrainRegion>;

const Falloff = z.number().min(0).max(500);

/**
 * Region edit. `falloff` is the width (m) of the soft edge, measured inward from the region
 * boundary: weight is 1 deeper than `falloff` inside the region and eases to 0 at the boundary.
 */
export const TerrainEdit = z.discriminatedUnion("kind", [
  /** Raise by `strength` metres at full weight. */
  z.strictObject({ kind: z.literal("raise"), region: TerrainRegion, strength: z.number().gt(0).max(100), falloff: Falloff }),
  /** Lower by `strength` metres at full weight. */
  z.strictObject({ kind: z.literal("lower"), region: TerrainRegion, strength: z.number().gt(0).max(100), falloff: Falloff }),
  /**
   * Blend towards `targetHeight` (or, if omitted, the mean height of the region's full-weight core)
   * by `strength` in (0, 1].
   */
  z.strictObject({
    kind: z.literal("flatten"),
    region: TerrainRegion,
    strength: z.number().gt(0).max(1),
    falloff: Falloff,
    targetHeight: z.number().min(-1000).max(1000).optional(),
  }),
  /** Blend towards the 3x3 neighbourhood mean by `strength` in (0, 1]. */
  z.strictObject({ kind: z.literal("smooth"), region: TerrainRegion, strength: z.number().gt(0).max(1), falloff: Falloff }),
  /** Paint a surface type where weight >= 0.5. */
  z.strictObject({ kind: z.literal("paint"), region: TerrainRegion, surface: SurfaceType, falloff: Falloff }),
  /**
   * Graded ramp (an inclined flatten): inside `region`, blend towards the height of the straight
   * grade line from `from` to `to` (each `[x, y, z]`, y = surface height at that end) by
   * `strength` in (0, 1] x region weight. A point's target is the line height at its projection
   * onto from->to, clamped to the ends (before `from`: from.y, past `to`: to.y), so the ramp's
   * running grade is |to.y - from.y| / horizontal distance. `region` is the full area of effect
   * (typically the ramp rectangle widened by `falloff` on every side); `falloff` softens its edge
   * as for the other kinds. Use {@link rampRegion} to build the usual rectangle.
   */
  z.strictObject({
    kind: z.literal("ramp"),
    region: TerrainRegion,
    from: Vec3,
    to: Vec3,
    strength: z.number().gt(0).max(1),
    falloff: Falloff,
  }),
]);
export type TerrainEdit = z.infer<typeof TerrainEdit>;

/** An applied terrain edit in the world's ordered edit list (replayed on top of the generator output). */
export const TerrainEditRecord = z.strictObject({
  editId: Id,
  /** Ordering key; edits replay in ascending `seq`. */
  seq: z.number().int().min(0),
  revision: RevisionNumber,
  operationId: OperationId,
  author: z.strictObject({ userId: UserId, via: z.enum(["manual", "agent"]), jobId: JobId.optional() }),
  edit: TerrainEdit,
});
export type TerrainEditRecord = z.infer<typeof TerrainEditRecord>;

/** XZ bounding rectangle of a region `[minX, minZ, maxX, maxZ]`. */
export function terrainRegionBounds(region: TerrainRegion): [number, number, number, number] {
  if (region.shape === "circle") {
    const [x, z] = region.centre;
    return [x - region.radius, z - region.radius, x + region.radius, z + region.radius];
  }
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of region.points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return [minX, minZ, maxX, maxZ];
}

/**
 * Rectangle region for a `ramp` edit: the strip of half-width `width / 2 + falloff` around the
 * from->to centre line (XZ), extended by `falloff + extendStart` before `from` and by `falloff`
 * past `to`. The full-weight core is then exactly `width` wide and covers from..to. Corners in
 * order (a simple polygon); only + - * / and sqrt are used, so results are reproducible.
 */
export function rampRegion(from: readonly number[], to: readonly number[], width: number, falloff: number, extendStart = 0): TerrainRegion {
  const fx = from[0]!, fz = from[from.length === 3 ? 2 : 1]!;
  const tx = to[0]!, tz = to[to.length === 3 ? 2 : 1]!;
  const dx = tx - fx, dz = tz - fz;
  const len = Math.sqrt(dx * dx + dz * dz) || 1;
  const ux = dx / len, uz = dz / len;
  const hw = width / 2 + falloff;
  const a = falloff + extendStart, c = falloff;
  const sx = -uz * hw, sz = ux * hw;
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  const p = (x: number, z: number): [number, number] => [r(x), r(z)];
  return {
    shape: "polygon",
    points: [p(fx - ux * a + sx, fz - uz * a + sz), p(tx + ux * c + sx, tz + uz * c + sz), p(tx + ux * c - sx, tz + uz * c - sz), p(fx - ux * a - sx, fz - uz * a - sz)],
  };
}

export const DEFAULT_TERRAIN: TerrainDescriptor = {
  schemaVersion: 1,
  sizeMetres: 512,
  resolution: 257,
  seed: 1,
  generator: { kind: "island", version: 1, params: {} },
  baked: null,
  seaLevel: 0,
};
