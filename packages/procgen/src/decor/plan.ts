/**
 * Decoration planner: biome-aware, zone-aware, deterministic placement of scenery instances.
 *
 * Pure function of (seed, terrain, landmarks, biome, area, density, keep-outs). Runs in tens of
 * milliseconds for a whole 512 m island, so it can be called at world creation without waiting
 * on any model.
 *
 * Method: one jittered grid (cheap blue noise) per layer (trees, rocks, mid, ground), each with
 * its own spacing. A candidate is classified into a terrain zone and accepted with the zone kit's
 * density, modulated by low-frequency noise so plants form groves, copses and meadows instead
 * of an even carpet. Larger layers go first and the smaller keep clear of their trunks; boulders
 * and trees seed little clusters (pebbles round a boulder, ferns and mushrooms under a tree).
 * Keep-outs (builds, tracks, paths between landmarks, spawn, water, steep ground) are rasterised
 * into a 1 m mask once.
 */
import { type Heightfield, type TerrainLandmarks, createRng, derive, fbm2, gradientAt, gradientNoise2, hash2, hashString, heightAt } from "@buildparty/simulation";
import { DECOR_INFO, type DecorSpecies } from "../recipes/decor.js";
import { cos as dcos, hypot as dhypot, sin as dsin } from "../util/dmath.js";
import { BIOME_KITS, type BiomeKit, type DecorBiome, type DecorLayer, DECOR_LAYERS, type DecorZone, LAYER_SPACING, type Weighted, type ZoneKit } from "./biomes.js";

/** One instance: x, y, z (m), yaw (deg), uniform scale, tint multipliers r, g, b. */
export type DecorItem = [number, number, number, number, number, number, number, number];

export type DecorKeepOut =
  | { kind: "circle"; x: number; z: number; r: number }
  | { kind: "rect"; minX: number; minZ: number; maxX: number; maxZ: number }
  | { kind: "path"; points: readonly (readonly [number, number])[]; halfWidth: number };

export interface DecorArea {
  x: number;
  z: number;
  radius: number;
}

export interface DecorPlanInput {
  seed: number | string;
  heightfield: Heightfield;
  landmarks: TerrainLandmarks | null;
  biome: DecorBiome;
  /** Restrict to a disc (soft edge). Null = whole map. */
  area?: DecorArea | null;
  /** Restrict to these zones (e.g. ["beach"] for "rocks along the shore"). */
  zones?: readonly DecorZone[] | null;
  /** Treat every usable point of the area as this zone ("make this area a meadow / a forest"). */
  forceZone?: DecorZone | null;
  /** Global density multiplier: sparse 0.5, normal 1, lush 1.7. */
  density?: number;
  /** Place only these species (each in its natural layer); null = the biome kit. */
  species?: readonly DecorSpecies[] | null;
  /** Solid things to keep clear of (builds, tracks, entrances). */
  keepOuts?: readonly DecorKeepOut[];
  /** Spawn points: nothing within 12 m, full density from 30 m. */
  spawnPoints?: readonly (readonly [number, number])[];
  /** Keep walking paths clear between spawn, village, hilltop, lake and beach. Default true. */
  paths?: boolean;
  /** Place the biome's small landmarks (campfire, well...). Default true for whole-map fills. */
  landmarkProps?: boolean;
  /** Total instance cap (ground cover is thinned first). Default 4500. */
  maxInstances?: number;
  /** Cap per species (one instanced batch). Default 2048. */
  maxPerSpecies?: number;
}

export interface DecorPlan {
  biome: DecorBiome;
  items: Partial<Record<DecorSpecies, DecorItem[]>>;
  stats: { total: number; bySpecies: Partial<Record<DecorSpecies, number>>; byZone: Partial<Record<DecorZone, number>>; ms: number };
}

export const DENSITY_PRESETS = { sparse: 0.5, normal: 1, lush: 1.7 } as const;

const LAYER_OF: Record<string, DecorLayer> = { tree: "trees", rock: "rocks", bush: "mid", log: "mid", special: "mid", landmark: "mid", ground: "ground" };

