/**
 * Pure low-poly geometry builders producing flat-shaded `MeshPart`s (unindexed triangles,
 * per-face normals, RGBA8 vertex colours). No engine imports: usable in tests and workers.
 */
import type { MeshData, MeshPart, Vec3 } from "./sources";
import { hexToRgb } from "./palette";

export type V3 = readonly [number, number, number];
export type Rgb = readonly [number, number, number];

/** Affine transform: row-major 3x3 linear part + translation. */
export interface Xf {
  m: readonly number[];
  t: V3;
}

export const IDENTITY_XF: Xf = { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };

function mul3(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    let s = 0;
    for (let k = 0; k < 3; k++) s += (a[r * 3 + k] as number) * (b[k * 3 + c] as number);
    o[r * 3 + c] = s;
  }
  return o;
}

/** Translate, then rotate (Euler degrees applied Y * X * Z like the protocol's YXZ), then scale. */
export function xf(t: V3 = [0, 0, 0], rotDeg: V3 = [0, 0, 0], s: V3 | number = 1): Xf {
  const [ax, ay, az] = rotDeg.map((d) => (d * Math.PI) / 180) as [number, number, number];
  const rx = [1, 0, 0, 0, Math.cos(ax), -Math.sin(ax), 0, Math.sin(ax), Math.cos(ax)];
  const ry = [Math.cos(ay), 0, Math.sin(ay), 0, 1, 0, -Math.sin(ay), 0, Math.cos(ay)];
  const rz = [Math.cos(az), -Math.sin(az), 0, Math.sin(az), Math.cos(az), 0, 0, 0, 1];
  const sc = typeof s === "number" ? [s, s, s] : s;
  const sm = [sc[0], 0, 0, 0, sc[1], 0, 0, 0, sc[2]];
  return { m: mul3(mul3(mul3(ry, rx), rz), sm), t };
}

/** a ∘ b: apply b first, then a. */
export function composeXf(a: Xf, b: Xf): Xf {
  const m = mul3(a.m, b.m);
  const t = applyXf(a, b.t);
  return { m, t };
}

export function applyXf(x: Xf, p: V3): [number, number, number] {
  const m = x.m;
  return [
    (m[0] as number) * p[0] + (m[1] as number) * p[1] + (m[2] as number) * p[2] + x.t[0],
    (m[3] as number) * p[0] + (m[4] as number) * p[1] + (m[5] as number) * p[2] + x.t[1],
    (m[6] as number) * p[0] + (m[7] as number) * p[1] + (m[8] as number) * p[2] + x.t[2],
  ];
}

function hashFloat(n: number): number {
  let x = (n * 0x9e3779b1) | 0;
  x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return ((x >>> 0) % 10000) / 10000;
}

export interface PartOptions {
  vertexColourOnly?: boolean;
  finish?: MeshPart["finish"];
  /** Max per-face lightness jitter (10.5: up to 6%). */
  facetJitter?: number;
}

export class PartBuilder {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  private colour: Rgb = [1, 1, 1];
  private faceCount = 0;
  private stack: Xf[] = [IDENTITY_XF];

  constructor(
    readonly name: string,
    readonly slot: string,
    readonly opts: PartOptions = {},
  ) {}

  get currentColour(): Rgb {
    return this.colour;
  }

  get xform(): Xf {
    return this.stack[this.stack.length - 1] as Xf;
  }

  push(x: Xf): this {
    this.stack.push(composeXf(this.xform, x));
    return this;
  }

  pop(): this {
    if (this.stack.length > 1) this.stack.pop();
    return this;
  }

  setColour(c: Rgb | string): this {
    this.colour = typeof c === "string" ? hexToRgb(c) : c;
    return this;
  }

  /** Grey multiplier (for slot-tinted parts). */
  setShade(s: number): this {
    this.colour = [s, s, s];
    return this;
  }

