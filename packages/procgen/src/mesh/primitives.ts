/**
 * Primitive builders. All emit flat-shaded, outward-facing triangles into a {@link MeshBuilder}
 * (in its current transform and material). Ring/loft based shapes choose their winding from the
 * ring orientation versus the loft direction, so callers never have to think about CCW order.
 */
import type { Rng } from "@buildparty/simulation";
import { cos, sin, TAU, PI } from "../util/dmath.js";
import type { MeshBuilder } from "./builder.js";
import { vAdd, vCross, vDot, vLen, vNorm, vScale, vSub } from "./matrix.js";
import type { V2, V3 } from "./types.js";

// ------------------------------------------------------------------------------------------------
// Polygon helpers
// ------------------------------------------------------------------------------------------------

/** Newell normal of a (possibly non-planar) ring; length = 2 x area. */
export function newell(ring: readonly (readonly number[])[]): V3 {
  const n: V3 = [0, 0, 0];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    n[0] += (a[1]! - b[1]!) * (a[2]! + b[2]!);
    n[1] += (a[2]! - b[2]!) * (a[0]! + b[0]!);
    n[2] += (a[0]! - b[0]!) * (a[1]! + b[1]!);
  }
  return n;
}

export function signedArea2(poly: readonly V2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** Ear-clipping triangulation of a simple polygon. Returns CCW index triples. */
export function triangulate(poly: readonly V2[]): number[] {
  const n = poly.length;
  if (n < 3) return [];
  const idx = [...Array(n).keys()];
  if (signedArea2(poly) < 0) idx.reverse();
  const out: number[] = [];
  const cross = (a: V2, b: V2, c: V2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (p: V2, a: V2, b: V2, c: V2) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i + idx.length - 1) % idx.length]!;
      const i1 = idx[i]!;
      const i2 = idx[(i + 1) % idx.length]!;
      const a = poly[i0]!, b = poly[i1]!, c = poly[i2]!;
      if (cross(a, b, c) <= 1e-12) continue;
      let ear = true;
      for (const j of idx) {
        if (j === i0 || j === i1 || j === i2) continue;
        const p = poly[j]!;
        if ((p[0] === a[0] && p[1] === a[1]) || (p[0] === b[0] && p[1] === b[1]) || (p[0] === c[0] && p[1] === c[1])) continue;
        if (inside(p, a, b, c)) {
          ear = false;
          break;
        }
      }
      if (!ear) continue;
      out.push(i0, i1, i2);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // malformed polygon: stop rather than loop forever
  }
  if (idx.length === 3) out.push(idx[0]!, idx[1]!, idx[2]!);
  return out;
}

