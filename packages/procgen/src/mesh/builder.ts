/**
 * MeshBuilder: accumulates flat-shaded triangles per material with a transform stack, per-face
 * lightness jitter (seeded) and an optional vertical grounding gradient. `build()` dedupes exact
 * duplicate vertices (same position, face normal and colour), so a planar quad costs 4 vertices.
 */
import { type Rng, createRng } from "@buildparty/simulation";
import { hexToRgb, type RGB } from "../util/colour.js";
import { type Mat, IDENTITY, apply, det, fromQuat, mul, rotationX, rotationY, rotationZ, scaling, translation, vCross, vLen, vSub } from "./matrix.js";
import { type Bounds, type MaterialDef, type MeshData, type MeshGroup, type V3, emptyBounds } from "./types.js";

interface GroupAcc {
  key: string;
  /** xyz per vertex, 3 vertices per triangle. */
  pos: number[];
  /** r,g,b per triangle (0..1 floats, the face colour multiplier). */
  col: number[];
}

export interface BuildOptions {
  /**
   * Vertical grounding gradient (spec 10.5): vertex colour multiplier `base` at the bottom of the
   * mesh rising to 1 at `height` metres above it. `false` disables it.
   */
  gradient?: { base: number; height: number } | false;
}

/** Minimum triangle area (m^2) kept; anything smaller is a degenerate sliver and is dropped. */
export const DEGENERATE_AREA = 1e-7;

export class MeshBuilder {
  readonly rng: Rng;
  /** Per-face lightness jitter amplitude (fraction). Spec: adjacent facets differ by up to 6%. */
  jitterAmount = 0.035;
  readonly materials: Record<string, MaterialDef> = {};
  private readonly groups = new Map<string, GroupAcc>();
  private current: GroupAcc | null = null;
  private m: Mat = IDENTITY.slice();
  private flip = false;
  private readonly stack: { m: Mat; flip: boolean; tint: RGB }[] = [];
  private tint: RGB = [1, 1, 1];
  /** Level of detail: 1 = full, lower = fewer segments (see {@link seg}). */
  detail = 1;
  /**
   * LOD level index (0 = full, 1, 2 = coarsest). Builders drop small details by level:
   * level >= 1 drops tiny props (sills, loopholes, icicle density), level >= 2 drops crenellations,
   * pinnacles, banners and other silhouette-irrelevant pieces (see `recipes/kit.ts`).
   */
  lod = 0;

  constructor(seed: number | string | Rng = 1) {
    this.rng = typeof seed === "object" ? seed : createRng(seed);
  }

  /**
   * Segment count scaled by the LOD detail factor (never below `min`). At LOD level >= 2 the floor
   * itself is relaxed to ~60% of `min` (never below 3, never above `min`), so round parts keep
   * getting coarser instead of clamping to the same count as LOD1.
   */
  seg(n: number, min = 3): number {
    const floor = this.lod >= 2 ? Math.min(min, Math.max(3, Math.round(min * 0.6))) : min;
    return Math.max(floor, Math.round(n * this.detail));
  }

  /** Register (if `def` given) and switch to a material. */
  mat(key: string, def?: MaterialDef): this {
    if (def) this.materials[key] = def;
    if (!this.materials[key]) throw new Error(`material '${key}' not registered`);
    let g = this.groups.get(key);
    if (!g) {
      g = { key, pos: [], col: [] };
      this.groups.set(key, g);
    }
    this.current = g;
    this.tint = [1, 1, 1];
    return this;
  }

  /** Vertex colour multiplier for following faces (`#hex` or sRGB floats). */
  colour(c: string | readonly number[]): this {
    this.tint = typeof c === "string" ? hexToRgb(c) : [c[0]!, c[1]!, c[2]!];
    return this;
  }
  /** Grey multiplier shortcut (darken / lighten the current material). */
  grey(v: number): this {
    this.tint = [v, v, v];
    return this;
  }

  push(): this {
    this.stack.push({ m: this.m.slice(), flip: this.flip, tint: [...this.tint] as RGB });
    return this;
  }
  pop(): this {
    const s = this.stack.pop();
    if (!s) throw new Error("transform stack underflow");
    this.m = s.m;
    this.flip = s.flip;
    this.tint = s.tint;
    return this;
  }
  /** Run `fn` inside push/pop. */
  with(fn: () => void): this {
    this.push();
    try {
      fn();
    } finally {
      this.pop();
    }
    return this;
  }
  transform(t: Readonly<Mat>): this {
    this.m = mul(this.m, t);
    this.flip = det(this.m) < 0;
    return this;
  }
  translate(x: number, y: number, z: number): this {
    return this.transform(translation(x, y, z));
  }
  rotateX(a: number): this {
    return this.transform(rotationX(a));
  }
  rotateY(a: number): this {
    return this.transform(rotationY(a));
  }
  rotateZ(a: number): this {
    return this.transform(rotationZ(a));
  }
  rotateQ(q: readonly number[]): this {
    return this.transform(fromQuat(q));
  }
  scale(x: number, y = x, z = x): this {
    return this.transform(scaling(x, y, z));
  }
  /** Current transform (copy). */
  matrix(): Mat {
    return this.m.slice();
  }

  private face(j: number): RGB {
    return [this.tint[0] * j, this.tint[1] * j, this.tint[2] * j];
  }

