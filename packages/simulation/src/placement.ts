/**
 * Spatial reasoning helpers for agent tools: clear-area search, seeded scatter (Poisson disc) with
 * keep-out volumes and corridors, slope / water checks, viewer- or object-relative placement,
 * snap-to-ground and safe-spawn search. Pure and deterministic for the same inputs.
 *
 * Ground points are `[x, z]`; returned positions are `[x, y, z]` with y on the terrain when a
 * heightfield is given.
 */
import { type Entity, type TerrainEdit, type WorldState, rampRegion, resolveAnchor, worldBounds } from "@buildparty/protocol";
import {
  type AABBLike,
  type MutableVec3,
  type QuatTuple,
  type Vec2,
  type Vec3Tuple,
  aabbIntersects,
  aabbIntersectsXZ,
  circleIntersectsAABBXZ,
  directionFromYawDeg,
  distanceToSegmentSq,
  pointInPolygon,
  quatRotate,
} from "./math.js";
import { createRng } from "./rng.js";
import { type Heightfield, heightAt, isInsideTerrain, slopeTanAt } from "./terrain.js";

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

/** Region that must stay free (tested on the XZ plane). */
export type KeepOut =
  | { kind: "aabb"; box: AABBLike }
  | { kind: "circle"; centre: Vec2; radius: number }
  | { kind: "polygon"; points: readonly Vec2[] };

/** A strip that must stay clear, e.g. the approach to a castle entrance. */
export interface Corridor {
  from: Vec2;
  to: Vec2;
  halfWidth: number;
}

export type ScatterArea =
  | { kind: "circle"; centre: Vec2; radius: number }
  | { kind: "ring"; centre: Vec2; inner: number; outer: number }
  | { kind: "polygon"; points: readonly Vec2[] }
  | { kind: "rect"; min: Vec2; max: Vec2 };

/** Ground acceptance rules. */
export interface GroundRules {
  terrain?: Heightfield;
  /** Default 30 degrees. */
  maxSlopeDeg?: number;
  /** Default: the heightfield's sea level. */
  waterLevel?: number;
  /** Min height above the water level (default 0.3 m). */
  minHeightAboveWater?: number;
}

function tanDeg(deg: number): number {
  return Math.tan((deg * Math.PI) / 180);
}

export function inArea(p: Vec2, area: ScatterArea): boolean {
  switch (area.kind) {
    case "circle": {
      const dx = p[0] - area.centre[0];
      const dz = p[1] - area.centre[1];
      return dx * dx + dz * dz <= area.radius * area.radius;
    }
    case "ring": {
      const dx = p[0] - area.centre[0];
      const dz = p[1] - area.centre[1];
      const d2 = dx * dx + dz * dz;
      return d2 >= area.inner * area.inner && d2 <= area.outer * area.outer;
    }
    case "polygon":
      return pointInPolygon(p, area.points);
    case "rect":
      return p[0] >= area.min[0] && p[0] <= area.max[0] && p[1] >= area.min[1] && p[1] <= area.max[1];
  }
}

function areaRect(area: ScatterArea): [number, number, number, number] {
  switch (area.kind) {
    case "circle":
      return [area.centre[0] - area.radius, area.centre[1] - area.radius, area.centre[0] + area.radius, area.centre[1] + area.radius];
    case "ring":
      return [area.centre[0] - area.outer, area.centre[1] - area.outer, area.centre[0] + area.outer, area.centre[1] + area.outer];
    case "rect":
      return [area.min[0], area.min[1], area.max[0], area.max[1]];
    case "polygon": {
      let a = Infinity;
      let b = Infinity;
      let c = -Infinity;
      let d = -Infinity;
      for (const [x, z] of area.points) {
        a = Math.min(a, x);
        b = Math.min(b, z);
        c = Math.max(c, x);
        d = Math.max(d, z);
      }
      return [a, b, c, d];
    }
  }
}

