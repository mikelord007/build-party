/**
 * Mesh processing for imported models (pure JS, deterministic):
 *  - weld: merge vertices closer than a tolerance (quantised grid), drop degenerate and duplicate
 *    triangles; colours become per-face (flat, low-poly house style);
 *  - vertex-clustering decimation to a triangle budget (Rossignac-Borrel): binary search over the
 *    grid resolution, cell representative = mean of its vertices, collapsed and duplicate faces
 *    removed, merged face colours averaged;
 *  - convex hull (incremental, with horizon search) for collision proxies;
 *  - conversion to procgen `MeshData` (flat normals, one group per material).
 */
import type { MaterialDef, MeshData } from "@buildparty/procgen";

export interface IndexedMesh {
  /** xyz per vertex. */
  positions: Float64Array;
  /** 3 vertex indices per triangle. */
  tris: Uint32Array;
  /** sRGB RGBA8 per triangle. */
  faceColours: Uint8Array;
  /** Material index per triangle. */
  faceMaterial: Uint16Array;
}

export interface Bounds3 {
  min: [number, number, number];
  max: [number, number, number];
}

export function boundsOf(p: ArrayLike<number>): Bounds3 | null {
  if (p.length < 3) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  return { min, max };
}

function triArea2(p: Float64Array, a: number, b: number, c: number): number {
  const ax = p[b * 3]! - p[a * 3]!, ay = p[b * 3 + 1]! - p[a * 3 + 1]!, az = p[b * 3 + 2]! - p[a * 3 + 2]!;
  const bx = p[c * 3]! - p[a * 3]!, by = p[c * 3 + 1]! - p[a * 3 + 1]!, bz = p[c * 3 + 2]! - p[a * 3 + 2]!;
  const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
  return Math.sqrt(x * x + y * y + z * z);
}

function sortedKey(a: number, b: number, c: number): string {
  const lo = Math.min(a, b, c), hi = Math.max(a, b, c);
  return `${lo},${a + b + c - lo - hi},${hi}`;
}

/** Weld a triangle soup (9 floats / 12 colour bytes per triangle). */
export function weld(positions: Float32Array, vertexColours: Uint8Array, material: Uint16Array, tolerance: number): { mesh: IndexedMesh; verticesBefore: number; degenerate: number; duplicates: number } {
  const tri = positions.length / 9;
  const q = tolerance > 0 ? 1 / tolerance : 1e6;
  const map = new Map<string, number>();
  const pos: number[] = [];
  const idx = new Uint32Array(tri * 3);
  for (let v = 0; v < tri * 3; v++) {
    const x = positions[v * 3]!, y = positions[v * 3 + 1]!, z = positions[v * 3 + 2]!;
    const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
    let id = map.get(key);
    if (id === undefined) {
      id = pos.length / 3;
      map.set(key, id);
      pos.push(x, y, z);
    }
    idx[v] = id;
  }
  const P = new Float64Array(pos);
  const outTris: number[] = [];
  const outCol: number[] = [];
  const outMat: number[] = [];
  const seen = new Set<string>();
  let degenerate = 0, duplicates = 0;
  const eps = (tolerance > 0 ? tolerance : 1e-9) ** 2 * 1e-3;
  for (let t = 0; t < tri; t++) {
    const a = idx[t * 3]!, b = idx[t * 3 + 1]!, c = idx[t * 3 + 2]!;
    if (a === b || b === c || a === c || triArea2(P, a, b, c) <= eps) {
      degenerate++;
      continue;
    }
    const k = sortedKey(a, b, c);
    if (seen.has(k)) {
      duplicates++;
      continue;
    }
    seen.add(k);
    outTris.push(a, b, c);
    let r = 0, g = 0, bl = 0, al = 0;
    for (let j = 0; j < 3; j++) {
      r += vertexColours[t * 12 + j * 4]!;
      g += vertexColours[t * 12 + j * 4 + 1]!;
      bl += vertexColours[t * 12 + j * 4 + 2]!;
      al += vertexColours[t * 12 + j * 4 + 3]!;
    }
    outCol.push(Math.round(r / 3), Math.round(g / 3), Math.round(bl / 3), Math.round(al / 3));
    outMat.push(material[t]!);
  }
  return {
    mesh: { positions: P, tris: new Uint32Array(outTris), faceColours: new Uint8Array(outCol), faceMaterial: new Uint16Array(outMat) },
    verticesBefore: tri * 3,
    degenerate,
    duplicates,
  };
}

