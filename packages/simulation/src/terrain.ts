/**
 * Seeded heightfield terrain: island generator, sampling, raycasts, region edits, binary encoding
 * and surface classification. Generation and edits are bit-for-bit deterministic (see rng.ts rules).
 *
 * Grid convention (matches protocol TerrainDescriptor): square, centred on the origin, covering
 * x, z in [-size/2, size/2]; sample (i, j) at x = -size/2 + i * cell, z = -size/2 + j * cell with
 * cell = size / (resolution - 1); index = j * resolution + i. Heights are metres (Y-up).
 */
import {
  type IslandParams,
  type SurfaceType,
  type TerrainDescriptor,
  type TerrainEdit,
  type TerrainEditRecord,
  type WeatherKind,
  SURFACE_TYPES,
} from "@buildparty/protocol";
import { type MutableVec3, type Vec2, type Vec3Tuple, clamp, distanceToPolygonEdge, lerp, pointInPolygon, smoothstep } from "./math.js";
import { createRng, derive, fbm2, gradientNoise2 } from "./rng.js";

export interface Heightfield {
  /** Side length in metres. */
  readonly size: number;
  /** Samples per side. */
  readonly resolution: number;
  /** resolution * resolution heights, row-major by z (index = j * resolution + i). */
  readonly heights: Float32Array;
  /** Painted surface per sample: 0 = unpainted, k = SURFACE_TYPES[k - 1]. Null when nothing is painted. */
  readonly paint: Uint8Array | null;
  readonly seaLevel: number;
}

export function cellSize(hf: Pick<Heightfield, "size" | "resolution">): number {
  return hf.size / (hf.resolution - 1);
}

/** World x/z of grid sample (i, j). */
export function samplePosition(hf: Pick<Heightfield, "size" | "resolution">, i: number, j: number): [number, number] {
  const c = cellSize(hf);
  return [-hf.size / 2 + i * c, -hf.size / 2 + j * c];
}

export function createFlatHeightfield(size: number, resolution: number, height = 0, seaLevel = 0): Heightfield {
  return { size, resolution, heights: new Float32Array(resolution * resolution).fill(height), paint: null, seaLevel };
}

// ---------------------------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------------------------

export type ResolvedIslandParams = Required<IslandParams>;

/** Generator version 1 defaults; size-relative values scale with the terrain size. */
export function resolveIslandParams(sizeMetres: number, params: IslandParams = {}): ResolvedIslandParams {
  return {
    islandRadius: params.islandRadius ?? 0.78,
    beachWidth: params.beachWidth ?? Math.max(4, sizeMetres * 0.02),
    plainsHeight: params.plainsHeight ?? 4,
    hillHeight: params.hillHeight ?? Math.max(8, sizeMetres * 0.075),
    hillRadius: params.hillRadius ?? Math.max(8, sizeMetres * 0.12),
    lakeRadius: params.lakeRadius ?? Math.max(5, sizeMetres * 0.05),
    lakeDepth: params.lakeDepth ?? 4,
    seabedDepth: params.seabedDepth ?? 12,
    roughness: params.roughness ?? 1.2,
    noiseScale: params.noiseScale ?? Math.max(8, sizeMetres * 0.14),
    octaves: params.octaves ?? 4,
    floatAltitude: params.floatAltitude ?? 60,
  };
}

/** Feature placement chosen by the generator (input to landmark computation). */
export interface TerrainFeatures {
  readonly kind: TerrainDescriptor["generator"]["kind"];
  readonly seed: number;
  readonly params: ResolvedIslandParams;
  /** Island radius in metres. */
  readonly islandRadius: number;
  readonly hillCentre: Vec2 | null;
  readonly lakeCentre: Vec2 | null;
}

export interface GeneratedTerrain {
  heightfield: Heightfield;
  features: TerrainFeatures;
  landmarks: TerrainLandmarks;
}

/** Uniform point in an annulus, trig-free (rejection sampling in the bounding square). */
function annulusPoint(rng: ReturnType<typeof createRng>, inner: number, outer: number): [number, number] {
  for (let k = 0; k < 256; k++) {
    const x = rng.range(-outer, outer);
    const z = rng.range(-outer, outer);
    const d2 = x * x + z * z;
    if (d2 >= inner * inner && d2 <= outer * outer) return [x, z];
  }
  return [outer, 0];
}

function bump(d: number, radius: number): number {
  if (radius <= 0) return 0;
  const t = d / radius;
  if (t >= 1) return 0;
  const u = 1 - t * t;
  return u * u;
}