/** Does a disc of `radius` at `p` touch any keep-out region or corridor? */
export function isBlocked(p: Vec2, radius: number, keepOut: readonly KeepOut[] = [], corridors: readonly Corridor[] = []): boolean {
  for (const k of keepOut) {
    if (k.kind === "aabb" && circleIntersectsAABBXZ(p, radius, k.box)) return true;
    if (k.kind === "circle") {
      const dx = p[0] - k.centre[0];
      const dz = p[1] - k.centre[1];
      const r = k.radius + radius;
      if (dx * dx + dz * dz <= r * r) return true;
    }
    if (k.kind === "polygon") {
      if (pointInPolygon(p, k.points)) return true;
      for (let i = 0, j = k.points.length - 1; i < k.points.length; j = i++) {
        if (distanceToSegmentSq(p, k.points[j] as Vec2, k.points[i] as Vec2) <= radius * radius) return true;
      }
    }
  }
  for (const c of corridors) {
    const r = c.halfWidth + radius;
    if (distanceToSegmentSq(p, c.from, c.to) <= r * r) return true;
  }
  return false;
}

/** Walkable/buildable check: inside the terrain, slope within limit, above water. */
export function isGroundOk(p: Vec2, rules: GroundRules = {}): boolean {
  const hf = rules.terrain;
  if (!hf) return true;
  if (!isInsideTerrain(hf, p[0], p[1])) return false;
  if (slopeTanAt(hf, p[0], p[1]) > tanDeg(rules.maxSlopeDeg ?? 30)) return false;
  return heightAt(hf, p[0], p[1]) >= (rules.waterLevel ?? hf.seaLevel) + (rules.minHeightAboveWater ?? 0.3);
}

/** True when (x, z) is under water. */
export function isUnderwater(hf: Heightfield, x: number, z: number, waterLevel = hf.seaLevel): boolean {
  return heightAt(hf, x, z) < waterLevel;
}

/** Slope check in degrees. */
export function isWalkable(hf: Heightfield, x: number, z: number, maxSlopeDeg = 30): boolean {
  return slopeTanAt(hf, x, z) <= tanDeg(maxSlopeDeg);
}

/** Position on the terrain surface (plus `offsetY`). */
export function snapToGround(hf: Heightfield, p: Vec3Tuple | Vec2, offsetY = 0): MutableVec3 {
  const x = p[0];
  const z = p.length === 3 ? p[2] : p[1];
  return [x, heightAt(hf, x, z) + offsetY, z];
}

/** Min / max terrain height under a rectangular footprint (9 samples + every cell inside). */
export function footprintHeightRange(hf: Heightfield, centre: Vec2, halfX: number, halfZ: number): { min: number; max: number } {
  const step = Math.max(0.5, hf.size / (hf.resolution - 1));
  let min = Infinity;
  let max = -Infinity;
  const nx = Math.max(2, Math.ceil((2 * halfX) / step));
  const nz = Math.max(2, Math.ceil((2 * halfZ) / step));
  for (let b = 0; b <= nz; b++) {
    for (let a = 0; a <= nx; a++) {
      const h = heightAt(hf, centre[0] - halfX + (2 * halfX * a) / nx, centre[1] - halfZ + (2 * halfZ * b) / nz);
      min = Math.min(min, h);
      max = Math.max(max, h);
    }
  }
  return { min, max };
}

/** Grid offsets within `radius`, ordered by distance then z then x (deterministic spiral). */
function searchOffsets(radius: number, step: number): Vec2[] {
  const k = Math.floor(radius / step);
  const out: { p: Vec2; d: number }[] = [];
  for (let j = -k; j <= k; j++) {
    for (let i = -k; i <= k; i++) {
      const d = i * i + j * j;
      if (d * step * step <= radius * radius) out.push({ p: [i * step, j * step], d });
    }
  }
  out.sort((a, b) => a.d - b.d || a.p[1] - b.p[1] || a.p[0] - b.p[0]);
  return out.map((o) => o.p);
}

// ---------------------------------------------------------------------------------------------
// Clear area
// ---------------------------------------------------------------------------------------------

export interface ClearAreaOptions {
  near: Vec2;
  /** Footprint half-size on X and Z (metres). */
  halfExtents: Vec2;
  /** World-space bounds of existing things to avoid (XZ overlap). */
  obstacles?: readonly AABBLike[];
  /** Extra gap around the footprint (default 1 m). */
  clearance?: number;
  /** Default 50 m. */
  searchRadius?: number;
  /** Grid step for candidates (default 2 m). */
  step?: number;
  /** Max terrain height difference under the footprint (default 1.5 m). */
  maxHeightVariation?: number;
  ground?: GroundRules;
  keepOut?: readonly KeepOut[];
  corridors?: readonly Corridor[];
}

