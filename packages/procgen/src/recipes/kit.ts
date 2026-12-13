/**
 * Reusable low-poly detail builders shared by recipes: battlements, arches, roofs (cone, pyramid,
 * gable, curved pagoda, onion, spire), planks, chains, pennants, snow caps, glow strips.
 * Everything is authored around the local origin; callers position with the builder's transform.
 */
import type { MeshBuilder } from "../mesh/builder.js";
import type { MaterialDef, V2, V3 } from "../mesh/types.js";
import { block, box, boxC, cone, cylinder, extrude, gable, lathe, loft, ringXZ, taperedBox, torus, tube } from "../mesh/primitives.js";
import { cos, sin, PI, TAU, HALF_PI } from "../util/dmath.js";
import { vAdd, vLen, vNorm, vScale, vSub, atan2Safe } from "./vec.js";

/** A named material table; `use(b, key)` registers and switches in one call. */
export class Mats {
  constructor(readonly defs: Record<string, MaterialDef>) {}
  use(b: MeshBuilder, key: string): MeshBuilder {
    const d = this.defs[key];
    if (!d) throw new Error(`unknown material '${key}'`);
    return b.mat(key, d);
  }
  with(overrides: Record<string, MaterialDef>): Mats {
    return new Mats({ ...this.defs, ...overrides });
  }
}

// ------------------------------------------------------------------------------------------------
// Openings
// ------------------------------------------------------------------------------------------------

/** Round-arched opening outline in XY (base at y = 0), `n` segments on the arch. */
export function archOutline(w: number, h: number, n = 5): V2[] {
  const r = w / 2;
  const pts: V2[] = [[-r, 0], [r, 0]];
  const springing = Math.max(0, h - r);
  for (let i = 0; i <= n; i++) {
    const a = (PI * i) / n;
    pts.push([r * cos(a), springing + r * sin(a)]);
  }
  // remove duplicate at (r, springing) when springing is 0
  return dedupe2(pts);
}

/** Pointed (gothic) arch outline. */
export function pointedArchOutline(w: number, h: number, n = 4): V2[] {
  const r = w / 2;
  const springing = Math.max(0, h - w * 0.85);
  const apex = h;
  const pts: V2[] = [[-r, 0], [r, 0], [r, springing]];
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const x = r * (1 - t);
    const y = springing + (apex - springing) * sin((t * PI) / 2);
    pts.push([x, y]);
  }
  pts.push([0, apex]);
  for (let i = n - 1; i >= 1; i--) {
    const t = i / n;
    pts.push([-r * (1 - t), springing + (apex - springing) * sin((t * PI) / 2)]);
  }
  pts.push([-r, springing]);
  return dedupe2(pts);
}

function dedupe2(pts: V2[]): V2[] {
  const out: V2[] = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.abs(q[0] - p[0]) > 1e-6 || Math.abs(q[1] - p[1]) > 1e-6) out.push(p);
  }
  const f = out[0]!, l = out[out.length - 1]!;
  if (out.length > 1 && Math.abs(f[0] - l[0]) < 1e-6 && Math.abs(f[1] - l[1]) < 1e-6) out.pop();
  return out;
}

/** Thin plate in the XY plane facing +Z (window, door, sign), extruded `depth` from z = 0. */
export function plate(b: MeshBuilder, outline: V2[], depth = 0.08): void {
  extrude(b, outline, depth);
}

// ------------------------------------------------------------------------------------------------
// Battlements
// ------------------------------------------------------------------------------------------------

/**
 * Merlons along local X from x0 to x1 on top of y, centred on z (count chosen to be >= 0.8 m wide).
 * Crenellations are dropped at LOD level >= 2 (they do not read at that distance).
 */