/** Regular polygon of `n` points with radius `r` (XZ ring at height y). */
export function ringXZ(n: number, r: number, y = 0, phase = 0, rz = r): V3[] {
  const out: V3[] = [];
  for (let i = 0; i < n; i++) {
    const a = phase + (TAU * i) / n;
    out.push([r * cos(a), y, rz * sin(a)]);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// Loft
// ------------------------------------------------------------------------------------------------

export interface LoftOptions {
  capStart?: boolean;
  capEnd?: boolean;
  /** Connect the last ring back to the first (torus-like loop). */
  loop?: boolean;
  /** Caps may be concave: triangulate with ear clipping instead of a fan. */
  concaveCaps?: boolean;
}

function centroid(ring: readonly V3[]): V3 {
  const c: V3 = [0, 0, 0];
  for (const p of ring) {
    c[0] += p[0];
    c[1] += p[1];
    c[2] += p[2];
  }
  return vScale(c, 1 / Math.max(1, ring.length));
}

/**
 * Skin consecutive rings (equal point counts) with quads; optional caps. Orientation per segment
 * comes from the ring winding versus the segment direction, so faces always point outward.
 */
export function loft(b: MeshBuilder, rings: readonly V3[][], opts: LoftOptions = {}): void {
  const nr = rings.length;
  if (nr < 2) return;
  const n = rings[0]!.length;
  const cs = rings.map(centroid);
  const ns = rings.map(newell);
  const segs = opts.loop ? nr : nr - 1;
  const signs: number[] = [];
  for (let i = 0; i < segs; i++) {
    const i2 = (i + 1) % nr;
    const dir = vSub(cs[i2]!, cs[i]!);
    const nn = vLen(ns[i]!) >= vLen(ns[i2]!) ? ns[i]! : ns[i2]!;
    signs.push(vDot(nn, dir) >= 0 ? 1 : -1);
  }
  for (let i = 0; i < segs; i++) {
    const r0 = rings[i]!;
    const r1 = rings[(i + 1) % nr]!;
    for (let j = 0; j < n; j++) {
      const j2 = (j + 1) % n;
      const p0 = r0[j]!, p1 = r0[j2]!, p2 = r1[j2]!, p3 = r1[j]!;
      if (signs[i]! > 0) b.quad(p0, p1, p2, p3);
      else b.quad(p0, p3, p2, p1);
    }
  }
  if (!opts.loop) {
    if (opts.capStart) cap(b, rings[0]!, signs[0]! > 0, opts.concaveCaps);
    if (opts.capEnd) cap(b, rings[nr - 1]!, !(signs[segs - 1]! > 0), opts.concaveCaps);
  }
}

/** Fill a ring; `reverse` flips the point order (to face the other way). */
export function cap(b: MeshBuilder, ring: readonly V3[], reverse: boolean, concave = false): void {
  const pts = reverse ? [...ring].reverse() : [...ring];
  if (vLen(newell(pts)) < 1e-9) return;
  if (!concave) {
    b.poly(pts);
    return;
  }
  const nrm = vNorm(newell(pts));
  // Project onto the plane with a basis (u, v) such that u x v = nrm.
  const ref: V3 = Math.abs(nrm[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = vNorm(vCross(ref, nrm));
  const v = vCross(nrm, u);
  const p2: V2[] = pts.map((p) => [vDot(p, u), vDot(p, v)]);
  const tris = triangulate(p2);
  const j = b.nextJitter();
  for (let t = 0; t < tris.length; t += 3) b.tri(pts[tris[t]!]!, pts[tris[t + 1]!]!, pts[tris[t + 2]!]!, j);
}

// ------------------------------------------------------------------------------------------------
// Boxes
// ------------------------------------------------------------------------------------------------

/** Axis-aligned box from min to max corners. */
export function box(b: MeshBuilder, min: readonly number[], max: readonly number[]): void {
  const [x0, y0, z0] = min as V3;
  const [x1, y1, z1] = max as V3;
  const r = (y: number): V3[] => [
    [x0, y, z0],
    [x1, y, z0],
    [x1, y, z1],
    [x0, y, z1],
  ];
  loft(b, [r(y0), r(y1)], { capStart: true, capEnd: true });
}

/** Box centred at (cx, cy, cz) with full sizes (sx, sy, sz). */
export function boxC(b: MeshBuilder, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): void {
  box(b, [cx - sx / 2, cy - sy / 2, cz - sz / 2], [cx + sx / 2, cy + sy / 2, cz + sz / 2]);
}

/** Box standing on y0 with footprint w x d, height h, centred on x/z. */
export function block(b: MeshBuilder, w: number, h: number, d: number, y0 = 0): void {
  box(b, [-w / 2, y0, -d / 2], [w / 2, y0 + h, d / 2]);
}

/** Frustum of a box: bottom w x d, top tw x td (optionally shifted), from y0 to y0 + h. */
export function taperedBox(b: MeshBuilder, w: number, d: number, h: number, tw: number, td: number, y0 = 0, shift: V2 = [0, 0]): void {
  const r = (hw: number, hd: number, y: number, sx: number, sz: number): V3[] => [
    [sx - hw, y, sz - hd],
    [sx + hw, y, sz - hd],
    [sx + hw, y, sz + hd],
    [sx - hw, y, sz + hd],
  ];
  loft(b, [r(w / 2, d / 2, y0, 0, 0), r(tw / 2, td / 2, y0 + h, shift[0], shift[1])], { capStart: true, capEnd: tw > 1e-6 && td > 1e-6 });
}

function chamferRect(hw: number, hd: number, c: number, y: number): V3[] {
  return [
    [-hw + c, y, -hd],
    [hw - c, y, -hd],
    [hw, y, -hd + c],
    [hw, y, hd - c],
    [hw - c, y, hd],
    [-hw + c, y, hd],
    [-hw, y, hd - c],
    [-hw, y, -hd + c],
  ];
}

/** Box with all edges chamfered by `bevel` (a chunky toy look), standing on y0. */
export function bevelBox(b: MeshBuilder, w: number, h: number, d: number, bevel: number, y0 = 0): void {
  const c = Math.min(bevel, w / 2 - 1e-3, d / 2 - 1e-3, h / 2 - 1e-3);
  const hw = w / 2, hd = d / 2;
  const inner = (y: number): V3[] => chamferRect(hw - c, hd - c, 0, y);
  loft(b, [inner(y0), chamferRect(hw, hd, c, y0 + c), chamferRect(hw, hd, c, y0 + h - c), inner(y0 + h)], { capStart: true, capEnd: true });
}

// ------------------------------------------------------------------------------------------------
// Round shapes
// ------------------------------------------------------------------------------------------------

export interface CylinderOptions {
  y0?: number;
  phase?: number;
  capTop?: boolean;
  capBottom?: boolean;
  /** Elliptic footprint: scale on Z. */
  zScale?: number;
}

/** N-sided frustum (cylinder when r0 = r1, cone when r1 = 0). */
export function cylinder(b: MeshBuilder, r0: number, r1: number, h: number, sides: number, o: CylinderOptions = {}): void {
  const y0 = o.y0 ?? 0;
  const zs = o.zScale ?? 1;
  loft(b, [ringXZ(sides, r0, y0, o.phase ?? 0, r0 * zs), ringXZ(sides, r1, y0 + h, o.phase ?? 0, r1 * zs)], {
    capStart: o.capBottom ?? true,
    capEnd: (o.capTop ?? true) && r1 > 1e-6,
  });
}

export function cone(b: MeshBuilder, r: number, h: number, sides: number, o: CylinderOptions = {}): void {
  cylinder(b, r, 0, h, sides, o);
}

/** Square pyramid w x d with apex height h (roof shape), standing on y0. */
export function pyramid(b: MeshBuilder, w: number, d: number, h: number, y0 = 0): void {
  taperedBox(b, w, d, h, 0, 0, y0);
}

/** Surface of revolution of a profile `[radius, y][]` (bottom to top). */
export function lathe(b: MeshBuilder, profile: readonly V2[], sides: number, phase = 0, zScale = 1): void {
  const rings = profile.map(([r, y]) => ringXZ(sides, r, y, phase, r * zScale));
  loft(b, rings, { capStart: (profile[0]?.[0] ?? 0) > 1e-6, capEnd: (profile[profile.length - 1]?.[0] ?? 0) > 1e-6 });
}

/** Low-poly UV sphere centred at the origin. */
export function sphere(b: MeshBuilder, r: number, segs: number, rings: number, phase = 0): void {
  const prof: V2[] = [];
  for (let i = 0; i <= rings; i++) {
    const a = -PI / 2 + (PI * i) / rings;
    prof.push([i === 0 || i === rings ? 0 : r * cos(a), r * sin(a)]);
  }
  lathe(b, prof, segs, phase);
}

// Icosahedron
const T = (1 + Math.sqrt(5)) / 2;
const ICO_V: V3[] = [
  [-1, T, 0], [1, T, 0], [-1, -T, 0], [1, -T, 0],
  [0, -1, T], [0, 1, T], [0, -1, -T], [0, 1, -T],
  [T, 0, -1], [T, 0, 1], [-T, 0, -1], [-T, 0, 1],
].map((v) => vNorm(v));
const ICO_F = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
];

/** Unit icosphere (vertices on the unit sphere) with `subdiv` levels (0 = 20 faces, 1 = 80). */
export function icosphereData(subdiv: number): { verts: V3[]; faces: number[][] } {
  let verts = ICO_V.map((v) => [...v] as V3);
  let faces = ICO_F.map((f) => [...f]);
  for (let s = 0; s < subdiv; s++) {
    const mid = new Map<string, number>();
    const m = (a: number, c: number): number => {
      const k = a < c ? `${a}_${c}` : `${c}_${a}`;
      let i = mid.get(k);
      if (i === undefined) {
        i = verts.length;
        verts.push(vNorm(vScale(vAdd(verts[a]!, verts[c]!), 0.5)));
        mid.set(k, i);
      }
      return i;
    };
    const nf: number[][] = [];
    for (const [a, bb, c] of faces as [number, number, number][]) {
      const ab = m(a, bb), bc = m(bb, c), ca = m(c, a);
      nf.push([a, ab, ca], [bb, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nf;
    verts = verts.slice();
  }
  return { verts, faces };
}

/** Emit a triangle oriented away from `centre`. */
export function triOut(b: MeshBuilder, a: V3, c: V3, d: V3, centre: readonly number[], j?: number): void {
  const n = vCross(vSub(c, a), vSub(d, a));
  const f = vScale(vAdd(vAdd(a, c), d), 1 / 3);
  if (vDot(n, vSub(f, centre)) >= 0) b.tri(a, c, d, j);
  else b.tri(a, d, c, j);
}

export interface BlobOptions {
  subdiv?: number;
  /** Radial displacement amplitude (fraction of radius). */
  roughness?: number;
  /** Scale per axis after displacement. */
  stretch?: V3;
  /** Flatten everything below this fraction of the radius (rocks sit flat). */
  floor?: number;
}

/** Faceted blob: icosphere with seeded per-vertex displacement (rocks, crowns, clouds). */
export function blob(b: MeshBuilder, r: number, rng: Rng, o: BlobOptions = {}): void {
  const { verts, faces } = icosphereData(o.subdiv ?? 1);
  const rough = o.roughness ?? 0.2;
  const s = o.stretch ?? [1, 1, 1];
  const floor = o.floor;
  const pts = verts.map((v) => {
    const k = r * (1 - rough / 2 + rng.float() * rough);
    const p: V3 = [v[0] * k * s[0], v[1] * k * s[1], v[2] * k * s[2]];
    if (floor !== undefined && p[1] < -floor * r) p[1] = -floor * r;
    return p;
  });
  for (const [a, c, d] of faces as [number, number, number][]) triOut(b, pts[a]!, pts[c]!, pts[d]!, [0, (floor !== undefined ? -floor * r : 0) * 0.5, 0]);
}

/** Octahedron-ish gem / diamond crown: `n`-gon girdle with top and bottom apex. */
export function gem(b: MeshBuilder, r: number, top: number, bottom: number, n = 4, phase = 0): void {
  lathe(b, [[0, -bottom], [r, 0], [0, top]], n, phase);
}

// ------------------------------------------------------------------------------------------------
// Extrusions, sweeps, grids
// ------------------------------------------------------------------------------------------------

/** Extrude a 2D polygon (XY plane) along +Z from z0 to z0 + depth. Concave polygons are fine. */
export function extrude(b: MeshBuilder, poly: readonly V2[], depth: number, z0 = 0): void {
  const pts = signedArea2(poly) < 0 ? [...poly].reverse() : [...poly];
  const tris = triangulate(pts);
  const z1 = z0 + depth;
  const jf = b.nextJitter();
  const jb = b.nextJitter();
  for (let t = 0; t < tris.length; t += 3) {
    const a = pts[tris[t]!]!, c = pts[tris[t + 1]!]!, d = pts[tris[t + 2]!]!;
    b.tri([a[0], a[1], z1], [c[0], c[1], z1], [d[0], d[1], z1], jf);
    b.tri([a[0], a[1], z0], [d[0], d[1], z0], [c[0], c[1], z0], jb);
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!, c = pts[(i + 1) % pts.length]!;
    b.quad([a[0], a[1], z0], [c[0], c[1], z0], [c[0], c[1], z1], [a[0], a[1], z1]);
  }
}

/** Gable roof prism: width w (X), ridge height h, length l (Z), centred, base at y0. */
export function gable(b: MeshBuilder, w: number, h: number, l: number, y0 = 0): void {
  b.with(() => {
    b.translate(0, y0, -l / 2);
    extrude(b, [[-w / 2, 0], [w / 2, 0], [0, h]], l);
  });
}

export interface Frame {
  p: V3;
  /** Unit tangent. */
  t: V3;
  /** Unit "right" vector (profile x). */
  r: V3;
  /** Unit "up" vector (profile y). */
  u: V3;
}

/** Frames along a path keeping `up` as close to world +Y as possible, with optional bank (radians, per point). */
export function framesUp(path: readonly V3[], closed = false, bank?: readonly number[]): Frame[] {
  const n = path.length;
  return path.map((p, i) => {
    const prev = path[closed ? (i - 1 + n) % n : Math.max(0, i - 1)]!;
    const next = path[closed ? (i + 1) % n : Math.min(n - 1, i + 1)]!;
    const t = vNorm(vSub(next, prev));
    let r = vCross(t, [0, 1, 0]);
    if (vLen(r) < 1e-6) r = [1, 0, 0];
    r = vNorm(r);
    let u = vNorm(vCross(r, t));
    const a = bank?.[i] ?? 0;
    if (a !== 0) {
      const c = cos(a), s = sin(a);
      const r2 = vAdd(vScale(r, c), vScale(u, s));
      const u2 = vAdd(vScale(u, c), vScale(r, -s));
      r = r2;
      u = u2;
    }
    return { p: [...p] as V3, t, r, u };
  });
}

/** Rotation-minimising (parallel transport) frames along a path (tubes, chains, vines). */
export function framesParallel(path: readonly V3[]): Frame[] {
  const n = path.length;
  const out: Frame[] = [];
  let t0 = vNorm(vSub(path[Math.min(1, n - 1)]!, path[0]!));
  const ref: V3 = Math.abs(t0[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let r = vNorm(vCross(t0, ref));
  for (let i = 0; i < n; i++) {
    const prev = path[Math.max(0, i - 1)]!;
    const next = path[Math.min(n - 1, i + 1)]!;
    const t = vNorm(vSub(next, prev));
    // project previous right onto the plane normal to t
    r = vNorm(vSub(r, vScale(t, vDot(r, t))));
    const u = vCross(r, t);
    out.push({ p: [...path[i]!] as V3, t, r, u: vNorm(u) });
    t0 = t;
  }
  return out;
}

/** Sweep a 2D profile (x = right, y = up) along frames; `scales` per frame scale the profile. */
export function sweep(b: MeshBuilder, frames: readonly Frame[], profile: readonly V2[], opts: LoftOptions & { scales?: readonly number[] } = {}): void {
  const rings = frames.map((f, i) => {
    const s = opts.scales?.[i] ?? 1;
    return profile.map(([x, y]) => vAdd(f.p, vAdd(vScale(f.r, x * s), vScale(f.u, y * s))));
  });
  loft(b, rings, opts);
}

/** Round tube along a path. */
export function tube(b: MeshBuilder, path: readonly V3[], radius: number | readonly number[], sides: number, caps = true): void {
  const frames = framesParallel(path);
  const prof: V2[] = [];
  for (let i = 0; i < sides; i++) prof.push([cos((TAU * i) / sides), sin((TAU * i) / sides)]);
  const scales = typeof radius === "number" ? frames.map(() => radius) : radius;
  sweep(b, frames, prof, { scales, capStart: caps, capEnd: caps });
}

/** Catmull-Rom spline through points (uniform), `per` samples per segment. */
export function catmullRom(points: readonly V3[], per: number, closed: boolean): V3[] {
  const n = points.length;
  const out: V3[] = [];
  const get = (i: number): V3 => (closed ? points[((i % n) + n) % n]! : points[Math.max(0, Math.min(n - 1, i))]!);
  const segs = closed ? n : n - 1;
  for (let s = 0; s < segs; s++) {
    const p0 = get(s - 1), p1 = get(s), p2 = get(s + 1), p3 = get(s + 2);
    for (let k = 0; k < per; k++) {
      const t = k / per;
      const t2 = t * t, t3 = t2 * t;
      const f = (a: number, c: number, d: number, e: number) => 0.5 * (2 * c + (-a + d) * t + (2 * a - 5 * c + 4 * d - e) * t2 + (-a + 3 * c - 3 * d + e) * t3);
      out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1]), f(p0[2], p1[2], p2[2], p3[2])]);
    }
  }
  if (!closed) out.push([...points[n - 1]!] as V3);
  return out;
}

/** Resample a polyline at (approximately) uniform spacing. */
export function resample(path: readonly V3[], spacing: number, closed: boolean): V3[] {
  const pts = closed ? [...path, path[0]!] : [...path];
  const lens: number[] = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1]! + vLen(vSub(pts[i]!, pts[i - 1]!)));
  const total = lens[lens.length - 1]!;
  const n = Math.max(closed ? 3 : 2, Math.round(total / spacing));
  const out: V3[] = [];
  let seg = 0;
  const count = closed ? n : n + 1;
  for (let k = 0; k < count; k++) {
    const d = (total * k) / n;
    while (seg < lens.length - 2 && lens[seg + 1]! < d) seg++;
    const l0 = lens[seg]!, l1 = lens[seg + 1]!;
    const t = l1 > l0 ? (d - l0) / (l1 - l0) : 0;
    const a = pts[seg]!, c = pts[seg + 1]!;
    out.push([a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t, a[2] + (c[2] - a[2]) * t]);
  }
  return out;
}

/** Plane grid w x d centred at the origin with nx x nz cells; `height(x, z)` displaces Y. */
export function grid(b: MeshBuilder, w: number, d: number, nx: number, nz: number, height: (x: number, z: number) => number = () => 0): void {
  const P = (i: number, j: number): V3 => {
    const x = -w / 2 + (w * i) / nx;
    const z = -d / 2 + (d * j) / nz;
    return [x, height(x, z), z];
  };
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const a = P(i, j), c = P(i + 1, j), e = P(i + 1, j + 1), f = P(i, j + 1);
      // CCW seen from +Y: a(-x,-z) -> f(-x,+z) -> e(+x,+z) -> c(+x,-z)
      const jj = b.nextJitter();
      b.tri(a, f, e, jj);
      b.tri(a, e, c, jj);
    }
  }
}