  tri(a: V3, b: V3, c: V3, colour?: Rgb): this {
    const x = this.xform;
    const pa = applyXf(x, a);
    const pb = applyXf(x, b);
    const pc = applyXf(x, c);
    // Skip degenerate triangles (lathe poles).
    const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
    const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz < 1e-14) return this;
    const jitter = this.opts.facetJitter ?? 0.05;
    const j = 1 + (hashFloat(this.faceCount++ + this.name.length * 7919) - 0.5) * 2 * jitter;
    const c0 = colour ?? this.colour;
    const r = Math.max(0, Math.min(1, c0[0] * j));
    const g = Math.max(0, Math.min(1, c0[1] * j));
    const bl = Math.max(0, Math.min(1, c0[2] * j));
    for (const p of [pa, pb, pc]) {
      this.pos.push(p[0], p[1], p[2]);
      this.col.push(r, g, bl);
    }
    return this;
  }

  quad(a: V3, b: V3, c: V3, d: V3, colour?: Rgb): this {
    this.tri(a, b, c, colour);
    this.tri(a, c, d, colour);
    return this;
  }

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  build(): MeshPart {
    const n = this.pos.length / 3;
    const positions = new Float32Array(this.pos);
    const normals = new Float32Array(n * 3);
    for (let i = 0; i < n; i += 3) {
      const o = i * 3;
      const ux = (positions[o + 3] as number) - (positions[o] as number);
      const uy = (positions[o + 4] as number) - (positions[o + 1] as number);
      const uz = (positions[o + 5] as number) - (positions[o + 2] as number);
      const vx = (positions[o + 6] as number) - (positions[o] as number);
      const vy = (positions[o + 7] as number) - (positions[o + 1] as number);
      const vz = (positions[o + 8] as number) - (positions[o + 2] as number);
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
      for (let k = 0; k < 3; k++) {
        normals[o + k * 3] = nx;
        normals[o + k * 3 + 1] = ny;
        normals[o + k * 3 + 2] = nz;
      }
    }
    const colors = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      colors[i * 4] = Math.round((this.col[i * 3] as number) * 255);
      colors[i * 4 + 1] = Math.round((this.col[i * 3 + 1] as number) * 255);
      colors[i * 4 + 2] = Math.round((this.col[i * 3 + 2] as number) * 255);
      colors[i * 4 + 3] = 255;
    }
    const part: MeshPart = { name: this.name, positions, normals, colors, slot: this.slot };
    if (this.opts.vertexColourOnly) part.vertexColourOnly = true;
    if (this.opts.finish) part.finish = this.opts.finish;
    return part;
  }
}

// ---------------------------------------------------------------------------------------------
// Primitives (all emit counter-clockwise front faces, viewed from outside)
// ---------------------------------------------------------------------------------------------

/**
 * Surface of revolution around +Y. `profile` is [radius, y] from bottom to top; radius 0 makes a pole.
 * `sides` facets around; `phaseDeg` rotates the first facet (45 with 4 sides = a square box).
 */
export function lathe(b: PartBuilder, profile: readonly (readonly [number, number])[], sides: number, phaseDeg = 0, shadeTopBottom = true): void {
  const ring = (r: number, y: number): V3[] => {
    const out: V3[] = [];
    for (let s = 0; s < sides; s++) {
      const a = ((s / sides) * 360 + phaseDeg) * (Math.PI / 180);
      out.push([Math.sin(a) * r, y, Math.cos(a) * r]);
    }
    return out;
  };
  const base = b.currentColour;
  for (let k = 0; k < profile.length - 1; k++) {
    const [r0, y0] = profile[k] as readonly [number, number];
    const [r1, y1] = profile[k + 1] as readonly [number, number];
    const lo = ring(r0, y0);
    const hi = ring(r1, y1);
    for (let s = 0; s < sides; s++) {
      const s1 = (s + 1) % sides;
      const a = lo[s] as V3, bb = lo[s1] as V3, c = hi[s1] as V3, d = hi[s] as V3;
      // Outward winding (verified: side normals point away from the axis, caps point up/down).
      const shade = shadeTopBottom && y1 === y0 && r1 > r0 ? ([base[0] * 0.8, base[1] * 0.8, base[2] * 0.8] as Rgb) : base;
      b.tri(a, bb, c, shade);
      b.tri(a, c, d, shade);
    }
  }
}

/** Closed cylinder / prism / frustum between y0 and y1. */
export function prism(b: PartBuilder, rBottom: number, rTop: number, y0: number, y1: number, sides: number, phaseDeg = 0): void {
  const profile: [number, number][] = [[0, y0], [rBottom, y0], [rTop, y1]];
  if (rTop > 0) profile.push([0, y1]);
  lathe(b, profile, sides, phaseDeg);
}

