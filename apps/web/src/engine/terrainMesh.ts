/**
 * Pure terrain chunk geometry from the simulation heightfield (spec 10.3): irregular flat-shaded
 * triangles (deterministic XZ jitter + per-cell diagonal flips), heights terraced to 0.25 m,
 * face colours from `surfaceAt` with discrete grass steps and facet jitter. Each chunk also carries
 * a "settled snow" colour array so weather can cross-fade colours without rebuilding geometry.
 */
import { type Heightfield, type SurfaceEnvironment, cellSize, heightAt, surfaceAt, valueNoise2 } from "@buildparty/simulation";
import type { DirtyRect } from "./sources";
import { type Albedos, hexToRgb, mixRgb, type Rgb } from "./palette";

export const CHUNK_CELLS = 32;

export interface ChunkGeometry {
  ci: number;
  cj: number;
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  snowColors: Uint8Array;
  min: [number, number, number];
  max: [number, number, number];
}

function hash2i(i: number, j: number, seed: number): number {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function chunkCount(hf: Pick<Heightfield, "resolution">): number {
  return Math.ceil((hf.resolution - 1) / CHUNK_CELLS);
}

/** Chunk indices whose geometry depends on samples inside any dirty rect (1-cell margin for normals). */
export function chunksForDirtyRects(hf: Pick<Heightfield, "resolution" | "size">, rects: readonly DirtyRect[]): [number, number][] {
  const n = chunkCount(hf);
  const c = cellSize(hf);
  const out = new Set<string>();
  for (const [x0, z0, x1, z1] of rects) {
    const i0 = Math.floor((x0 + hf.size / 2) / c) - 1;
    const i1 = Math.ceil((x1 + hf.size / 2) / c) + 1;
    const j0 = Math.floor((z0 + hf.size / 2) / c) - 1;
    const j1 = Math.ceil((z1 + hf.size / 2) / c) + 1;
    const ci0 = Math.max(0, Math.floor(i0 / CHUNK_CELLS));
    const ci1 = Math.min(n - 1, Math.floor(i1 / CHUNK_CELLS));
    const cj0 = Math.max(0, Math.floor(j0 / CHUNK_CELLS));
    const cj1 = Math.min(n - 1, Math.floor(j1 / CHUNK_CELLS));
    for (let cj = cj0; cj <= cj1; cj++) for (let ci = ci0; ci <= ci1; ci++) out.add(`${ci},${cj}`);
  }
  return [...out].map((k) => k.split(",").map(Number) as [number, number]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

export interface TerrainColourContext {
  albedos: Albedos;
  surfaceEnv: SurfaceEnvironment;
  waterLevel: number;
  seed: number;
}

interface Pal {
  grass: Rgb;
  grassMid: Rgb;
  grassShade: Rgb;
  grassDry: Rgb;
  sand: Rgb;
  dirt: Rgb;
  rock: Rgb;
  rockShade: Rgb;
  cliff: Rgb;
  snow: Rgb;
  ice: Rgb;
  seabed: Rgb;
}

function pal(a: Albedos): Pal {
  const grass = hexToRgb(a.grass);
  const grassShade = hexToRgb(a.grassShade);
  return {
    grass,
    grassMid: mixRgb(grass, grassShade, 0.5),
    grassShade,
    grassDry: hexToRgb(a.grassDry),
    sand: hexToRgb(a.sand),
    dirt: hexToRgb(a.dirt),
    rock: hexToRgb(a.rock),
    rockShade: hexToRgb(a.rockShade),
    cliff: hexToRgb(a.cliff),
    snow: hexToRgb(a.snow),
    ice: hexToRgb(a.ice),
    seabed: mixRgb(hexToRgb(a.sand), hexToRgb(a.dirt), 0.45),
  };
}

const TERRACE = 0.25;

/** Terraced vertex height for grid sample (i, j). */
function vertexHeight(hf: Heightfield, i: number, j: number, seed: number): number {
  const n = hf.resolution;
  const ci = Math.max(0, Math.min(n - 1, i));
  const cj = Math.max(0, Math.min(n - 1, j));
  const h = hf.heights[cj * n + ci] as number;
  const jit = (hash2i(i, j, seed ^ 0x51) - 0.5) * 0.1;
  return Math.round((h + jit) / TERRACE) * TERRACE;
}

/** Jittered XZ for grid vertex (i, j); border vertices are not jittered so the island edge stays square. */
function vertexXZ(hf: Heightfield, i: number, j: number, seed: number): [number, number] {
  const c = cellSize(hf);
  const n = hf.resolution;
  const x = -hf.size / 2 + i * c;
  const z = -hf.size / 2 + j * c;
  if (i <= 0 || j <= 0 || i >= n - 1 || j >= n - 1) return [x, z];
  const jx = (hash2i(i, j, seed) - 0.5) * c * 0.42;
  const jz = (hash2i(j, i, seed ^ 0x9e37) - 0.5) * c * 0.42;
  return [x + jx, z + jz];
}

function faceColour(hf: Heightfield, ctx: TerrainColourContext, p: Pal, x: number, z: number, y: number, ny: number, faceHash: number): Rgb {
  const s = surfaceAt(hf, x, z, ctx.surfaceEnv);
  const wl = ctx.waterLevel;
  let c: Rgb;
  switch (s) {
    case "water": {
      const depth = Math.max(0, wl - y);
      c = depth < 1.5 ? p.sand : p.seabed;
      break;
    }
    case "ice":
      c = p.seabed;
      break;
    case "sand":
      c = p.sand;
      break;
    case "dirt":
      c = p.dirt;
      break;
    case "snow":
      c = p.snow;
      break;
    case "rock": {
      const r = valueNoise2(ctx.seed ^ 0x77, x / 9, z / 9);
      c = y < wl + 3 ? p.cliff : r > 0.62 ? p.rockShade : r < 0.25 ? p.cliff : p.rock;
      break;
    }
    default: {
      // Grass: sunlit green on flats, a mid green on slopes, the shade green only on the steepest
      // ground; low-frequency noise breaks it into soft patches; a warm dry tint creeps in with
      // height so terrain facets read in layers.
      const slope = Math.sqrt(Math.max(0, 1 - ny * ny)) / Math.max(0.05, ny);
      const noise = valueNoise2(ctx.seed ^ 0x3c, x / 23, z / 23);
      const score = slope * 1.3 + (noise - 0.5) * 0.8;
      const k = Math.max(0, Math.min(1, (score - 0.15) / 0.75));
      c = k < 0.75 ? mixRgb(p.grass, p.grassMid, k / 0.75) : mixRgb(p.grassMid, p.grassShade, (k - 0.75) / 0.25 * 0.6);
      const warm = Math.max(0, Math.min(0.45, (y - wl - 8) / 40 + (noise - 0.5) * 0.2));
      if (warm > 0 && slope < 0.5) c = mixRgb(c, p.grassDry, warm);
    }
  }
  if (s === "dirt") c = mixRgb(c, p.grassMid, 0.3);
  // Per-facet variation: brightness and a slight yellow/green hue wobble.
  const j = 1 + (faceHash - 0.5) * 0.1;
  const hue = (hashFrac(faceHash) - 0.5) * 0.05;
  return [c[0] * j * (1 + hue), c[1] * j, c[2] * j * (1 - hue)];
}

function hashFrac(v: number): number {
  const x = Math.sin(v * 91.345) * 47453.5453;
  return x - Math.floor(x);
}

function writeColour(out: Uint8Array, o: number, c: Rgb): void {
  for (let k = 0; k < 3; k++) {
    const v = Math.round(Math.max(0, Math.min(1, c[k] as number)) * 255);
    out[o + k] = v;
    out[o + 4 + k] = v;
    out[o + 8 + k] = v;
  }
  out[o + 3] = 255;
  out[o + 7] = 255;
  out[o + 11] = 255;
}

/** Build one chunk (CHUNK_CELLS x CHUNK_CELLS cells, clipped at the grid edge). */
export function buildTerrainChunk(hf: Heightfield, ci: number, cj: number, ctx: TerrainColourContext): ChunkGeometry {
  const n = hf.resolution;
  const i0 = ci * CHUNK_CELLS;
  const j0 = cj * CHUNK_CELLS;
  const i1 = Math.min(n - 1, i0 + CHUNK_CELLS);
  const j1 = Math.min(n - 1, j0 + CHUNK_CELLS);
  const cells = (i1 - i0) * (j1 - j0);
  const vcount = cells * 6;
  const positions = new Float32Array(vcount * 3);
  const normals = new Float32Array(vcount * 3);
  const colors = new Uint8Array(vcount * 4);
  const snowColors = new Uint8Array(vcount * 4);
  const p = pal(ctx.albedos);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let v = 0;
  const seed = ctx.seed;

  const vert = (i: number, j: number): [number, number, number] => {
    const [x, z] = vertexXZ(hf, i, j, seed);
    return [x, vertexHeight(hf, i, j, seed), z];
  };

  const emit = (a: number[], b: number[], c: number[], faceHash: number) => {
    const ux = (b[0] as number) - (a[0] as number), uy = (b[1] as number) - (a[1] as number), uz = (b[2] as number) - (a[2] as number);
    const vx = (c[0] as number) - (a[0] as number), vy = (c[1] as number) - (a[1] as number), vz = (c[2] as number) - (a[2] as number);
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    const cx = ((a[0] as number) + (b[0] as number) + (c[0] as number)) / 3;
    const cy = ((a[1] as number) + (b[1] as number) + (c[1] as number)) / 3;
    const cz = ((a[2] as number) + (b[2] as number) + (c[2] as number)) / 3;
    const col = faceColour(hf, ctx, p, cx, cz, cy, ny, faceHash);
    const o = v * 3;
    for (const [k, q] of [a, b, c].entries()) {
      positions[o + k * 3] = q[0] as number;
      positions[o + k * 3 + 1] = q[1] as number;
      positions[o + k * 3 + 2] = q[2] as number;
      normals[o + k * 3] = nx;
      normals[o + k * 3 + 1] = ny;
      normals[o + k * 3 + 2] = nz;
      for (let d = 0; d < 3; d++) {
        const val = q[d] as number;
        if (val < min[d]!) min[d] = val;
        if (val > max[d]!) max[d] = val;
      }
    }
    writeColour(colors, v * 4, col);
    // Settled snow: upward faces above water turn snow-cream; steep faces keep their colour.
    const underwater = cy < ctx.waterLevel - 0.05;
    const snowT = underwater ? 0 : ny > 0.82 ? 1 : ny > 0.62 ? 0.65 : 0;
    const snowCol = snowT > 0 ? mixRgb(col, [p.snow[0] * (0.94 + faceHash * 0.06), p.snow[1] * (0.94 + faceHash * 0.06), p.snow[2]], snowT) : col;
    writeColour(snowColors, v * 4, snowCol);
    v += 3;
  };

  for (let j = j0; j < j1; j++) {
    for (let i = i0; i < i1; i++) {
      const a = vert(i, j);
      const b = vert(i + 1, j);
      const c = vert(i + 1, j + 1);
      const d = vert(i, j + 1);
      const flip = hash2i(i, j, seed ^ 0x1234) > 0.5;
      const h1 = hash2i(i * 2, j, seed);
      const h2 = hash2i(i * 2 + 1, j, seed);
      // Counter-clockwise seen from +Y (x right, z towards the viewer): a(i,j) d(i,j+1) c(i+1,j+1).
      if (flip) {
        emit(a, d, c, h1);
        emit(a, c, b, h2);
      } else {
        emit(a, d, b, h1);
        emit(b, d, c, h2);
      }
    }
  }
  return { ci, cj, positions, normals, colors, snowColors, min, max };
}

/** Lerp base and snow colour arrays into `out` (alpha kept). */
export function blendSnow(base: Uint8Array, snow: Uint8Array, t: number, out: Uint8Array): void {
  if (t <= 0) {
    out.set(base);
    return;
  }
  if (t >= 1) {
    out.set(snow);
    return;
  }
  for (let i = 0; i < base.length; i++) out[i] = (base[i] as number) + ((snow[i] as number) - (base[i] as number)) * t;
}

/** Height under a point using the same terraced surface as the render mesh is not exposed; physics uses `heightAt`. */
export { heightAt };