export interface ClearArea {
  /** Footprint centre; y = lowest terrain point under the footprint (so nothing floats). */
  position: MutableVec3;
  distance: number;
}

/** Nearest footprint-sized spot to `near` that is free of obstacles, keep-outs and corridors, on acceptable ground. */
export function findClearArea(opts: ClearAreaOptions): ClearArea | null {
  const clearance = opts.clearance ?? 1;
  const [hx, hz] = opts.halfExtents;
  const hf = opts.ground?.terrain;
  const radius = Math.sqrt(hx * hx + hz * hz);
  for (const off of searchOffsets(opts.searchRadius ?? 50, opts.step ?? 2)) {
    const p: Vec2 = [opts.near[0] + off[0], opts.near[1] + off[1]];
    const box = { min: [p[0] - hx - clearance, -Infinity, p[1] - hz - clearance], max: [p[0] + hx + clearance, Infinity, p[1] + hz + clearance] } as const;
    if ((opts.obstacles ?? []).some((o) => aabbIntersectsXZ(o, box))) continue;
    if (isBlocked(p, radius + clearance, opts.keepOut, opts.corridors)) continue;
    let y = 0;
    if (hf) {
      if (!isInsideTerrain(hf, p[0] - hx, p[1] - hz) || !isInsideTerrain(hf, p[0] + hx, p[1] + hz)) continue;
      if (!isGroundOk(p, opts.ground)) continue;
      const range = footprintHeightRange(hf, p, hx, hz);
      if (range.max - range.min > (opts.maxHeightVariation ?? 1.5)) continue;
      if (range.min < (opts.ground?.waterLevel ?? hf.seaLevel) + (opts.ground?.minHeightAboveWater ?? 0.3)) continue;
      y = range.min;
    }
    return { position: [p[0], y, p[1]], distance: Math.sqrt(off[0] * off[0] + off[1] * off[1]) };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Scatter (Poisson disc)
// ---------------------------------------------------------------------------------------------

export interface ScatterOptions {
  seed: number | string;
  area: ScatterArea;
  /** Minimum distance between points. */
  minSpacing: number;
  maxPoints: number;
  /** Item radius used against keep-outs, corridors and obstacles (default 0). */
  itemRadius?: number;
  keepOut?: readonly KeepOut[];
  corridors?: readonly Corridor[];
  /** World bounds of existing things (XZ overlap with the item disc is rejected). */
  obstacles?: readonly AABBLike[];
  ground?: GroundRules;
  /** Candidates tried around each active point (default 30). */
  attempts?: number;
}

/**
 * Seeded Poisson-disc scatter (Bridson, trig-free annulus sampling) inside an area, honouring
 * keep-outs, corridors, obstacles and ground rules. Restarts from fresh seeds when a region is
 * exhausted, so disconnected parts of the area are covered too. Deterministic for the same inputs.
 */
export function scatterPoints(opts: ScatterOptions): MutableVec3[] {
  const r = opts.minSpacing;
  if (!(r > 0) || opts.maxPoints <= 0) return [];
  const rng = createRng(typeof opts.seed === "string" ? opts.seed : opts.seed >>> 0);
  const [x0, z0, x1, z1] = areaRect(opts.area);
  const cell = r / Math.SQRT2;
  const grid = new Map<string, Vec2>();
  const key = (p: Vec2) => `${Math.floor((p[0] - x0) / cell)},${Math.floor((p[1] - z0) / cell)}`;
  const itemR = opts.itemRadius ?? 0;
  const points: Vec2[] = [];
  const active: Vec2[] = [];

  const accept = (p: Vec2): boolean => {
    if (!inArea(p, opts.area)) return false;
    if (isBlocked(p, itemR, opts.keepOut, opts.corridors)) return false;
    if ((opts.obstacles ?? []).some((o) => circleIntersectsAABBXZ(p, itemR, o))) return false;
    if (!isGroundOk(p, opts.ground)) return false;
    const gx = Math.floor((p[0] - x0) / cell);
    const gz = Math.floor((p[1] - z0) / cell);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        const q = grid.get(`${gx + dx},${gz + dz}`);
        if (q && (q[0] - p[0]) * (q[0] - p[0]) + (q[1] - p[1]) * (q[1] - p[1]) < r * r) return false;
      }
    }
    return true;
  };
  const add = (p: Vec2) => {
    points.push(p);
    active.push(p);
    grid.set(key(p), p);
  };

  const attempts = opts.attempts ?? 30;
  let reseeds = 0;
  while (points.length < opts.maxPoints) {
    if (active.length === 0) {
      let seeded = false;
      for (let k = 0; k < 60 && !seeded; k++) {
        const p: Vec2 = [rng.range(x0, x1), rng.range(z0, z1)];
        if (accept(p)) {
          add(p);
          seeded = true;
        }
      }
      if (!seeded || ++reseeds > 64) break;
      continue;
    }
    const ai = rng.int(0, active.length - 1);
    const a = active[ai] as Vec2;
    let found = false;
    for (let k = 0; k < attempts; k++) {
      const dx = rng.range(-2 * r, 2 * r);
      const dz = rng.range(-2 * r, 2 * r);
      const d2 = dx * dx + dz * dz;
      if (d2 < r * r || d2 > 4 * r * r) continue;
      const p: Vec2 = [a[0] + dx, a[1] + dz];
      if (accept(p)) {
        add(p);
        found = true;
        break;
      }
    }
    if (!found) active.splice(ai, 1);
  }
  const hf = opts.ground?.terrain;
  return points.map((p) => [p[0], hf ? heightAt(hf, p[0], p[1]) : 0, p[1]]);
}