export function cone(b: PartBuilder, r: number, y0: number, y1: number, sides: number, phaseDeg = 0): void {
  lathe(b, [[0, y0], [r, y0], [0, y1]], sides, phaseDeg);
}

/** Axis-aligned box. */
export function box(b: PartBuilder, min: V3, max: V3, shadeSides = true): void {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const c = b.currentColour;
  const side = shadeSides ? ([c[0] * 0.92, c[1] * 0.92, c[2] * 0.92] as Rgb) : c;
  const bottom = shadeSides ? ([c[0] * 0.8, c[1] * 0.8, c[2] * 0.8] as Rgb) : c;
  // +Y top
  b.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], c);
  // -Y bottom
  b.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], bottom);
  // +Z front
  b.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], c);
  // -Z back
  b.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], side);
  // +X
  b.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], side);
  // -X
  b.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], c);
}

const ICO_T = (1 + Math.sqrt(5)) / 2;
const ICO_V: V3[] = [
  [-1, ICO_T, 0], [1, ICO_T, 0], [-1, -ICO_T, 0], [1, -ICO_T, 0],
  [0, -1, ICO_T], [0, 1, ICO_T], [0, -1, -ICO_T], [0, 1, -ICO_T],
  [ICO_T, 0, -1], [ICO_T, 0, 1], [-ICO_T, 0, -1], [-ICO_T, 0, 1],
].map((v) => {
  const [x, y, z] = v as [number, number, number];
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l] as V3;
});
const ICO_F: [number, number, number][] = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
];

/** Icosahedron (20 faces) centred at `c`, radii per axis. */
export function icosphere(b: PartBuilder, c: V3, r: V3, lightSide?: { lit: Rgb; shade: Rgb; dir: V3 }): void {
  for (const [i, j, k] of ICO_F) {
    const p = [ICO_V[i] as V3, ICO_V[j] as V3, ICO_V[k] as V3].map((v) => [c[0] + v[0] * r[0], c[1] + v[1] * r[1], c[2] + v[2] * r[2]] as V3);
    let colour: Rgb | undefined;
    if (lightSide) {
      const cx = ((ICO_V[i] as V3)[0] + (ICO_V[j] as V3)[0] + (ICO_V[k] as V3)[0]) / 3;
      const cy = ((ICO_V[i] as V3)[1] + (ICO_V[j] as V3)[1] + (ICO_V[k] as V3)[1]) / 3;
      const cz = ((ICO_V[i] as V3)[2] + (ICO_V[j] as V3)[2] + (ICO_V[k] as V3)[2]) / 3;
      const d = cx * lightSide.dir[0] + cy * lightSide.dir[1] + cz * lightSide.dir[2];
      colour = d > 0.05 ? lightSide.lit : lightSide.shade;
    }
    b.tri(p[0] as V3, p[1] as V3, p[2] as V3, colour);
  }
}

/** Octahedron (diamond) centred at `c`. */
export function octahedron(b: PartBuilder, c: V3, r: V3, colours?: { top: Rgb; bottom: Rgb }): void {
  const top: V3 = [c[0], c[1] + r[1], c[2]];
  const bot: V3 = [c[0], c[1] - r[1], c[2]];
  const ring: V3[] = [
    [c[0] + r[0], c[1], c[2]],
    [c[0], c[1], c[2] + r[2]],
    [c[0] - r[0], c[1], c[2]],
    [c[0], c[1], c[2] - r[2]],
  ];
  for (let s = 0; s < 4; s++) {
    const a = ring[s] as V3;
    const n = ring[(s + 1) % 4] as V3;
    b.tri(a, top, n, colours?.top);
    b.tri(a, n, bot, colours?.bottom);
  }
}

/** Extrude a 2D polygon (x right, y up, convex or star-shaped around its centroid) along -Z by `depth`. */
export function extrudePolygon(b: PartBuilder, pts: readonly (readonly [number, number])[], depth: number): void {
  let cx = 0, cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= pts.length;
  cy /= pts.length;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i] as readonly [number, number];
    const [x1, y1] = pts[(i + 1) % n] as readonly [number, number];
    // Back face (towards -Z), seen from -Z: clockwise in XY becomes CCW.
    b.tri([cx, cy, -depth], [x1, y1, -depth], [x0, y0, -depth]);
    // Side
    b.quad([x0, y0, 0], [x0, y0, -depth], [x1, y1, -depth], [x1, y1, 0]);
  }
}