export function merlonRow(b: MeshBuilder, x0: number, x1: number, y: number, z: number, depth: number, mh: number, minW = 0.8): void {
  if (b.lod >= 2) return;
  const len = x1 - x0;
  const count = Math.max(1, Math.round(len / (minW * 2.2)));
  const pitch = len / count;
  const mw = Math.max(minW, pitch * 0.55);
  for (let i = 0; i < count; i++) {
    const cx = x0 + pitch * (i + 0.5);
    boxC(b, cx, y + mh / 2, z, Math.min(mw, pitch * 0.9), mh, depth);
  }
}

/** Merlons around a circle (tower top); dropped at LOD level >= 2. */
export function merlonRing(b: MeshBuilder, r: number, y: number, count: number, mw: number, mh: number, md: number): void {
  if (b.lod >= 2) return;
  for (let i = 0; i < count; i++) {
    const a = (TAU * (i + 0.5)) / count;
    b.with(() => {
      b.translate(r * cos(a), y, r * sin(a));
      b.rotateY(-a);
      boxC(b, 0, mh / 2, 0, md, mh, mw);
    });
  }
}

// ------------------------------------------------------------------------------------------------
// Roofs
// ------------------------------------------------------------------------------------------------

export function coneRoof(b: MeshBuilder, r: number, h: number, sides: number, y0: number, phase = 0): void {
  // slight concave profile reads as "toy roof" and gives the eave a lip
  lathe(b, [[r * 0.82, y0], [r, y0 + 0.08 * h], [r * 0.55, y0 + 0.45 * h], [0, y0 + h]], sides, phase);
}

export function spire(b: MeshBuilder, r: number, h: number, sides: number, y0: number): void {
  lathe(b, [[r * 0.9, y0], [r, y0 + 0.05 * h], [r * 0.45, y0 + 0.35 * h], [r * 0.12, y0 + 0.85 * h], [0, y0 + h]], sides, PI / sides);
}

export function onionDome(b: MeshBuilder, r: number, h: number, sides: number, y0: number): void {
  lathe(b, [[r * 0.7, y0], [r * 1.05, y0 + 0.22 * h], [r * 0.95, y0 + 0.45 * h], [r * 0.45, y0 + 0.7 * h], [r * 0.12, y0 + 0.88 * h], [0, y0 + h]], sides);
}

/** Square curved (pagoda) roof: upturned eaves, concave slope. `w` = half width at the eave. */
export function pagodaRoof(b: MeshBuilder, w: number, h: number, y0: number, lift = 0.18): void {
  const k = Math.SQRT2; // lathe radius -> square half width at phase pi/4
  lathe(b, [[w * 0.72 * k, y0], [w * k, y0 + lift], [w * 0.8 * k, y0 + 0.28 * h], [w * 0.52 * k, y0 + 0.62 * h], [w * 0.18 * k, y0 + h]], 4, PI / 4);
}

export function hipRoof(b: MeshBuilder, w: number, d: number, h: number, y0: number, ridge = 0.4): void {
  // Hip roof: pyramid stretched to a ridge along the longer axis.
  const rx = w >= d ? Math.max(0, w / 2 - d / 2) * ridge * 2 : 0;
  const rz = d > w ? Math.max(0, d / 2 - w / 2) * ridge * 2 : 0;
  loft(b, [
    [[-w / 2, y0, -d / 2], [w / 2, y0, -d / 2], [w / 2, y0, d / 2], [-w / 2, y0, d / 2]],
    [[-rx / 2 - 1e-3, y0 + h, -rz / 2 - 1e-3], [rx / 2 + 1e-3, y0 + h, -rz / 2 - 1e-3], [rx / 2 + 1e-3, y0 + h, rz / 2 + 1e-3], [-rx / 2 - 1e-3, y0 + h, rz / 2 + 1e-3]],
  ], { capStart: true, capEnd: true });
}

/** Gable roof with overhang and a thickness lip (reads better than a bare prism). */
export function gableRoof(b: MeshBuilder, w: number, h: number, l: number, y0: number, overhang = 0.35): void {
  gable(b, w + overhang * 2, h, l + overhang * 2, y0);
}