/** One clustering pass at grid resolution `n` along the longest axis. */
export function clusterOnce(m: IndexedMesh, n: number): IndexedMesh {
  const b = boundsOf(m.positions)!;
  const ext = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
  const longest = Math.max(...ext) || 1;
  const cell = longest / n;
  const dims = ext.map((e) => Math.max(1, Math.ceil(e / cell + 1e-9)));
  const vCount = m.positions.length / 3;
  const cellOf = new Int32Array(vCount);
  const cellIndex = new Map<number, number>();
  const sums: number[] = [];
  const counts: number[] = [];
  for (let v = 0; v < vCount; v++) {
    const cx = Math.min(dims[0]! - 1, Math.floor((m.positions[v * 3]! - b.min[0]) / cell));
    const cy = Math.min(dims[1]! - 1, Math.floor((m.positions[v * 3 + 1]! - b.min[1]) / cell));
    const cz = Math.min(dims[2]! - 1, Math.floor((m.positions[v * 3 + 2]! - b.min[2]) / cell));
    const key = (cz * dims[1]! + cy) * dims[0]! + cx;
    let ci = cellIndex.get(key);
    if (ci === undefined) {
      ci = counts.length;
      cellIndex.set(key, ci);
      counts.push(0);
      sums.push(0, 0, 0);
    }
    cellOf[v] = ci;
    counts[ci]!++;
    sums[ci * 3]! += m.positions[v * 3]!;
    sums[ci * 3 + 1]! += m.positions[v * 3 + 1]!;
    sums[ci * 3 + 2]! += m.positions[v * 3 + 2]!;
  }
  const rep = new Float64Array(counts.length * 3);
  for (let c = 0; c < counts.length; c++) for (let k = 0; k < 3; k++) rep[c * 3 + k] = sums[c * 3 + k]! / counts[c]!;
  const tris: number[] = [];
  const col: number[][] = [];
  const mat: number[] = [];
  const byKey = new Map<string, number>();
  for (let t = 0; t < m.tris.length / 3; t++) {
    const a = cellOf[m.tris[t * 3]!]!, bb = cellOf[m.tris[t * 3 + 1]!]!, c = cellOf[m.tris[t * 3 + 2]!]!;
    if (a === bb || bb === c || a === c) continue;
    if (triArea2(rep, a, bb, c) <= 1e-14) continue;
    const k = sortedKey(a, bb, c);
    const fc = [m.faceColours[t * 4]!, m.faceColours[t * 4 + 1]!, m.faceColours[t * 4 + 2]!, m.faceColours[t * 4 + 3]!, 1];
    const prev = byKey.get(k);
    if (prev !== undefined) {
      const pc = col[prev]!;
      for (let j = 0; j < 4; j++) pc[j]! += fc[j]!;
      pc[4]!++;
      continue;
    }
    byKey.set(k, mat.length);
    tris.push(a, bb, c);
    col.push(fc);
    mat.push(m.faceMaterial[t]!);
  }
  // Compact vertices.
  const remap = new Int32Array(counts.length).fill(-1);
  const pos: number[] = [];
  const outTris = new Uint32Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    const c = tris[i]!;
    if (remap[c] === -1) {
      remap[c] = pos.length / 3;
      pos.push(rep[c * 3]!, rep[c * 3 + 1]!, rep[c * 3 + 2]!);
    }
    outTris[i] = remap[c]!;
  }
  const faceColours = new Uint8Array(col.length * 4);
  col.forEach((c, i) => {
    for (let j = 0; j < 4; j++) faceColours[i * 4 + j] = Math.round(c[j]! / c[4]!);
  });
  return { positions: new Float64Array(pos), tris: outTris, faceColours, faceMaterial: new Uint16Array(mat) };
}