function chooseFeatures(desc: TerrainDescriptor, p: ResolvedIslandParams): TerrainFeatures {
  const half = desc.sizeMetres / 2;
  const R = p.islandRadius * half;
  const kind = desc.generator.kind;
  if (kind === "flat") return { kind, seed: desc.seed, params: p, islandRadius: R, hillCentre: null, lakeCentre: null };
  const rng = createRng(derive(desc.seed, "island-features"));
  const hillCentre = annulusPoint(rng, 0.15 * R, 0.4 * R);
  let lakeCentre: [number, number] | null = null;
  if (p.lakeRadius > 0) {
    const minSep = p.hillRadius + p.lakeRadius * 1.6;
    const maxR = Math.max(0.25 * R, R - p.beachWidth * 2 - p.lakeRadius * 1.8);
    for (let k = 0; k < 128 && lakeCentre === null; k++) {
      const c = annulusPoint(rng, Math.min(0.15 * R, maxR * 0.5), maxR);
      const dx = c[0] - hillCentre[0];
      const dz = c[1] - hillCentre[1];
      if (dx * dx + dz * dz >= minSep * minSep) lakeCentre = c;
    }
    if (lakeCentre === null) {
      const hl = Math.sqrt(hillCentre[0] * hillCentre[0] + hillCentre[1] * hillCentre[1]) || 1;
      lakeCentre = [(-hillCentre[0] / hl) * maxR * 0.8, (-hillCentre[1] / hl) * maxR * 0.8];
    }
  }
  return { kind, seed: desc.seed, params: p, islandRadius: R, hillCentre, lakeCentre };
}

/** Lake surface level the generator aims for (actual level is measured in landmarks). */
function lakeTargetLevel(p: ResolvedIslandParams, seaLevel: number): number {
  return seaLevel + Math.max(1, p.plainsHeight - 1.5);
}

/**
 * Generate a heightfield from a protocol terrain descriptor (generator output only; apply the
 * world's edit list with {@link applyTerrainEdits}). Deterministic for (descriptor, generator version).
 */
export function generateTerrain(desc: TerrainDescriptor): GeneratedTerrain {
  const p = resolveIslandParams(desc.sizeMetres, desc.generator.params);
  const features = chooseFeatures(desc, p);
  const n = desc.resolution;
  const hf = createFlatHeightfield(desc.sizeMetres, n, 0, desc.seaLevel);
  const heights = hf.heights as Float32Array;
  const sea = desc.seaLevel;
  const R = features.islandRadius;
  const coastSeed = derive(desc.seed, "coast");
  const rollSeed = derive(desc.seed, "roll");
  const rockSeed = derive(desc.seed, "rock");
  const coastScale = Math.max(1, R * 0.45);
  const lakeLevel = lakeTargetLevel(p, sea);
  const floating = features.kind === "floatingIsland";
  const half = desc.sizeMetres / 2;

  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const [x, z] = samplePosition(hf, i, j);
      const roll = p.roughness * fbm2(gradientNoise2, rollSeed, x / p.noiseScale, z / p.noiseScale, { octaves: p.octaves });
      const plains = sea + p.plainsHeight + roll;
      let inland: number;
      if (features.kind === "flat") {
        // Distance to the square's edge band.
        inland = Math.min(half - Math.abs(x), half - Math.abs(z)) - desc.sizeMetres * 0.06;
      } else {
        const d = Math.sqrt(x * x + z * z);
        const coast = fbm2(gradientNoise2, coastSeed, x / coastScale, z / coastScale, { octaves: 3 });
        inland = R * (1 + 0.12 * coast) - d;
      }
      const beach = floating ? 0 : p.beachWidth;
      let h: number;
      if (inland >= beach) {
        h = features.kind === "flat" ? sea + p.plainsHeight : plains;
      } else if (floating) {
        // Cliff falling into the void below the island.
        h = plains + p.floatAltitude - Math.min(p.floatAltitude + 40, -inland * 4 + 2);
      } else if (inland >= 0) {
        const s = smoothstep(0, beach, inland);
        h = lerp(sea + 0.6, features.kind === "flat" ? sea + p.plainsHeight : plains, s * s);
      } else {
        const s = smoothstep(0, Math.max(beach * 2, 16), -inland);
        h = lerp(sea + 0.6, sea - p.seabedDepth, s);
      }
      const landMask = smoothstep(0, Math.max(beach, 1), inland);
      if (features.hillCentre) {
        const dx = x - features.hillCentre[0];
        const dz = z - features.hillCentre[1];
        const b = bump(Math.sqrt(dx * dx + dz * dz), p.hillRadius);
        if (b > 0) {
          const rock = fbm2(gradientNoise2, rockSeed, x / (p.hillRadius * 0.35), z / (p.hillRadius * 0.35), { octaves: 3 });
          h += (p.hillHeight + rock * p.hillHeight * 0.06 * (1 - b)) * b * landMask;
        }
      }
      if (features.lakeCentre) {
        const dx = x - features.lakeCentre[0];
        const dz = z - features.lakeCentre[1];
        const dl = Math.sqrt(dx * dx + dz * dz) / p.lakeRadius;
        if (dl < 1.7) {
          const floor = lakeLevel - p.lakeDepth * (1 - Math.min(dl, 1) * Math.min(dl, 1));
          const bankTarget = dl <= 1 ? floor : lakeLevel + 0.4;
          const w = dl <= 1 ? 1 : 1 - smoothstep(1, 1.7, dl);
          h = lerp(h, Math.min(h, bankTarget), w * landMask);
        }
      }
      if (floating && inland >= beach) h += p.floatAltitude;
      heights[j * n + i] = h;
    }
  }
  return { heightfield: hf, features, landmarks: computeLandmarks(hf, features) };
}