const SCALE_RANGE: Record<DecorLayer, [number, number]> = { trees: [0.78, 1.28], rocks: [0.55, 1.5], mid: [0.75, 1.3], ground: [0.7, 1.35] };
const TINT_JITTER: Record<DecorLayer, number> = { trees: 0.09, rocks: 0.07, mid: 0.08, ground: 0.1 };

const BIG_ROCKS = new Set<DecorSpecies>(["boulder", "mossy-boulder", "sandstone", "basalt", "frozen-rock", "lava-rock", "crystal", "ice-shard"]);

// ---------------------------------------------------------------------------------------------
// Masks
// ---------------------------------------------------------------------------------------------

/** 1 m raster over the map: 1 = keep-out (build / track), 2 = path. */
class Mask {
  readonly n: number;
  readonly half: number;
  readonly data: Uint8Array;
  constructor(size: number) {
    this.n = Math.ceil(size);
    this.half = size / 2;
    this.data = new Uint8Array(this.n * this.n);
  }
  at(x: number, z: number): number {
    const i = Math.floor(x + this.half);
    const j = Math.floor(z + this.half);
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return 1;
    return this.data[j * this.n + i]!;
  }
  fill(minX: number, minZ: number, maxX: number, maxZ: number, v: number, test: (x: number, z: number) => boolean): void {
    const i0 = Math.max(0, Math.floor(minX + this.half));
    const i1 = Math.min(this.n - 1, Math.ceil(maxX + this.half));
    const j0 = Math.max(0, Math.floor(minZ + this.half));
    const j1 = Math.min(this.n - 1, Math.ceil(maxZ + this.half));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * this.n + i;
        if (this.data[k]! >= v && v !== 1) continue;
        if (this.data[k] === 1) continue;
        if (test(i - this.half + 0.5, j - this.half + 0.5)) this.data[k] = v;
      }
    }
  }
}

/** e^-x for x >= 0 from multiplications only (bit-identical across engines; ~1e-3 relative error). */
function expNeg(x: number): number {
  if (x > 30) return 0;
  let v = 1 - x / 1024;
  if (v <= 0) return 0;
  for (let i = 0; i < 10; i++) v *= v;
  return v;
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + dx * t - px;
  const ez = az + dz * t - pz;
  return Math.sqrt(ex * ex + ez * ez);
}

function rasterise(mask: Mask, k: DecorKeepOut, v: number): void {
  // Cells are tested at their centres; build keep-outs grow by half a cell diagonal so no point
  // inside the real shape lands in an unmasked cell.
  const pad = v === 1 ? 0.72 : 0;
  if (k.kind === "circle") {
    const r = k.r + pad;
    mask.fill(k.x - r, k.z - r, k.x + r, k.z + r, v, (x, z) => (x - k.x) ** 2 + (z - k.z) ** 2 <= r * r);
  } else if (k.kind === "rect") {
    mask.fill(k.minX, k.minZ, k.maxX, k.maxZ, v, () => true);
  } else {
    const w = k.halfWidth + pad;
    for (let s = 0; s + 1 < k.points.length; s++) {
      const [ax, az] = k.points[s]!;
      const [bx, bz] = k.points[s + 1]!;
      mask.fill(Math.min(ax, bx) - w, Math.min(az, bz) - w, Math.max(ax, bx) + w, Math.max(az, bz) + w, v, (x, z) => segDist(x, z, ax, az, bx, bz) <= w);
    }
  }
}