// ---------------------------------------------------------------------------------------------
// World helpers
// ---------------------------------------------------------------------------------------------

/** World bounds of solid entities (collision mode `solid`, shape not `none`), excluding `exclude` ids. */
export function obstaclesFromWorld(state: WorldState, exclude: readonly string[] = []): { id: string; bounds: AABBLike }[] {
  const skip = new Set(exclude);
  return Object.keys(state.entities)
    .sort()
    .filter((id) => {
      const e = state.entities[id] as Entity;
      // Decoration batches (map-wide forests / rock fields, tag `decor`) are not obstacles: their
      // bounds cover the whole map and building over them clears the instances underneath instead.
      return !skip.has(id) && e.collision.mode === "solid" && e.collision.shape.kind !== "none" && !e.tags.includes("decor");
    })
    .map((id) => ({ id, bounds: worldBounds(state, id) }));
}

/**
 * Corridor from an entity's anchor outward along the anchor's facing (local +Z of its rotation),
 * e.g. keep the castle entrance approach clear: `approachCorridor(state, "castle_01", "entrance", 25, 3)`.
 */
export function approachCorridor(state: WorldState, entityId: string, anchor: string, length: number, halfWidth: number): Corridor | null {
  const a = resolveAnchor(state, entityId, anchor);
  if (!a) return null;
  const f = quatRotate(a.rotation, [0, 0, 1]);
  const l = Math.sqrt(f[0] * f[0] + f[2] * f[2]);
  if (l < 1e-9) return null;
  const from: Vec2 = [a.position[0], a.position[2]];
  return { from, to: [from[0] + (f[0] / l) * length, from[1] + (f[2] / l) * length], halfWidth };
}

// ---------------------------------------------------------------------------------------------
// Relative directions
// ---------------------------------------------------------------------------------------------

export type Relation = "behind" | "inFrontOf" | "leftOf" | "rightOf" | "near";

export interface RelativePlacementOptions {
  relation: Relation;
  /** Reference object position. */
  target: Vec3Tuple;
  /** Distance from the target (metres). */
  distance: number;
  /** Viewer pose; `yawDeg` is used when the viewer stands on the target. */
  viewer?: { position: Vec3Tuple; yawDeg?: number };
  /** Target's world rotation (for the object frame). */
  targetRotation?: QuatTuple;
  /**
   * `viewer` (default when a viewer is given): "behind the castle" = far side as seen by the viewer.
   * `object`: relative to the target's own facing (local +Z = front).
   */
  frame?: "viewer" | "object";
  /** Snap the result onto the terrain. */
  terrain?: Heightfield;
}