/** Generator output with the world's edit list replayed (in `seq` order). */
export function buildTerrain(desc: TerrainDescriptor, edits: readonly TerrainEditRecord[] = []): GeneratedTerrain {
  const g = generateTerrain(desc);
  if (edits.length === 0) return g;
  const hf = applyTerrainEdits(g.heightfield, edits);
  return { heightfield: hf, features: g.features, landmarks: computeLandmarks(hf, g.features) };
}

// ---------------------------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------------------------

function sampleAt(hf: Heightfield, i: number, j: number): number {
  const n = hf.resolution;
  const ci = i < 0 ? 0 : i > n - 1 ? n - 1 : i;
  const cj = j < 0 ? 0 : j > n - 1 ? n - 1 : j;
  return hf.heights[cj * n + ci] as number;
}

export function isInsideTerrain(hf: Heightfield, x: number, z: number): boolean {
  const half = hf.size / 2;
  return x >= -half && x <= half && z >= -half && z <= half;
}

/** Bilinear height at world (x, z); positions outside the grid are clamped to its edge. */
export function heightAt(hf: Heightfield, x: number, z: number): number {
  const c = cellSize(hf);
  const n = hf.resolution;
  const gx = clamp((x + hf.size / 2) / c, 0, n - 1);
  const gz = clamp((z + hf.size / 2) / c, 0, n - 1);
  const i = Math.min(Math.floor(gx), n - 2);
  const j = Math.min(Math.floor(gz), n - 2);
  const fx = gx - i;
  const fz = gz - j;
  const h00 = sampleAt(hf, i, j);
  const h10 = sampleAt(hf, i + 1, j);
  const h01 = sampleAt(hf, i, j + 1);
  const h11 = sampleAt(hf, i + 1, j + 1);
  const a = h00 + (h10 - h00) * fx;
  const b = h01 + (h11 - h01) * fx;
  return a + (b - a) * fz;
}

/** Height gradient (dh/dx, dh/dz) by central differences over one cell. */
export function gradientAt(hf: Heightfield, x: number, z: number): [number, number] {
  const e = cellSize(hf);
  return [(heightAt(hf, x + e, z) - heightAt(hf, x - e, z)) / (2 * e), (heightAt(hf, x, z + e) - heightAt(hf, x, z - e)) / (2 * e)];
}

/** Unit surface normal. */
export function normalAt(hf: Heightfield, x: number, z: number): MutableVec3 {
  const [gx, gz] = gradientAt(hf, x, z);
  const l = Math.sqrt(gx * gx + 1 + gz * gz);
  return [-gx / l, 1 / l, -gz / l];
}

/** Slope as rise over run (tan of the slope angle); deterministic. */
export function slopeTanAt(hf: Heightfield, x: number, z: number): number {
  const [gx, gz] = gradientAt(hf, x, z);
  return Math.sqrt(gx * gx + gz * gz);
}

/** Slope angle in degrees (0 = flat). Uses Math.atan: for queries, not for hashed generation. */
export function slopeAt(hf: Heightfield, x: number, z: number): number {
  return (Math.atan(slopeTanAt(hf, x, z)) * 180) / Math.PI;
}

export interface TerrainHit {
  point: MutableVec3;
  normal: MutableVec3;
  distance: number;
}