// ------------------------------------------------------------------------------------------------
// Details
// ------------------------------------------------------------------------------------------------

/** Plank deck along +Z from 0 to len, width w, thickness t; planks run across X. */
export function planks(b: MeshBuilder, w: number, len: number, t: number, plankW = 0.45, gap = 0.05): void {
  if (b.lod >= 1) {
    // gaps do not read beyond LOD0 distance: one slab
    box(b, [-w / 2, -t, gap / 2], [w / 2, 0, len - gap / 2]);
    return;
  }
  const n = Math.max(1, Math.round(len / (plankW + gap)));
  const pitch = len / n;
  for (let i = 0; i < n; i++) {
    const g = 0.92 + b.rng.float() * 0.08;
    b.grey(g);
    const jitterX = (b.rng.float() - 0.5) * 0.08;
    box(b, [-w / 2 + jitterX, -t, i * pitch + gap / 2], [w / 2 + jitterX, 0, (i + 1) * pitch - gap / 2]);
  }
  b.grey(1);
}

/** Chain of fat links from a to c: a continuous run of overlapping, alternating links. */
export function chain(b: MeshBuilder, a: V3, c: V3, links = 5, r = 0.12): void {
  const d = vSub(c, a);
  const len = vLen(d);
  const dir = vNorm(d);
  const yaw = atan2Safe(dir[0], dir[2]);
  const pitch = -atan2Safe(dir[1], Math.sqrt(dir[0] * dir[0] + dir[2] * dir[2]));
  const R = r * 1.6, rt = r * 0.55;
  const count = Math.max(links, Math.round(len / (R * 2.4)));
  const step = len / count;
  // link outer length = 1.3 x step so neighbours interlock
  const sx = (step * 0.65) / (R + rt);
  if (b.lod >= 2) {
    // far away a chain is a thin strand
    b.with(() => {
      b.translate(a[0], a[1], a[2]);
      b.rotateY(yaw);
      b.rotateX(pitch + HALF_PI);
      cylinder(b, r, r, len, 3);
    });
    return;
  }
  for (let i = 0; i < count; i++) {
    const p = vAdd(a, vScale(dir, step * (i + 0.5)));
    b.with(() => {
      b.translate(p[0], p[1], p[2]);
      b.rotateY(yaw);
      b.rotateX(pitch);
      // local Z = chain direction; alternate links turn 90 degrees about it
      b.rotateZ(i % 2 ? HALF_PI : 0);
      // torus lies in XY; turn it so its plane contains Z and stretch along the chain
      b.rotateY(HALF_PI);
      b.scale(sx, 1, 1);
      torus(b, R, rt, b.lod >= 1 ? 4 : 6, 3);
    });
  }
}

/** Triangular pennant on a pole; pole base at origin, flag pointing +X. */
export function pennantPole(b: MeshBuilder, poleH: number, flagLen: number, flagH: number, poleMat: string, flagMat: string, use: (b: MeshBuilder, k: string) => void): void {
  use(b, poleMat);
  cylinder(b, 0.09, 0.07, poleH, b.seg(5, 3));
  if (b.lod < 2) cylinder(b, 0.16, 0, 0.25, b.seg(5, 3), { y0: poleH });
  use(b, flagMat);
  b.with(() => {
    b.translate(0.05, poleH - flagH - 0.05, -0.04);
    extrude(b, [[0, 0], [flagLen, flagH * 0.55], [flagLen * 0.82, flagH * 0.5], [0, flagH]], 0.08);
  });
}

/** Snow layer sitting on a cone roof (slightly larger upper portion). */
export function snowCapCone(b: MeshBuilder, r: number, h: number, sides: number, y0: number, phase = 0): void {
  const t = 0.42;
  lathe(b, [[r * (1 - t) * 1.04 + 0.05, y0 + h * t], [r * 0.3 * 1.05 + 0.03, y0 + h * 0.75], [0, y0 + h + 0.06]], sides, phase);
}