/** Resolve "behind / in front of / left of / right of / near X" to a world position. */
export function relativePosition(opts: RelativePlacementOptions): MutableVec3 {
  const frame = opts.frame ?? (opts.viewer ? "viewer" : "object");
  let fx: number;
  let fz: number;
  let viewerFrame = frame === "viewer" && opts.viewer !== undefined;
  if (frame === "viewer" && opts.viewer) {
    fx = opts.target[0] - opts.viewer.position[0];
    fz = opts.target[2] - opts.viewer.position[2];
    if (fx * fx + fz * fz < 1e-12) {
      // The viewer stands on the target ("in front of me"): relations are in the viewer's own
      // facing frame (in front = along their facing), not "between the viewer and the target",
      // which degenerates to behind them.
      const d = directionFromYawDeg(opts.viewer.yawDeg ?? 0);
      fx = d[0];
      fz = d[2];
      viewerFrame = false;
    }
  } else {
    const d = quatRotate(opts.targetRotation ?? [0, 0, 0, 1], [0, 0, 1]);
    fx = d[0];
    fz = d[2];
  }
  const l = Math.sqrt(fx * fx + fz * fz) || 1;
  fx /= l;
  fz /= l;
  // right = forward x up (right-handed, Y-up).
  const rx = -fz;
  const rz = fx;
  let dx = 0;
  let dz = 0;
  switch (opts.relation) {
    case "behind":
      [dx, dz] = viewerFrame ? [fx, fz] : [-fx, -fz];
      break;
    case "inFrontOf":
    case "near":
      [dx, dz] = viewerFrame ? [-fx, -fz] : [fx, fz];
      break;
    case "leftOf":
      [dx, dz] = [-rx, -rz];
      break;
    case "rightOf":
      [dx, dz] = [rx, rz];
      break;
  }
  const x = opts.target[0] + dx * opts.distance;
  const z = opts.target[2] + dz * opts.distance;
  return [x, opts.terrain ? heightAt(opts.terrain, x, z) : opts.target[1], z];
}

// ---------------------------------------------------------------------------------------------
// Safe spawn
// ---------------------------------------------------------------------------------------------

export interface SafeSpawnOptions {
  /** Capsule radius (default 0.4 m) and height (default 1.8 m). */
  radius?: number;
  height?: number;
  maxSlopeDeg?: number;
  waterLevel?: number;
  searchRadius?: number;
  step?: number;
  /** Extra gap around the capsule (default 0.25 m). */
  clearance?: number;
  keepOut?: readonly KeepOut[];
}

/**
 * Nearest point to `near` where a standing capsule fits: inside the terrain, on walkable slope, above
 * water and not intersecting any obstacle volume (3D, so open space under a high bridge is fine).
 */