/**
 * Ray vs heightfield. Marches in half-cell steps and refines the crossing by bisection.
 * `dir` is normalised internally; returns null when nothing is hit within `maxDist` or the ray
 * leaves the terrain square. A ray starting below the surface hits at distance 0.
 */
export function raycastTerrain(hf: Heightfield, origin: Vec3Tuple, dir: Vec3Tuple, maxDist: number): TerrainHit | null {
  const len = Math.sqrt(dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]);
  if (len === 0) return null;
  const d: MutableVec3 = [dir[0] / len, dir[1] / len, dir[2] / len];
  const at = (t: number): MutableVec3 => [origin[0] + d[0] * t, origin[1] + d[1] * t, origin[2] + d[2] * t];
  const f = (t: number): number => {
    const p = at(t);
    return p[1] - heightAt(hf, p[0], p[2]);
  };
  const hitAt = (t: number): TerrainHit => {
    const p = at(t);
    const y = heightAt(hf, p[0], p[2]);
    return { point: [p[0], y, p[2]], normal: normalAt(hf, p[0], p[2]), distance: t };
  };
  if (isInsideTerrain(hf, origin[0], origin[2]) && f(0) <= 0) return hitAt(0);
  const step = cellSize(hf) * 0.5;
  let t0 = 0;
  let f0 = f(0);
  for (let t1 = step; t0 < maxDist; t1 += step) {
    const t = Math.min(t1, maxDist);
    const p = at(t);
    if (!isInsideTerrain(hf, p[0], p[2])) {
      // Entering from outside the square is allowed; leaving it ends the search.
      if (isInsideTerrain(hf, at(t0)[0], at(t0)[2])) return null;
      t0 = t;
      f0 = f(t);
      continue;
    }
    const f1 = f(t);
    if (f1 <= 0) {
      let lo = t0;
      let hi = t;
      if (f0 <= 0) return hitAt(t);
      for (let k = 0; k < 30; k++) {
        const mid = (lo + hi) / 2;
        if (f(mid) > 0) lo = mid;
        else hi = mid;
      }
      return hitAt(hi);
    }
    t0 = t;
    f0 = f1;
    if (t >= maxDist) break;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Region edits
// ---------------------------------------------------------------------------------------------

/** Edit weight in [0, 1] at (x, z) for a region with a soft inner edge of width `falloff`. */
export function regionWeight(region: TerrainEdit["region"], falloff: number, x: number, z: number): number {
  if (region.shape === "circle") {
    const dx = x - region.centre[0];
    const dz = z - region.centre[1];
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d >= region.radius) return d === region.radius && falloff <= 0 ? 1 : 0;
    if (falloff <= 0) return 1;
    return smoothstep(0, Math.min(falloff, region.radius), region.radius - d);
  }
  if (!pointInPolygon([x, z], region.points)) return 0;
  if (falloff <= 0) return 1;
  return smoothstep(0, falloff, distanceToPolygonEdge([x, z], region.points));
}

function regionRect(region: TerrainEdit["region"]): [number, number, number, number] {
  if (region.shape === "circle") {
    return [region.centre[0] - region.radius, region.centre[1] - region.radius, region.centre[0] + region.radius, region.centre[1] + region.radius];
  }
  let a = Infinity;
  let b = Infinity;
  let c = -Infinity;
  let d = -Infinity;
  for (const [x, z] of region.points) {
    a = Math.min(a, x);
    b = Math.min(b, z);
    c = Math.max(c, x);
    d = Math.max(d, z);
  }
  return [a, b, c, d];
}

/**
 * Height of a ramp's grade line at the projection of (x, z) onto from->to, clamped to the ends.
 * Only + - * / min max: deterministic across runtimes.
 */
export function rampHeightAt(from: readonly number[], to: readonly number[], x: number, z: number): number {
  const dx = (to[0] as number) - (from[0] as number);
  const dz = (to[2] as number) - (from[2] as number);
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - (from[0] as number)) * dx + (z - (from[2] as number)) * dz) / l2)) : 0;
  return (from[1] as number) + ((to[1] as number) - (from[1] as number)) * t;
}