  /** Draw jitter for one face (or a group of coplanar faces sharing it). */
  nextJitter(): number {
    // Darken-only so white multipliers never clip: facets span [1 - 2a, 1] (6-7% lightness).
    return 1 - this.rng.float() * 2 * this.jitterAmount;
  }

  /** Triangle in local space, counter-clockwise seen from the front. */
  tri(a: readonly number[], b: readonly number[], c: readonly number[], j?: number): this {
    const g = this.current;
    if (!g) throw new Error("call mat() before emitting geometry");
    let pa = apply(this.m, a);
    let pb = apply(this.m, b);
    const pc = apply(this.m, c);
    if (this.flip) [pa, pb] = [pb, pa];
    const n = vCross(vSub(pb, pa), vSub(pc, pa));
    if (!(vLen(n) * 0.5 > DEGENERATE_AREA)) return this;
    g.pos.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2], pc[0], pc[1], pc[2]);
    const col = this.face(j ?? this.nextJitter());
    g.col.push(col[0], col[1], col[2]);
    return this;
  }

  /** Planar quad a-b-c-d (CCW from the front); both triangles share one jitter value. */
  quad(a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[], j?: number): this {
    const jj = j ?? this.nextJitter();
    this.tri(a, b, c, jj);
    this.tri(a, c, d, jj);
    return this;
  }

  /** Convex polygon as a fan (CCW from the front). */
  poly(pts: readonly (readonly number[])[], j?: number): this {
    const jj = j ?? this.nextJitter();
    for (let i = 1; i + 1 < pts.length; i++) this.tri(pts[0]!, pts[i]!, pts[i + 1]!, jj);
    return this;
  }

  /** Triangles emitted so far (all groups). */
  triangleCount(): number {
    let n = 0;
    for (const g of this.groups.values()) n += g.col.length / 3;
    return n;
  }

  isEmpty(): boolean {
    return this.triangleCount() === 0;
  }

  build(opts: BuildOptions = {}): MeshData {
    const positions: number[] = [];
    const normals: number[] = [];
    const colours: number[] = [];
    const indices: number[] = [];
    const groups: MeshGroup[] = [];
    const bounds: Bounds = emptyBounds();
    const keys = [...this.groups.keys()].sort();
    for (const key of keys) {
      const g = this.groups.get(key)!;
      for (let i = 0; i < g.pos.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          const v = g.pos[i + k]!;
          if (v < bounds.min[k]!) bounds.min[k] = v;
          if (v > bounds.max[k]!) bounds.max[k] = v;
        }
      }
    }
    const grad = opts.gradient === undefined ? { base: 0.88, height: 3 } : opts.gradient;
    const baseY = bounds.min[1];
    const used: string[] = [];
    for (const key of keys) {
      const g = this.groups.get(key)!;
      if (g.col.length === 0) continue;
      used.push(key);
      const vertexStart = positions.length / 3;
      const indexStart = indices.length;
      const seen = new Map<string, number>();
      const triCount = g.col.length / 3;
      for (let t = 0; t < triCount; t++) {
        const o = t * 9;
        const a: V3 = [g.pos[o]!, g.pos[o + 1]!, g.pos[o + 2]!];
        const b: V3 = [g.pos[o + 3]!, g.pos[o + 4]!, g.pos[o + 5]!];
        const c: V3 = [g.pos[o + 6]!, g.pos[o + 7]!, g.pos[o + 8]!];
        const n = vCross(vSub(b, a), vSub(c, a));
        const l = vLen(n);
        const nx = Math.fround(n[0] / l), ny = Math.fround(n[1] / l), nz = Math.fround(n[2] / l);
        for (const p of [a, b, c]) {
          let f = 1;
          if (grad) {
            const h = (p[1] - baseY) / grad.height;
            f = grad.base + (1 - grad.base) * (h < 0 ? 0 : h > 1 ? 1 : h);
          }
          const r = u8(g.col[t * 3]! * f), gg = u8(g.col[t * 3 + 1]! * f), bb = u8(g.col[t * 3 + 2]! * f);
          const px = Math.fround(p[0]), py = Math.fround(p[1]), pz = Math.fround(p[2]);
          const k = `${px},${py},${pz},${nx},${ny},${nz},${r},${gg},${bb}`;
          let idx = seen.get(k);
          if (idx === undefined) {
            idx = positions.length / 3;
            seen.set(k, idx);
            positions.push(px, py, pz);
            normals.push(nx, ny, nz);
            colours.push(r, gg, bb, 255);
          }
          indices.push(idx);
        }
      }
      groups.push({ material: key, vertexStart, vertexCount: positions.length / 3 - vertexStart, indexStart, indexCount: indices.length - indexStart });
    }
    const materials: Record<string, MaterialDef> = {};
    for (const k of used) materials[k] = this.materials[k]!;
    if (groups.length === 0) return emptyMesh();
    return {
      positions: new Float32Array(positions),
      normals: new Float32Array(normals),
      colours: new Uint8Array(colours),
      indices: new Uint32Array(indices),
      groups,
      materials,
      bounds: { min: bounds.min.map(Math.fround) as V3, max: bounds.max.map(Math.fround) as V3 },
    };
  }
}

function u8(v: number): number {
  const x = Math.round(v * 255);
  return x < 0 ? 0 : x > 255 ? 255 : x;
}

export function emptyMesh(): MeshData {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colours: new Uint8Array(0),
    indices: new Uint32Array(0),
    groups: [],
    materials: {},
    bounds: { min: [0, 0, 0], max: [0, 0, 0] },
  };
}