export function findSafeSpawn(hf: Heightfield, near: Vec2, obstacles: readonly AABBLike[], opts: SafeSpawnOptions = {}): MutableVec3 | null {
  const r = (opts.radius ?? 0.4) + (opts.clearance ?? 0.25);
  const h = opts.height ?? 1.8;
  const rules: GroundRules = { terrain: hf, maxSlopeDeg: opts.maxSlopeDeg ?? 30, minHeightAboveWater: 0.3, ...(opts.waterLevel !== undefined ? { waterLevel: opts.waterLevel } : {}) };
  for (const off of searchOffsets(opts.searchRadius ?? 40, opts.step ?? 1)) {
    const p: Vec2 = [near[0] + off[0], near[1] + off[1]];
    if (!isGroundOk(p, rules)) continue;
    if (isBlocked(p, r, opts.keepOut)) continue;
    const range = footprintHeightRange(hf, p, r, r);
    if (range.max - range.min > r * 2) continue;
    const y = heightAt(hf, p[0], p[1]);
    const capsule = { min: [p[0] - r, range.min + 0.05, p[1] - r], max: [p[0] + r, Math.max(y, range.max) + h, p[1] + r] } as const;
    if (obstacles.some((o) => aabbIntersects(o, capsule))) continue;
    return [p[0], y, p[1]];
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Approach ramps
// ---------------------------------------------------------------------------------------------

export interface ApproachRampOptions {
  /** Max running grade of the ramp in degrees (default 16; characters walk up to 40). */
  maxGradeDeg?: number;
  /** Full-weight (walkable) width of the ramp in metres (default 5). */
  width?: number;
  /** Soft edge on every side in metres (default 3). */
  falloff?: number;
  /** Longest ramp considered (m, default 160). */
  maxLength?: number;
  /** No ramp when the ground within the first 3 m is this close to the start height (m, default 0.25). */
  tolerance?: number;
  /** March step along the direction (m, default 0.5). */
  step?: number;
  /** Extend the ramp region back behind `start` (into the levelled pad) by this much (m, default 2). */
  extendStart?: number;
  /** The ramp only lands where the ground stays walkable this far beyond it (m, default 6). */
  runout?: number;
  /** Rise / run counted as walkable for the runout check (default 0.577, 30 degrees). */
  walkableSlopeTan?: number;
}

export interface ApproachRamp {
  /** Top/start of the ramp (the entrance), y = start height. */
  from: MutableVec3;
  /** Where the grade line meets the existing ground, y = ground height there. */
  to: MutableVec3;
  /** Horizontal length (m). */
  length: number;
  /** Running grade as rise / run. */
  gradeTan: number;
  /** "down" when the ground in front is lower than the start. */
  direction: "down" | "up";
  /** False when the line never met the ground within `maxLength` (the ramp stops in the air / in a cut). */
  landed: boolean;
  /** The `ramp` terrain edit to propose (protocol `TerrainEdit`). */
  edit: Extract<TerrainEdit, { kind: "ramp" }>;
}

const r4n = (v: number) => {
  const r = Math.round(v * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Plan a graded approach from `start` (an entrance at the levelled height `start[1]`) along the XZ
 * direction `dir` down (or up) to the existing ground: the straight grade line of slope
 * `maxGradeDeg` is marched until it meets the terrain. Returns null when the ground in front is
 * already flush with the start. The result's edit replays deterministically (it stores only the
 * rounded end points); planning itself is a query.
 */
export function planApproachRamp(hf: Heightfield, start: Vec3Tuple, dir: Vec2, opts: ApproachRampOptions = {}): ApproachRamp | null {
  const g = Math.tan(((opts.maxGradeDeg ?? 16) * Math.PI) / 180);
  const width = opts.width ?? 5;
  const falloff = opts.falloff ?? 3;
  const maxLength = opts.maxLength ?? 160;
  const tol = opts.tolerance ?? 0.25;
  const step = opts.step ?? 0.5;
  const dl = Math.sqrt(dir[0] * dir[0] + dir[1] * dir[1]) || 1;
  const ux = dir[0] / dl, uz = dir[1] / dl;
  const runout = opts.runout ?? 6;
  const walkTan = opts.walkableSlopeTan ?? 0.577;
  const [sx, y0, sz] = start;
  const H = (d: number) => heightAt(hf, sx + ux * d, sz + uz * d);
  /** The ground continues walkably (|rise / run| <= walkTan) for `runout` metres after d. */
  const walkableFrom = (d: number) => {
    for (let e = step; e <= runout + 1e-9; e += step) {
      if (!isInsideTerrain(hf, sx + ux * (d + e), sz + uz * (d + e))) return true;
      if (Math.abs(H(d + e) - H(d + e - step)) > walkTan * step) return false;
    }
    return true;
  };
  let flush = true;
  for (let d = 0.5; d <= 3 + 1e-9; d += 0.5) if (Math.abs(H(d) - y0) > tol) flush = false;
  if (flush && walkableFrom(3)) return null;
  // Direction: is the ground ahead (2..2+runout m) mostly below or above the start?
  let mean = 0, cnt = 0;
  for (let d = 2; d <= 2 + runout + 1e-9; d += step) {
    mean += H(d);
    cnt++;
  }
  const down = mean / cnt < y0;
  const s = down ? -1 : 1;
  let end = maxLength;
  let landed = false;
  for (let d = step; d <= maxLength + 1e-9; d += step) {
    const x = sx + ux * d, z = sz + uz * d;
    if (!isInsideTerrain(hf, x, z)) {
      end = d - step;
      break;
    }
    const line = y0 + s * g * d;
    const h = H(d);
    // landed: the ground meets the grade line and stays walkable beyond it
    if ((down ? h >= line : h <= line) && walkableFrom(d)) {
      end = d;
      landed = true;
      break;
    }
  }
  end = Math.max(step, end);
  const from: MutableVec3 = [r4n(sx), r4n(y0), r4n(sz)];
  const toY = landed ? H(end) : y0 + s * g * end;
  const to: MutableVec3 = [r4n(sx + ux * end), r4n(toY), r4n(sz + uz * end)];
  const edit: Extract<TerrainEdit, { kind: "ramp" }> = { kind: "ramp", region: rampRegion(from, to, width, falloff, opts.extendStart ?? 2), from, to, strength: 1, falloff };
  return { from, to, length: r4n(end), gradeTan: r4n(Math.abs(to[1] - from[1]) / end), direction: down ? "down" : "up", landed, edit };
}

// ---------------------------------------------------------------------------------------------
// Avatar clearance (new builds never land on a player)
// ---------------------------------------------------------------------------------------------

export interface AvatarClearanceOptions {
  /** Proposed build centre on the ground plane. */
  centre: Vec2;
  /** Footprint radius of the build around `centre` (metres, XZ). */
  radius: number;
  /** Avatar positions on the ground plane. */
  avatars: readonly Vec2[];
  /** Extra gap kept between the footprint and any avatar (default 2 m). */
  clearance?: number;
  /** Preferred push direction (XZ, need not be unit). Default: away from the nearest avatar, else +Z. */
  direction?: Vec2 | null;
  /** Rejects candidate centres (e.g. outside the island). */
  accept?: (p: Vec2) => boolean;
  /** Longest push tried (default 400 m). */
  maxDistance?: number;
}

/** Avatars whose XZ position lies within `radius + clearance` of `centre`. */
export function avatarsWithin(centre: Vec2, radius: number, avatars: readonly Vec2[], clearance = 2): Vec2[] {
  const r = radius + clearance;
  return avatars.filter((a) => (a[0] - centre[0]) ** 2 + (a[1] - centre[1]) ** 2 < r * r);
}

/** Avatars whose XZ position lies inside `box` grown by `clearance` on X and Z. */
export function avatarsInBox(box: AABBLike, avatars: readonly Vec2[], clearance = 2): Vec2[] {
  return avatars.filter((a) => a[0] > box.min[0] - clearance && a[0] < box.max[0] + clearance && a[1] > box.min[2] - clearance && a[1] < box.max[2] + clearance);
}

/**
 * Nearest centre along a push direction (then fanning out in 45-degree steps) whose footprint disc
 * keeps `clearance` from every avatar and passes `accept`. Returns `centre` unchanged when it is
 * already clear, or null when no candidate within `maxDistance` works. Deterministic.
 */
export function clearOfAvatars(o: AvatarClearanceOptions): Vec2 | null {
  const clearance = o.clearance ?? 2;
  const ok = (p: Vec2) => avatarsWithin(p, o.radius, o.avatars, clearance).length === 0 && (o.accept ? o.accept(p) : true);
  if (ok(o.centre)) return o.centre;
  let dx = o.direction?.[0] ?? 0;
  let dz = o.direction?.[1] ?? 0;
  if (dx * dx + dz * dz < 1e-12) {
    let best: Vec2 | null = null;
    let bestD = Infinity;
    for (const a of o.avatars) {
      const d = (a[0] - o.centre[0]) ** 2 + (a[1] - o.centre[1]) ** 2;
      if (d < bestD) (bestD = d), (best = a);
    }
    dx = best ? o.centre[0] - best[0] : 0;
    dz = best ? o.centre[1] - best[1] : 1;
    if (dx * dx + dz * dz < 1e-12) (dx = 0), (dz = 1);
  }
  const l = Math.sqrt(dx * dx + dz * dz);
  const base = Math.atan2(dx / l, dz / l);
  const maxD = o.maxDistance ?? 400;
  const step = Math.max(0.5, Math.min(2, o.radius / 8));
  for (const turn of [0, 45, -45, 90, -90, 135, -135, 180]) {
    const a = base + (turn * Math.PI) / 180;
    const ux = Math.sin(a);
    const uz = Math.cos(a);
    for (let d = step; d <= maxD + 1e-9; d += step) {
      const p: Vec2 = [Math.round((o.centre[0] + ux * d) * 100) / 100, Math.round((o.centre[1] + uz * d) * 100) / 100];
      if (ok(p)) return p;
      if (o.accept && !o.accept(p) && avatarsWithin(p, o.radius, o.avatars, clearance).length === 0) break;
    }
  }
  return null;
}