/** Apply one region edit, returning a new heightfield (input untouched). Deterministic. */
export function applyTerrainEdit(hf: Heightfield, edit: TerrainEdit): Heightfield {
  const n = hf.resolution;
  const c = cellSize(hf);
  const half = hf.size / 2;
  const [x0, z0, x1, z1] = regionRect(edit.region);
  const i0 = clamp(Math.floor((x0 + half) / c), 0, n - 1);
  const i1 = clamp(Math.ceil((x1 + half) / c), 0, n - 1);
  const j0 = clamp(Math.floor((z0 + half) / c), 0, n - 1);
  const j1 = clamp(Math.ceil((z1 + half) / c), 0, n - 1);

  const weights: { idx: number; w: number; i: number; j: number }[] = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const [x, z] = samplePosition(hf, i, j);
      const w = regionWeight(edit.region, edit.falloff, x, z);
      if (w > 0) weights.push({ idx: j * n + i, w, i, j });
    }
  }

  if (edit.kind === "paint") {
    const paint = hf.paint ? hf.paint.slice() : new Uint8Array(n * n);
    const code = SURFACE_TYPES.indexOf(edit.surface) + 1;
    for (const s of weights) if (s.w >= 0.5) paint[s.idx] = code;
    return { ...hf, paint };
  }

  const src = hf.heights;
  const heights = src.slice();
  switch (edit.kind) {
    case "raise":
    case "lower": {
      const sign = edit.kind === "raise" ? 1 : -1;
      for (const s of weights) heights[s.idx] = (src[s.idx] as number) + sign * edit.strength * s.w;
      break;
    }
    case "flatten": {
      let target = edit.targetHeight;
      if (target === undefined) {
        let sum = 0;
        let wsum = 0;
        const core = weights.filter((s) => s.w >= 0.999);
        for (const s of core.length > 0 ? core : weights) {
          sum += (src[s.idx] as number) * s.w;
          wsum += s.w;
        }
        target = wsum > 0 ? sum / wsum : 0;
      }
      for (const s of weights) {
        const h = src[s.idx] as number;
        heights[s.idx] = h + (target - h) * s.w * edit.strength;
      }
      break;
    }
    case "smooth": {
      for (const s of weights) {
        let sum = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) sum += sampleAt(hf, s.i + di, s.j + dj);
        const h = src[s.idx] as number;
        heights[s.idx] = h + (sum / 9 - h) * s.w * edit.strength;
      }
      break;
    }
    case "ramp": {
      for (const s of weights) {
        const [x, z] = samplePosition(hf, s.i, s.j);
        const h = src[s.idx] as number;
        heights[s.idx] = h + (rampHeightAt(edit.from, edit.to, x, z) - h) * s.w * edit.strength;
      }
      break;
    }
  }
  return { ...hf, heights };
}

/** Replay edit records in ascending `seq` order. */
export function applyTerrainEdits(hf: Heightfield, records: readonly TerrainEditRecord[]): Heightfield {
  return [...records].sort((a, b) => a.seq - b.seq).reduce((acc, r) => applyTerrainEdit(acc, r.edit), hf);
}

// ---------------------------------------------------------------------------------------------
// Binary encoding (little-endian)
// ---------------------------------------------------------------------------------------------

/** "BPHF" */
export const HEIGHTFIELD_MAGIC = 0x46485042;
export const HEIGHTFIELD_FORMAT_VERSION = 1;
export const HEIGHTFIELD_HEADER_BYTES = 32;

/**
 * Layout: [0] u32 magic "BPHF" | [4] u16 version | [6] u16 flags (bit0 = paint layer) |
 * [8] u32 resolution | [12] f64 size | [20] f64 seaLevel | [28] u32 reserved (0) |
 * [32] f32 heights x resolution^2 | then u8 paint x resolution^2 if flagged.
 */
export function encodeHeightfield(hf: Heightfield): Uint8Array {
  const count = hf.resolution * hf.resolution;
  const bytes = new Uint8Array(HEIGHTFIELD_HEADER_BYTES + count * 4 + (hf.paint ? count : 0));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, HEIGHTFIELD_MAGIC, true);
  view.setUint16(4, HEIGHTFIELD_FORMAT_VERSION, true);
  view.setUint16(6, hf.paint ? 1 : 0, true);
  view.setUint32(8, hf.resolution, true);
  view.setFloat64(12, hf.size, true);
  view.setFloat64(20, hf.seaLevel, true);
  view.setUint32(28, 0, true);
  for (let k = 0; k < count; k++) view.setFloat32(HEIGHTFIELD_HEADER_BYTES + k * 4, hf.heights[k] as number, true);
  if (hf.paint) bytes.set(hf.paint, HEIGHTFIELD_HEADER_BYTES + count * 4);
  return bytes;
}

export class HeightfieldFormatError extends Error {
  override readonly name = "HeightfieldFormatError";
}