export function partsBounds(parts: readonly MeshPart[]): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    const a = p.positions;
    for (let i = 0; i < a.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = a[i + k] as number;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

export function meshData(builders: readonly PartBuilder[]): MeshData {
  const parts = builders.filter((b) => b.vertexCount > 0).map((b) => b.build());
  return { parts, bounds: partsBounds(parts) };
}

/** Multiply vertex colours by a vertical gradient (base `baseFactor`, top 1): grounds tall objects (10.5). */
export function verticalGradient(part: MeshPart, baseFactor = 0.88): void {
  if (!part.colors) return;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 1; i < part.positions.length; i += 3) {
    const y = part.positions[i] as number;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const span = y1 - y0 || 1;
  for (let v = 0; v < part.positions.length / 3; v++) {
    const t = ((part.positions[v * 3 + 1] as number) - y0) / span;
    const f = baseFactor + (1 - baseFactor) * t;
    for (let k = 0; k < 3; k++) part.colors[v * 4 + k] = Math.round((part.colors[v * 4 + k] as number) * f);
  }
}

/** Uniformly fit a mesh's bounds into target bounds (keeps aspect; bottom-aligned, XZ-centred). */
export function fitTransform(from: { min: V3; max: V3 }, to: { min: V3; max: V3 }, uniform = false): Xf {
  const sx = (to.max[0] - to.min[0]) / Math.max(1e-6, from.max[0] - from.min[0]);
  const sy = (to.max[1] - to.min[1]) / Math.max(1e-6, from.max[1] - from.min[1]);
  const sz = (to.max[2] - to.min[2]) / Math.max(1e-6, from.max[2] - from.min[2]);
  const s: V3 = uniform ? ((k) => [k, k, k] as V3)(Math.min(sx, sy, sz)) : [sx, sy, sz];
  const fc: V3 = [(from.min[0] + from.max[0]) / 2, from.min[1], (from.min[2] + from.max[2]) / 2];
  const tc: V3 = [(to.min[0] + to.max[0]) / 2, to.min[1], (to.min[2] + to.max[2]) / 2];
  return { m: [s[0], 0, 0, 0, s[1], 0, 0, 0, s[2]], t: [tc[0] - fc[0] * s[0], tc[1] - fc[1] * s[1], tc[2] - fc[2] * s[2]] };
}

/** Apply an affine transform to a part in place (positions and normals). */
export function transformPart(part: MeshPart, x: Xf): void {
  const p = part.positions;
  for (let i = 0; i < p.length; i += 3) {
    const q = applyXf(x, [p[i] as number, p[i + 1] as number, p[i + 2] as number]);
    p[i] = q[0];
    p[i + 1] = q[1];
    p[i + 2] = q[2];
  }
  if (part.normals) {
    // Normal matrix for diagonal-ish transforms: inverse-transpose approximated by recomputing per face.
    const n = part.normals;
    for (let i = 0; i < p.length; i += 9) {
      const ux = (p[i + 3] as number) - (p[i] as number), uy = (p[i + 4] as number) - (p[i + 1] as number), uz = (p[i + 5] as number) - (p[i + 2] as number);
      const vx = (p[i + 6] as number) - (p[i] as number), vy = (p[i + 7] as number) - (p[i + 1] as number), vz = (p[i + 8] as number) - (p[i + 2] as number);
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      for (let k = 0; k < 3; k++) {
        n[i + k * 3] = nx;
        n[i + k * 3 + 1] = ny;
        n[i + k * 3 + 2] = nz;
      }
    }
  }
}

/** Polygon helpers for glyphs. */
export function regularPolygon(n: number, r: number, phaseDeg = 90): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = ((i / n) * 360 + phaseDeg) * (Math.PI / 180);
    out.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return out;
}

export function starPolygon(points: number, rOuter: number, rInner: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? rOuter : rInner;
    const a = ((i / (points * 2)) * 360 + 90) * (Math.PI / 180);
    out.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return out;
}