/** Decimate to at most `budget` triangles. Returns null when even a 1-cell grid cannot reach it. */
export function decimateToBudget(m: IndexedMesh, budget: number, check?: () => void): { mesh: IndexedMesh; gridCells: number } | null {
  if (m.tris.length / 3 <= budget) return { mesh: m, gridCells: 0 };
  let lo = 1, hi = 1024;
  let best: { mesh: IndexedMesh; gridCells: number } | null = null;
  while (lo <= hi) {
    check?.();
    const mid = (lo + hi) >> 1;
    const r = clusterOnce(m, mid);
    const t = r.tris.length / 3;
    if (t <= budget && t > 0) {
      best = { mesh: r, gridCells: mid };
      lo = mid + 1;
    } else if (t === 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Convex hull
// ---------------------------------------------------------------------------------------------

export interface Hull {
  positions: number[];
  indices: number[];
}

/** Incremental 3D convex hull. Returns null for degenerate (flat / collinear) input. */
export function convexHull(points: ArrayLike<number>, maxPoints = 4096): Hull | null {
  // Reduce to at most maxPoints: per grid cell keep the point farthest from the centroid.
  const n0 = points.length / 3;
  if (n0 < 4) return null;
  const b = boundsOf(points)!;
  const ext = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  if (!(ext > 0)) return null;
  const centre = [0, 1, 2].map((k) => (b.min[k]! + b.max[k]!) / 2);
  let pts: number[] = [];
  {
    const g = n0 > maxPoints ? Math.max(2, Math.floor(Math.cbrt(maxPoints))) : 0;
    const best = new Map<string, { i: number; d: number }>();
    for (let i = 0; i < n0; i++) {
      const x = points[i * 3]!, y = points[i * 3 + 1]!, z = points[i * 3 + 2]!;
      const key = g ? `${Math.floor(((x - b.min[0]) / ext) * g * 0.9999)},${Math.floor(((y - b.min[1]) / ext) * g * 0.9999)},${Math.floor(((z - b.min[2]) / ext) * g * 0.9999)}` : `${x},${y},${z}`;
      const d = (x - centre[0]!) ** 2 + (y - centre[1]!) ** 2 + (z - centre[2]!) ** 2;
      const cur = best.get(key);
      if (!cur || d > cur.d) best.set(key, { i, d });
    }
    for (const { i } of [...best.values()].sort((p, q) => p.i - q.i)) pts.push(points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!);
  }
  const n = pts.length / 3;
  if (n < 4) return null;
  const P = (i: number): [number, number, number] => [pts[i * 3]!, pts[i * 3 + 1]!, pts[i * 3 + 2]!];
  const sub = (a: number[], c: number[]) => [a[0]! - c[0]!, a[1]! - c[1]!, a[2]! - c[2]!];
  const cross = (a: number[], c: number[]) => [a[1]! * c[2]! - a[2]! * c[1]!, a[2]! * c[0]! - a[0]! * c[2]!, a[0]! * c[1]! - a[1]! * c[0]!];
  const dot = (a: number[], c: number[]) => a[0]! * c[0]! + a[1]! * c[1]! + a[2]! * c[2]!;
  const eps = ext * 1e-7;
  // Initial simplex.
  let i0 = 0, i1 = 0;
  for (let i = 1; i < n; i++) {
    if (pts[i * 3]! < pts[i0 * 3]!) i0 = i;
    if (pts[i * 3]! > pts[i1 * 3]!) i1 = i;
  }
  if (i0 === i1) return null;
  let i2 = -1, bestD = eps;
  const d01 = sub(P(i1), P(i0));
  for (let i = 0; i < n; i++) {
    const c = cross(d01, sub(P(i), P(i0)));
    const d = Math.sqrt(dot(c, c));
    if (d > bestD) (bestD = d), (i2 = i);
  }
  if (i2 < 0) return null;
  const nrm = cross(d01, sub(P(i2), P(i0)));
  let i3 = -1;
  bestD = eps * ext;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(dot(nrm, sub(P(i), P(i0))));
    if (d > bestD) (bestD = d), (i3 = i);
  }
  if (i3 < 0) return null;
  interface Face { v: [number, number, number]; n: number[]; d: number; alive: boolean }
  const faces: Face[] = [];
  const mk = (a: number, c: number, d: number): Face => {
    const nn = cross(sub(P(c), P(a)), sub(P(d), P(a)));
    const l = Math.sqrt(dot(nn, nn)) || 1;
    const un = [nn[0]! / l, nn[1]! / l, nn[2]! / l];
    return { v: [a, c, d], n: un, d: dot(un, P(a)), alive: true };
  };
  const inside = [0, 1, 2].map((k) => (P(i0)[k]! + P(i1)[k]! + P(i2)[k]! + P(i3)[k]!) / 4);
  const addFace = (a: number, c: number, d: number) => {
    let f = mk(a, c, d);
    if (dot(f.n, inside) - f.d > 0) f = mk(a, d, c);
    faces.push(f);
  };
  addFace(i0, i1, i2);
  addFace(i0, i1, i3);
  addFace(i0, i2, i3);
  addFace(i1, i2, i3);
  const used = new Set([i0, i1, i2, i3]);
  for (let p = 0; p < n; p++) {
    if (used.has(p)) continue;
    const pp = P(p);
    const visible: Face[] = [];
    for (const f of faces) if (f.alive && dot(f.n, pp) - f.d > eps) visible.push(f);
    if (visible.length === 0) continue;
    const edges = new Map<string, [number, number]>();
    for (const f of visible) {
      f.alive = false;
      for (let k = 0; k < 3; k++) {
        const a = f.v[k]!, c = f.v[(k + 1) % 3]!;
        const rev = `${c},${a}`;
        if (edges.has(rev)) edges.delete(rev);
        else edges.set(`${a},${c}`, [a, c]);
      }
    }
    for (const [a, c] of edges.values()) faces.push(mk(a, c, p));
    // Compact occasionally.
    if (faces.length > 4 * n + 64) {
      const alive = faces.filter((f) => f.alive);
      faces.length = 0;
      faces.push(...alive);
    }
  }
  const alive = faces.filter((f) => f.alive);
  const remap = new Map<number, number>();
  const positions: number[] = [];
  const indices: number[] = [];
  for (const f of alive) {
    for (const v of f.v) {
      let r = remap.get(v);
      if (r === undefined) {
        r = positions.length / 3;
        remap.set(v, r);
        positions.push(...P(v));
      }
      indices.push(r);
    }
  }
  return { positions, indices };
}

// ---------------------------------------------------------------------------------------------
// MeshData
// ---------------------------------------------------------------------------------------------

export function toMeshData(m: IndexedMesh, materials: { colour: string; roughness: number; metalness: number }[]): MeshData {
  // Keep only triangles that are still non-degenerate in float32 (normals must be unit length).
  const keep: number[] = [];
  const f = new Float32Array(9);
  for (let t = 0; t < m.tris.length / 3; t++) {
    for (let j = 0; j < 3; j++) for (let c = 0; c < 3; c++) f[j * 3 + c] = m.positions[m.tris[t * 3 + j]! * 3 + c]!;
    const e1 = [f[3]! - f[0]!, f[4]! - f[1]!, f[5]! - f[2]!];
    const e2 = [f[6]! - f[0]!, f[7]! - f[1]!, f[8]! - f[2]!];
    const l = Math.hypot(e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!);
    if (l > 1e-12) keep.push(t);
  }
  const triCount = keep.length;
  const order = keep.sort((a, b) => m.faceMaterial[a]! - m.faceMaterial[b]! || a - b);
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 9);
  const colours = new Uint8Array(triCount * 12);
  const indices = new Uint32Array(triCount * 3);
  const groups: MeshData["groups"] = [];
  const mats: Record<string, MaterialDef> = {};
  let cur = -1;
  order.forEach((t, k) => {
    const mi = m.faceMaterial[t]!;
    if (mi !== cur) {
      cur = mi;
      const name = `m${mi}`;
      const src = materials[mi] ?? { colour: "#FFFFFF", roughness: 0.8, metalness: 0 };
      mats[name] = { slot: "baseColour", colour: "#FFFFFF", roughness: src.roughness, metalness: src.metalness };
      groups.push({ material: name, vertexStart: k * 3, vertexCount: 0, indexStart: k * 3, indexCount: 0 });
    }
    const g = groups[groups.length - 1]!;
    g.vertexCount += 3;
    g.indexCount += 3;
    const vs = [m.tris[t * 3]!, m.tris[t * 3 + 1]!, m.tris[t * 3 + 2]!];
    const p = vs.map((v) => [Math.fround(m.positions[v * 3]!), Math.fround(m.positions[v * 3 + 1]!), Math.fround(m.positions[v * 3 + 2]!)]);
    const e1 = [p[1]![0]! - p[0]![0]!, p[1]![1]! - p[0]![1]!, p[1]![2]! - p[0]![2]!];
    const e2 = [p[2]![0]! - p[0]![0]!, p[2]![1]! - p[0]![1]!, p[2]![2]! - p[0]![2]!];
    const nx = e1[1]! * e2[2]! - e1[2]! * e2[1]!, ny = e1[2]! * e2[0]! - e1[0]! * e2[2]!, nz = e1[0]! * e2[1]! - e1[1]! * e2[0]!;
    const l = Math.hypot(nx, ny, nz) || 1;
    for (let j = 0; j < 3; j++) {
      const o = (k * 3 + j) * 3;
      positions[o] = p[j]![0]!;
      positions[o + 1] = p[j]![1]!;
      positions[o + 2] = p[j]![2]!;
      normals[o] = nx / l;
      normals[o + 1] = ny / l;
      normals[o + 2] = nz / l;
      colours.set([m.faceColours[t * 4]!, m.faceColours[t * 4 + 1]!, m.faceColours[t * 4 + 2]!, m.faceColours[t * 4 + 3]!], (k * 3 + j) * 4);
      indices[k * 3 + j] = k * 3 + j;
    }
  });
  const b = boundsOf(positions) ?? { min: [0, 0, 0] as [number, number, number], max: [0, 0, 0] as [number, number, number] };
  return { positions, normals, colours, indices, groups, materials: mats, bounds: b };
}