export function decodeHeightfield(bytes: Uint8Array): Heightfield {
  if (bytes.byteLength < HEIGHTFIELD_HEADER_BYTES) throw new HeightfieldFormatError("truncated header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== HEIGHTFIELD_MAGIC) throw new HeightfieldFormatError("bad magic");
  const version = view.getUint16(4, true);
  if (version !== HEIGHTFIELD_FORMAT_VERSION) throw new HeightfieldFormatError(`unsupported version ${version}`);
  const flags = view.getUint16(6, true);
  const resolution = view.getUint32(8, true);
  const size = view.getFloat64(12, true);
  const seaLevel = view.getFloat64(20, true);
  if (resolution < 2 || resolution > 8193 || !(size > 0)) throw new HeightfieldFormatError("bad dimensions");
  const count = resolution * resolution;
  const expected = HEIGHTFIELD_HEADER_BYTES + count * 4 + (flags & 1 ? count : 0);
  if (bytes.byteLength !== expected) throw new HeightfieldFormatError(`expected ${expected} bytes, got ${bytes.byteLength}`);
  const heights = new Float32Array(count);
  for (let k = 0; k < count; k++) heights[k] = view.getFloat32(HEIGHTFIELD_HEADER_BYTES + k * 4, true);
  const paint = flags & 1 ? bytes.slice(HEIGHTFIELD_HEADER_BYTES + count * 4) : null;
  return { size, resolution, heights, paint, seaLevel };
}

// ---------------------------------------------------------------------------------------------
// Surface classification
// ---------------------------------------------------------------------------------------------

export interface WaterBody {
  centre: Vec2;
  radius: number;
  level: number;
}

export interface SurfaceEnvironment {
  /** Global water level (defaults to the heightfield's sea level). */
  waterLevel?: number;
  weather?: { kind: WeatherKind; intensity: number };
  /** Inland water such as the lake landmark. */
  waterBodies?: readonly WaterBody[];
  /** Height above which ground is snow (default seaLevel + 45 m). */
  snowLine?: number;
}

/** Rise/run above which ground reads as rock (~45 degrees). */
export const ROCK_SLOPE_TAN = 1;

/** Surface type at (x, z): paint wins on land; water / ice below water; then rock by slope, sand near water, snow by height/weather, else grass. */
export function surfaceAt(hf: Heightfield, x: number, z: number, env: SurfaceEnvironment = {}): SurfaceType {
  const h = heightAt(hf, x, z);
  const waterLevel = env.waterLevel ?? hf.seaLevel;
  const freezing = env.weather?.kind === "snow" && env.weather.intensity >= 0.5;
  let water = h < waterLevel;
  for (const b of env.waterBodies ?? []) {
    const dx = x - b.centre[0];
    const dz = z - b.centre[1];
    if (dx * dx + dz * dz <= b.radius * b.radius && h < b.level) water = true;
  }
  if (water) return freezing ? "ice" : "water";
  if (hf.paint) {
    const n = hf.resolution;
    const c = cellSize(hf);
    const i = clamp(Math.round((x + hf.size / 2) / c), 0, n - 1);
    const j = clamp(Math.round((z + hf.size / 2) / c), 0, n - 1);
    const code = hf.paint[j * n + i] as number;
    const painted = code > 0 ? SURFACE_TYPES[code - 1] : undefined;
    if (painted) return painted;
  }
  if (slopeTanAt(hf, x, z) > ROCK_SLOPE_TAN) return "rock";
  if (h < waterLevel + 1.2) return freezing ? "snow" : "sand";
  const snowLine = env.snowLine ?? hf.seaLevel + 45;
  if (h > snowLine || (env.weather?.kind === "snow" && env.weather.intensity >= 0.3)) return "snow";
  return "grass";
}

// ---------------------------------------------------------------------------------------------
// Landmarks
// ---------------------------------------------------------------------------------------------

export interface TerrainLandmarks {
  /** Highest buildable (gentle-slope, dry) sample. */
  hilltop: MutableVec3;
  /** Deepest point of the lake basin, if any. */
  lakeCentre: MutableVec3 | null;
  /** Lake water surface height, if any (below the lowest point of its rim). */
  lakeSurface: number | null;
  /** Lake radius used for surface classification. */
  lakeRadius: number | null;
  /** Flattest sizeable dry area away from the hill and lake. */
  villageSite: MutableVec3;
  forestSites: MutableVec3[];
  /** Gentle sandy points along the shore (up to one per octant). */
  beach: MutableVec3[];
  /** Safe meeting point: dry, walkable, near the village. */
  spawn: MutableVec3;
}

/** Max rise/run for "buildable" ground (~35 degrees). */
export const BUILDABLE_SLOPE_TAN = 0.7;
/** Max rise/run for walkable ground (~30 degrees). */
export const WALKABLE_SLOPE_TAN = 0.577;
/** Max rise/run at the generated spawn meeting point (~8.5 degrees). */
export const SPAWN_SLOPE_TAN = 0.15;

function gridSlopeTan(hf: Heightfield, i: number, j: number): number {
  const c = cellSize(hf);
  const gx = (sampleAt(hf, i + 1, j) - sampleAt(hf, i - 1, j)) / (2 * c);
  const gz = (sampleAt(hf, i, j + 1) - sampleAt(hf, i, j - 1)) / (2 * c);
  return Math.sqrt(gx * gx + gz * gz);
}

/** Landmarks measured from the actual heights (call again after edits). Deterministic. */
export function computeLandmarks(hf: Heightfield, f: TerrainFeatures): TerrainLandmarks {
  const n = hf.resolution;
  const c = cellSize(hf);
  const sea = hf.seaLevel;
  const p = f.params;
  const pos = (i: number, j: number): MutableVec3 => {
    const [x, z] = samplePosition(hf, i, j);
    return [x, sampleAt(hf, i, j), z];
  };
  const dist2 = (i: number, j: number, q: Vec2 | null): number => {
    if (!q) return Infinity;
    const [x, z] = samplePosition(hf, i, j);
    return (x - q[0]) * (x - q[0]) + (z - q[1]) * (z - q[1]);
  };

  // Lake: deepest sample inside the basin; surface just below the lowest rim sample.
  let lakeCentre: MutableVec3 | null = null;
  let lakeSurface: number | null = null;
  if (f.lakeCentre && p.lakeRadius > 0) {
    let best = -1;
    let bestH = Infinity;
    let rimMin = Infinity;
    const r2 = p.lakeRadius * p.lakeRadius;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const d2 = dist2(i, j, f.lakeCentre);
        const h = hf.heights[j * n + i] as number;
        if (d2 <= r2 && h < bestH) {
          bestH = h;
          best = j * n + i;
        }
        if (d2 >= r2 * 1.1 * 1.1 && d2 <= r2 * 1.35 * 1.35 && h < rimMin) rimMin = h;
      }
    }
    if (best >= 0 && rimMin > bestH + 0.5) {
      lakeCentre = pos(best % n, Math.floor(best / n));
      lakeSurface = Math.min(rimMin - 0.3, bestH + p.lakeDepth);
    }
  }
  const inLake = (i: number, j: number, margin: number): boolean =>
    lakeCentre !== null && dist2(i, j, f.lakeCentre) <= p.lakeRadius * margin * p.lakeRadius * margin;

  const buildable = (i: number, j: number): boolean => {
    const h = hf.heights[j * n + i] as number;
    return h > sea + 0.5 && gridSlopeTan(hf, i, j) <= BUILDABLE_SLOPE_TAN && !inLake(i, j, 1.1) && (lakeSurface === null || !inLake(i, j, 1.4) || h > lakeSurface + 0.3);
  };

  // Hilltop: highest buildable sample.
  let top = -1;
  let topH = -Infinity;
  for (let k = 0; k < n * n; k++) {
    const i = k % n;
    const j = Math.floor(k / n);
    const h = hf.heights[k] as number;
    if (h < topH || !buildable(i, j)) continue;
    // Ties (e.g. flat worlds) go to the sample closest to the origin.
    if (h > topH || dist2(i, j, [0, 0]) < dist2(top % n, Math.floor(top / n), [0, 0])) {
      topH = h;
      top = k;
    }
  }
  if (top < 0) top = Math.floor((n * n) / 2);
  const hilltop = pos(top % n, Math.floor(top / n));

  // Village: flattest dry disc away from hill / lake / shore, preferring the island centre.
  const villageR = Math.max(6, hf.size * 0.035);
  const rCells = Math.max(1, Math.round(villageR / c));
  const stride = Math.max(1, Math.round(4 / c));
  const sub = Math.max(1, Math.floor(rCells / 4));
  let village = -1;
  let villageScore = Infinity;
  for (let j = rCells; j < n - rCells; j += stride) {
    for (let i = rCells; i < n - rCells; i += stride) {
      if (!buildable(i, j)) continue;
      if (dist2(i, j, f.hillCentre) < p.hillRadius * 0.95 * p.hillRadius * 0.95) continue;
      if (f.lakeCentre && dist2(i, j, f.lakeCentre) < (p.lakeRadius * 1.6 + villageR) * (p.lakeRadius * 1.6 + villageR)) continue;
      let lo = Infinity;
      let hi = -Infinity;
      let ok = true;
      for (let dj = -rCells; dj <= rCells && ok; dj += sub) {
        for (let di = -rCells; di <= rCells; di += sub) {
          if (di * di + dj * dj > rCells * rCells) continue;
          const h = sampleAt(hf, i + di, j + dj);
          if (h < sea + 1.5) {
            ok = false;
            break;
          }
          lo = Math.min(lo, h);
          hi = Math.max(hi, h);
        }
      }
      if (!ok) continue;
      const [x, z] = samplePosition(hf, i, j);
      const score = hi - lo + Math.sqrt(x * x + z * z) * 0.002;
      if (score < villageScore) {
        villageScore = score;
        village = j * n + i;
      }
    }
  }
  if (village < 0) village = top;
  const villageSite = pos(village % n, Math.floor(village / n));

  // Spawn: nearest walkable dry sample to a point just off the village towards the island centre.
  const vx = villageSite[0];
  const vz = villageSite[2];
  const vl = Math.sqrt(vx * vx + vz * vz);
  const target: Vec2 = vl > 1e-6 ? [vx - (vx / vl) * villageR * 1.2, vz - (vz / vl) * villageR * 1.2] : [vx, vz + villageR * 1.2];
  let spawn = village;
  let spawnD = Infinity;
  for (let k = 0; k < n * n; k++) {
    const i = k % n;
    const j = Math.floor(k / n);
    const h = hf.heights[k] as number;
    if (h <= sea + 1 || gridSlopeTan(hf, i, j) > SPAWN_SLOPE_TAN || inLake(i, j, 1.3)) continue;
    const d = dist2(i, j, target);
    if (d < spawnD) {
      spawnD = d;
      spawn = k;
    }
  }
  const spawnPos = pos(spawn % n, Math.floor(spawn / n));

  // Beach: per octant, the gentlest sample in the sand band.
  const beachBest: { k: number; s: number }[] = Array.from({ length: 8 }, () => ({ k: -1, s: Infinity }));
  if (f.kind !== "floatingIsland") {
    for (let k = 0; k < n * n; k++) {
      const h = hf.heights[k] as number;
      if (h < sea + 0.15 || h > sea + 1.5) continue;
      const i = k % n;
      const j = Math.floor(k / n);
      if (inLake(i, j, 1.6)) continue;
      const s = gridSlopeTan(hf, i, j);
      if (s > 0.3) continue;
      const [x, z] = samplePosition(hf, i, j);
      const oct = (x >= 0 ? 0 : 4) + (z >= 0 ? 0 : 2) + (Math.abs(x) >= Math.abs(z) ? 0 : 1);
      const slot = beachBest[oct] as { k: number; s: number };
      if (s < slot.s) {
        slot.s = s;
        slot.k = k;
      }
    }
  }
  const beach = beachBest.filter((b) => b.k >= 0).map((b) => pos(b.k % n, Math.floor(b.k / n)));

  // Forest sites: seeded picks on buildable plains away from the village, hilltop, lake and shore.
  const rng = createRng(derive(f.seed, "forest-sites"));
  const spacing = hf.size * 0.12;
  const forestSites: MutableVec3[] = [];
  for (let attempt = 0; attempt < 400 && forestSites.length < 6; attempt++) {
    const i = rng.int(1, n - 2);
    const j = rng.int(1, n - 2);
    const h = hf.heights[j * n + i] as number;
    if (!buildable(i, j) || h < sea + 2) continue;
    const q = pos(i, j);
    const far = (a: MutableVec3, r: number) => (q[0] - a[0]) * (q[0] - a[0]) + (q[2] - a[2]) * (q[2] - a[2]) >= r * r;
    if (!far(villageSite, villageR * 2.5) || !far(hilltop, p.hillRadius * 0.4) || !far(spawnPos, villageR * 2)) continue;
    if (lakeCentre && !far(lakeCentre, p.lakeRadius * 1.5)) continue;
    if (!forestSites.every((s) => far(s, spacing))) continue;
    forestSites.push(q);
  }

  return {
    hilltop,
    lakeCentre,
    lakeSurface,
    lakeRadius: lakeCentre ? p.lakeRadius : null,
    villageSite,
    forestSites,
    beach,
    spawn: spawnPos,
  };
}