/** Thin emissive band around a cylinder. */
export function glowRing(b: MeshBuilder, r: number, y: number, h: number, sides: number): void {
  cylinder(b, r, r, h, sides, { y0: y });
}

/** Icicles: small downward cones along a ring (half as many at LOD 1, none at LOD 2). */
export function icicles(b: MeshBuilder, r: number, y: number, count: number, len: number): void {
  if (b.lod >= 2) return;
  if (b.lod >= 1) count = Math.ceil(count / 2);
  for (let i = 0; i < count; i++) {
    const a = (TAU * (i + b.rng.float() * 0.4)) / count;
    const l = len * (0.6 + b.rng.float() * 0.6);
    b.with(() => {
      b.translate(r * cos(a), y, r * sin(a));
      b.scale(1, -1, 1);
      cone(b, 0.09, l, 4);
    });
  }
}

/** Crystal cluster: hexagonal prisms with pointed tips, fanned out. */
export function crystalCluster(b: MeshBuilder, size: number, count: number): void {
  // LOD 2 keeps the big central crystal and about half of the small ones
  if (b.lod >= 2) count = Math.max(1, Math.ceil(count / 2));
  for (let i = 0; i < count; i++) {
    const a = (TAU * i) / count + b.rng.float() * 0.6;
    const tilt = i === 0 ? 0 : 0.35 + b.rng.float() * 0.35;
    const h = size * (i === 0 ? 1 : 0.5 + b.rng.float() * 0.35);
    const r = size * (i === 0 ? 0.2 : 0.12 + b.rng.float() * 0.06);
    b.with(() => {
      b.rotateY(a);
      b.rotateZ(-tilt);
      lathe(b, [[r * 0.8, -r], [r, 0], [r, h * 0.72], [0, h]], b.seg(6, 4));
    });
  }
}

/** Window with frame: dark/glow pane plus a stone sill, facing +Z, centred at x = 0, sill at y = 0. */
export function archWindow(b: MeshBuilder, w: number, h: number, paneMat: string, trimMat: string | null, use: (b: MeshBuilder, k: string) => void, pointed = false): void {
  use(b, paneMat);
  if (b.lod >= 2) {
    // far away an arched window reads as a lit rectangle
    plate(b, [[-w / 2, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]], 0.06);
    return;
  }
  plate(b, pointed ? pointedArchOutline(w, h) : archOutline(w, h, b.seg(4, 2)), 0.06);
  if (trimMat && b.lod < 1) {
    use(b, trimMat);
    boxC(b, 0, -0.06, 0.04, w + 0.3, 0.12, 0.2);
  }
}

/** Square window with cross mullion, facing +Z. */
export function squareWindow(b: MeshBuilder, w: number, h: number, paneMat: string, frameMat: string, use: (b: MeshBuilder, k: string) => void): void {
  use(b, paneMat);
  boxC(b, 0, h / 2, 0.02, w, h, 0.04);
  if (b.lod >= 2) return; // LOD 2: just the pane
  use(b, frameMat);
  if (b.lod < 1) {
    // cross mullion only up close
    boxC(b, 0, h / 2, 0.06, w + 0.14, 0.09, 0.06);
    boxC(b, 0, h / 2, 0.06, 0.09, h, 0.06);
  }
  boxC(b, 0, -0.02, 0.07, w + 0.24, 0.1, 0.14);
}

/** Wooden barrel-ish post (cheap cylinder). */
export function post(b: MeshBuilder, r: number, h: number, sides = 5): void {
  cylinder(b, r, r * 0.9, h, sides);
}

/** Tapered stone footing (battered base). */
export function footing(b: MeshBuilder, w: number, d: number, h: number, batter = 0.15): void {
  taperedBox(b, w + batter * 2, d + batter * 2, h, w, d);
}

/** A simple open box crate-ish block for stalls and counters. */
export function counter(b: MeshBuilder, w: number, h: number, d: number): void {
  block(b, w, h, d);
}

export { ringXZ, tube };