/** Flat disc (n-gon) facing up at height y. */
export function disc(b: MeshBuilder, r: number, n: number, y = 0, phase = 0): void {
  const ring = ringXZ(n, r, y, phase);
  cap(b, ring, newell(ring)[1] < 0);
}

/** Flat annulus facing up. */
export function annulus(b: MeshBuilder, r0: number, r1: number, n: number, y = 0, phase = 0): void {
  const a = ringXZ(n, r0, y, phase), c = ringXZ(n, r1, y, phase);
  for (let i = 0; i < n; i++) {
    const i2 = (i + 1) % n;
    const q = [a[i]!, a[i2]!, c[i2]!, c[i]!];
    if (newell(q)[1] >= 0) b.quad(q[0]!, q[1]!, q[2]!, q[3]!);
    else b.quad(q[3]!, q[2]!, q[1]!, q[0]!);
  }
}

/** Torus-like ring (e.g. a chain link or wheel tyre) in the XY plane. */
export function torus(b: MeshBuilder, R: number, r: number, segs: number, sides: number): void {
  const path: V3[] = [];
  for (let i = 0; i < segs; i++) path.push([R * cos((TAU * i) / segs), R * sin((TAU * i) / segs), 0]);
  const rings = path.map((p, i) => {
    const t: V3 = [-sin((TAU * i) / segs), cos((TAU * i) / segs), 0];
    const out = vNorm(p);
    const z: V3 = [0, 0, 1];
    void t;
    const ring: V3[] = [];
    for (let k = 0; k < sides; k++) {
      const a = (TAU * k) / sides;
      ring.push(vAdd(p, vAdd(vScale(out, r * cos(a)), vScale(z, r * sin(a)))));
    }
    return ring;
  });
  loft(b, rings, { loop: true });
}