/** True when a disc of radius r at (x, z) touches any keep-out. Used to clear decoration under new builds. */
export function decorBlocked(x: number, z: number, r: number, keepOuts: readonly DecorKeepOut[]): boolean {
  for (const k of keepOuts) {
    if (k.kind === "circle") {
      if ((x - k.x) ** 2 + (z - k.z) ** 2 <= (k.r + r) ** 2) return true;
    } else if (k.kind === "rect") {
      if (x >= k.minX - r && x <= k.maxX + r && z >= k.minZ - r && z <= k.maxZ + r) return true;
    } else {
      for (let s = 0; s + 1 < k.points.length; s++) {
        const [ax, az] = k.points[s]!;
        const [bx, bz] = k.points[s + 1]!;
        if (segDist(x, z, ax, az, bx, bz) <= k.halfWidth + r) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------------------------

interface Classifier {
  zone(x: number, z: number): DecorZone | null;
  natural(x: number, z: number): DecorZone | null;
  height(x: number, z: number): number;
}

function makeClassifier(hf: Heightfield, lm: TerrainLandmarks | null, seed: number, kit: BiomeKit, forced: DecorZone | null = null): Classifier {
  const sea = hf.seaLevel;
  let maxH = sea + 1;
  for (let k = 0; k < hf.heights.length; k += 7) maxH = Math.max(maxH, hf.heights[k]!);
  const highLine = sea + (maxH - sea) * 0.62;
  const lake = lm?.lakeCentre && lm.lakeRadius && lm.lakeSurface !== null ? { x: lm.lakeCentre[0], z: lm.lakeCentre[2], r: lm.lakeRadius, s: lm.lakeSurface } : null;
  const sites = lm?.forestSites ?? [];
  const forestSeed = derive(seed, "forest");
  const meadowSeed = derive(seed, "meadow");
  return {
    height: (x, z) => heightAt(hf, x, z),
    zone(x, z) {
      const z0 = this.natural(x, z);
      return forced && z0 !== null && z0 !== "cliff" ? forced : z0;
    },
    natural(x, z) {
      const h = heightAt(hf, x, z);
      if (h < sea + 0.35) return null;
      if (lake) {
        const d = dhypot(x - lake.x, z - lake.z);
        if (d < lake.r * 1.15 && h < lake.s + 0.25) return null;
        if (d < lake.r + 12 && h < lake.s + 2.5) return "lakeshore";
      }
      const [gx, gz] = gradientAt(hf, x, z);
      const slope = Math.sqrt(gx * gx + gz * gz);
      if (slope > 0.8) return "cliff";
      if (h < sea + 1.7 && slope < 0.35) return "beach";
      if (slope > 0.38) return "slope";
      let f = fbm2(gradientNoise2, forestSeed, x / 70, z / 70, { octaves: 3 }) + kit.forestBias;
      for (const s of sites) {
        const d2 = (x - s[0]) ** 2 + (z - s[2]) ** 2;
        f += 0.55 * expNeg(d2 / (2 * 32 * 32));
      }
      if (f > 0.28) return "forest";
      if (h > highLine) return "high";
      const m = fbm2(gradientNoise2, meadowSeed, x / 55, z / 55, { octaves: 2 });
      if (m > 0.22) return "meadow";
      return "plain";
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------------------------

function pickWeighted(list: Weighted, u: number): DecorSpecies | null {
  let total = 0;
  for (const [, w] of list) total += w;
  if (total <= 0) return null;
  let t = u * total;
  for (const [s, w] of list) {
    t -= w;
    if (t < 0) return s;
  }
  return list[list.length - 1]![0];
}

/** Spatial hash of placed solid footprints (trunks, rocks, mid-size props). */
class Occupancy {
  private readonly cells = new Map<number, number[]>();
  constructor(private readonly cell = 4) {}
  private key(i: number, j: number): number {
    return (i + 4096) * 8192 + (j + 4096);
  }
  add(x: number, z: number, r: number): void {
    const k = this.key(Math.floor(x / this.cell), Math.floor(z / this.cell));
    let a = this.cells.get(k);
    if (!a) this.cells.set(k, (a = []));
    a.push(x, z, r);
  }
  free(x: number, z: number, r: number): boolean {
    const ci = Math.floor(x / this.cell);
    const cj = Math.floor(z / this.cell);
    const reach = Math.ceil((r + 3) / this.cell);
    for (let j = cj - reach; j <= cj + reach; j++) {
      for (let i = ci - reach; i <= ci + reach; i++) {
        const a = this.cells.get(this.key(i, j));
        if (!a) continue;
        for (let k = 0; k < a.length; k += 3) {
          const rr = a[k + 2]! + r;
          if ((a[k]! - x) ** 2 + (a[k + 1]! - z) ** 2 < rr * rr) return false;
        }
      }
    }
    return true;
  }
}

const r2 = (v: number) => Math.round(v * 100) / 100;

function speciesKit(species: readonly DecorSpecies[]): ZoneKit {
  const lists: Record<DecorLayer, [DecorSpecies, number][]> = { trees: [], rocks: [], mid: [], ground: [] };
  for (const s of species) lists[LAYER_OF[DECOR_INFO[s].category] ?? "mid"].push([s, 1]);
  const dens = { trees: 0.42, rocks: 0.16, mid: 0.2, ground: 0.25 };
  return { ...lists, density: dens };
}

/** Plans the decoration for an area. Deterministic for equal inputs. */
export function planDecoration(input: DecorPlanInput): DecorPlan {
  const t0 = Date.now();
  const hf = input.heightfield;
  const seed = typeof input.seed === "number" ? input.seed >>> 0 : hashString(input.seed);
  const kit = BIOME_KITS[input.biome];
  const cls = makeClassifier(hf, input.landmarks, seed, kit, input.forceZone ?? null);
  const density = Math.max(0, Math.min(3, input.density ?? 1));
  const override = input.species && input.species.length > 0 ? speciesKit(input.species) : null;
  const zoneFilter = input.zones && input.zones.length > 0 ? new Set(input.zones) : null;
  const area = input.area ?? null;
  const maxInstances = input.maxInstances ?? 4500;
  const maxPerSpecies = input.maxPerSpecies ?? 2048;
  const spawns = input.spawnPoints ?? (input.landmarks ? [[input.landmarks.spawn[0], input.landmarks.spawn[2]] as const] : []);

  // Keep-out mask: builds (1) and walking paths (2).
  const mask = new Mask(hf.size);
  for (const k of input.keepOuts ?? []) rasterise(mask, k, 1);
  const lm = input.landmarks;
  if ((input.paths ?? true) && lm) {
    const from: [number, number] = [lm.spawn[0], lm.spawn[2]];
    const targets: [number, number][] = [[lm.villageSite[0], lm.villageSite[2]], [lm.hilltop[0], lm.hilltop[2]]];
    if (lm.beach[0]) targets.push([lm.beach[0][0], lm.beach[0][2]]);
    if (lm.lakeCentre && lm.lakeRadius) {
      const dx = from[0] - lm.lakeCentre[0];
      const dz = from[1] - lm.lakeCentre[2];
      const d = dhypot(dx, dz) || 1;
      targets.push([lm.lakeCentre[0] + (dx / d) * (lm.lakeRadius + 4), lm.lakeCentre[2] + (dz / d) * (lm.lakeRadius + 4)]);
    }
    for (const t of targets) {
      // A gentle bend so paths do not look ruled: midpoint pushed sideways by noise.
      const mx = (from[0] + t[0]) / 2;
      const mz = (from[1] + t[1]) / 2;
      const len = dhypot(t[0] - from[0], t[1] - from[1]) || 1;
      const bend = (((hash2(seed, Math.round(t[0] * 7 + t[1])) >>> 0) / 4294967296) - 0.5) * len * 0.3;
      const nx = -(t[1] - from[1]) / len;
      const nz = (t[0] - from[0]) / len;
      rasterise(mask, { kind: "path", points: [from, [mx + nx * bend, mz + nz * bend], t], halfWidth: 2.2 }, 2);
    }
  }

  const occ = new Occupancy(4);
  const items: Partial<Record<DecorSpecies, DecorItem[]>> = {};
  const byZone: Partial<Record<DecorZone, number>> = {};
  const layerOfItem: DecorLayer[] = [];
  const order: [DecorSpecies, number][] = [];

  const spawnFactor = (x: number, z: number): number => {
    let f = 1;
    for (const [sx, sz] of spawns) {
      const d = dhypot(x - sx, z - sz);
      f = Math.min(f, d < 12 ? 0 : d > 30 ? 1 : (d - 12) / 18);
    }
    return f;
  };
  const areaFactor = (x: number, z: number): number => {
    if (!area) return 1;
    const d = dhypot(x - area.x, z - area.z);
    if (d > area.radius) return 0;
    const soft = area.radius * 0.18;
    return d < area.radius - soft ? 1 : (area.radius - d) / soft;
  };

  const groundY = (x: number, z: number, r: number): number => {
    let y = cls.height(x, z);
    if (r > 0.3) {
      const q = r * 0.6;
      y = Math.min(y, cls.height(x + q, z), cls.height(x - q, z), cls.height(x, z + q), cls.height(x, z - q));
    }
    return y;
  };

  const emit = (species: DecorSpecies, layer: DecorLayer, x: number, z: number, rng: ReturnType<typeof createRng>, zone: DecorZone | null, scaleMul = 1): void => {
    const info = DECOR_INFO[species];
    const [s0, s1] = SCALE_RANGE[layer];
    const scale = (s0 + (s1 - s0) * rng.float() * rng.float() * 1.6) * scaleMul;
    const sc = Math.min(s1 * scale > 0 ? scale : s0, s1 * 1.25);
    let y = groundY(x, z, info.radius * sc);
    if (info.category === "rock") y -= info.height * sc * 0.12;
    const j = TINT_JITTER[layer];
    const base = 1 + (rng.float() - 0.5) * 2 * j;
    const item: DecorItem = [r2(x), r2(y), r2(z), Math.round(rng.float() * 360), r2(sc), r2(base * (1 + (rng.float() - 0.5) * j * 0.5)), r2(base * (1 + (rng.float() - 0.5) * j * 0.5)), r2(base * (1 + (rng.float() - 0.5) * j * 0.5))];
    (items[species] ??= []).push(item);
    order.push([species, (items[species]!.length - 1)]);
    layerOfItem.push(layer);
    if (zone) byZone[zone] = (byZone[zone] ?? 0) + 1;
  };

  const usable = (x: number, z: number, layer: DecorLayer, r: number): boolean => {
    const m = mask.at(x, z);
    if (m === 1) return false;
    if (m === 2 && layer !== "ground") return false;
    if (layer === "trees" || layer === "rocks") {
      const q = r * 0.7;
      if (mask.at(x + q, z) === 1 || mask.at(x - q, z) === 1 || mask.at(x, z + q) === 1 || mask.at(x, z - q) === 1) return false;
      if (mask.at(x + q, z) === 2 || mask.at(x - q, z) === 2 || mask.at(x, z + q) === 2 || mask.at(x, z - q) === 2) return false;
    }
    return true;
  };

  const half = hf.size / 2 - 2;
  const minX = area ? Math.max(-half, area.x - area.radius) : -half;
  const maxX = area ? Math.min(half, area.x + area.radius) : half;
  const minZ = area ? Math.max(-half, area.z - area.radius) : -half;
  const maxZ = area ? Math.min(half, area.z + area.radius) : half;

  for (const layer of DECOR_LAYERS) {
    const step = LAYER_SPACING[layer];
    const lseed = derive(seed, `layer:${layer}`);
    const clusterSeed = derive(seed, `cluster:${layer}`);
    const freq = layer === "trees" ? 1 / 26 : layer === "ground" ? 1 / 14 : 1 / 20;
    const i0 = Math.floor(minX / step);
    const i1 = Math.ceil(maxX / step);
    const j0 = Math.floor(minZ / step);
    const j1 = Math.ceil(maxZ / step);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const rng = createRng(hash2(lseed, i * 7919 + j * 104729));
        const x = (i + 0.1 + rng.float() * 0.8) * step;
        const z = (j + 0.1 + rng.float() * 0.8) * step;
        if (x < -half || x > half || z < -half || z > half) continue;
        const af = areaFactor(x, z);
        if (af <= 0) continue;
        const zone = cls.zone(x, z);
        if (!zone) continue;
        if (zoneFilter && !zoneFilter.has(zone)) continue;
        const zk = override ?? kit.zones[zone];
        let p = zk.density[layer] * density * af * spawnFactor(x, z);
        if (p <= 0) continue;
        // Clustering: groves and clumps rather than an even carpet.
        const c = 0.5 + 0.5 * fbm2(gradientNoise2, clusterSeed, x * freq, z * freq, { octaves: 2 });
        p *= layer === "rocks" ? 0.4 + 1.2 * c : layer === "trees" ? 0.3 + 1.8 * c * c : 0.15 + 1.7 * c * c;
        if (rng.float() >= p) continue;
        const species = pickWeighted(zk[layer], rng.float());
        if (!species) continue;
        const info = DECOR_INFO[species];
        if (!usable(x, z, layer, info.radius)) continue;
        const footprint = layer === "trees" ? info.radius * 0.55 : layer === "rocks" ? info.radius * 0.7 : layer === "mid" ? info.radius * 0.6 : (info.collider ? 0.3 : 0);
        if (footprint > 0 && !occ.free(x, z, footprint)) continue;
        if (layer === "ground" && !occ.free(x, z, 0.05)) continue;
        if (footprint > 0) occ.add(x, z, layer === "trees" ? Math.max(0.4, info.radius * 0.55) : footprint);
        emit(species, layer, x, z, rng, zone);
        // Children: pebbles and small rocks round boulders, undergrowth under trees.
        if (layer === "rocks" && BIG_ROCKS.has(species) && rng.float() < 0.6) {
          const n = 1 + rng.int(0, 2);
          for (let k = 0; k < n; k++) {
            const a = rng.float() * Math.PI * 2;
            const d = info.radius * (1.1 + rng.float() * 0.9);
            const cx = x + dcos(a) * d;
            const cz = z + dsin(a) * d;
            if (!usable(cx, cz, "ground", 0) || !cls.zone(cx, cz)) continue;
            const child: DecorSpecies = zk.rocks.some(([s]) => s === "rock") && rng.float() < 0.5 ? "rock" : (zk.ground.find(([s]) => s === "pebbles")?.[0] ?? species);
            if (child === species) continue;
            emit(child, child === "rock" ? "rocks" : "ground", cx, cz, rng, zone, child === "rock" ? 0.55 : 1);
          }
        } else if (layer === "trees" && zone === "forest" && rng.float() < 0.3 && zk.ground.length > 0) {
          const a = rng.float() * Math.PI * 2;
          const d = 0.9 + rng.float() * 1.6;
          const cx = x + dcos(a) * d;
          const cz = z + dsin(a) * d;
          const child = pickWeighted(zk.ground, rng.float());
          if (child && usable(cx, cz, "ground", 0)) emit(child, "ground", cx, cz, rng, zone);
        }
      }
    }
  }

  // Specials and landmarks (whole-map biome fills only).
  if (!override && lm && (input.landmarkProps ?? !area)) placeSpecials(kit, lm, seed, cls, usable, occ, emit, spawnFactor, zoneFilter);

  // Caps: thin ground cover, then mid, then rocks and trees, deterministically, until under the cap.
  let total = order.length;
  const drop = new Set<string>();
  for (const layer of ["ground", "mid", "rocks", "trees"] as const) {
    if (total <= maxInstances) break;
    const idx: number[] = [];
    for (let k = 0; k < order.length; k++) if (layerOfItem[k] === layer) idx.push(k);
    // Drop exactly the overshoot (or the whole layer), choosing a spatially even, seeded subset.
    const over = Math.min(idx.length, total - maxInstances);
    const ranked = idx.map((k) => [k, hash2(seed, k) >>> 0] as const).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (let q = 0; q < over; q++) {
      const [s, n] = order[ranked[q]![0]]!;
      drop.add(`${s}:${n}`);
      total--;
    }
  }
  const out: Partial<Record<DecorSpecies, DecorItem[]>> = {};
  const bySpecies: Partial<Record<DecorSpecies, number>> = {};
  let count = 0;
  for (const s of Object.keys(items) as DecorSpecies[]) {
    let list = items[s]!.filter((_, n) => !drop.has(`${s}:${n}`));
    if (list.length > maxPerSpecies) list = list.filter((_, n) => n % Math.ceil(list.length / maxPerSpecies) === 0);
    if (list.length === 0) continue;
    out[s] = list;
    bySpecies[s] = list.length;
    count += list.length;
  }
  return { biome: input.biome, items: out, stats: { total: count, bySpecies, byZone, ms: Date.now() - t0 } };
}

function placeSpecials(
  kit: BiomeKit,
  lm: TerrainLandmarks,
  seed: number,
  cls: Classifier,
  usable: (x: number, z: number, layer: DecorLayer, r: number) => boolean,
  occ: Occupancy,
  emit: (species: DecorSpecies, layer: DecorLayer, x: number, z: number, rng: ReturnType<typeof createRng>, zone: DecorZone | null, scaleMul?: number) => void,
  spawnFactor: (x: number, z: number) => number,
  zoneFilter: Set<DecorZone> | null,
): void {
  const rng = createRng(derive(seed, "specials"));
  const flat = (x: number, z: number): boolean => {
    const z0 = cls.zone(x, z);
    return z0 !== null && z0 !== "cliff" && z0 !== "slope" && (!zoneFilter || zoneFilter.has(z0));
  };
  const tryPlace = (species: DecorSpecies, cx: number, cz: number, spread: number, minSpawn = 0.6): boolean => {
    const info = DECOR_INFO[species];
    for (let attempt = 0; attempt < 14; attempt++) {
      const a = rng.float() * Math.PI * 2;
      const d = spread * Math.sqrt(rng.float());
      const x = cx + dcos(a) * d;
      const z = cz + dsin(a) * d;
      if (!flat(x, z) || spawnFactor(x, z) < minSpawn) continue;
      if (!usable(x, z, "rocks", info.radius)) continue;
      if (!occ.free(x, z, info.radius * 0.8)) continue;
      occ.add(x, z, info.radius * 0.8);
      emit(species, "mid", x, z, rng, cls.zone(x, z), 1 / 1.0);
      return true;
    }
    return false;
  };
  const v: [number, number] = [lm.villageSite[0], lm.villageSite[2]];
  const sp: [number, number] = [lm.spawn[0], lm.spawn[2]];
  const anchors: Partial<Record<DecorSpecies, [number, number, number]>> = {
    campfire: [v[0] + 26, v[1] - 18, 14],
    tent: [v[0] + 30, v[1] - 12, 12],
    well: [v[0] - 22, v[1] + 20, 12],
    signpost: [sp[0] + 18, sp[1] + 6, 8],
    "standing-stones": [lm.hilltop[0], lm.hilltop[2], 28],
    "ruined-arch": lm.forestSites[0] ? [lm.forestSites[0][0], lm.forestSites[0][2], 24] : [v[0] - 60, v[1], 30],
    rowboat: lm.beach[0] ? [lm.beach[0][0], lm.beach[0][2], 8] : lm.lakeCentre && lm.lakeRadius ? [lm.lakeCentre[0] + lm.lakeRadius + 3, lm.lakeCentre[2], 5] : undefined,
  };
  for (const species of kit.landmarks) {
    const a = anchors[species];
    if (a) tryPlace(species, a[0], a[1], a[2]);
  }
  // Specials: a handful each, around the village and along paths away from spawn.
  for (const [species, w] of kit.specials) {
    const n = Math.round(w * 2);
    for (let k = 0; k < n; k++) {
      const a = rng.float() * Math.PI * 2;
      const d = 35 + rng.float() * 110;
      tryPlace(species, v[0] + dcos(a) * d, v[1] + dsin(a) * d, 18);
    }
  }
}

/** Instances per species of a plan, flattened (for docs and tests). */
export function planCounts(plan: DecorPlan): Record<string, number> {
  return { ...plan.stats.bySpecies } as Record<string, number>;
}

export type { DecorBiome, DecorZone } from "./biomes.js";
