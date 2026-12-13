// Flat-shaded low-poly geometry builders shared by the GLB writer (Node) and the
// procedural-mesh path in the browser. "Flat shading" here = no shared vertices:
// every triangle gets its own 3 vertices carrying the face normal.

export interface FlatMesh {
  positions: Float32Array; // xyz
  normals: Float32Array; // xyz (face normals, duplicated per vertex)
  colors: Uint8Array; // rgba, 0..255
  indices: Uint16Array;
}

type V3 = [number, number, number];
type RGB = [number, number, number];

class Builder {
  p: number[] = [];
  n: number[] = [];
  c: number[] = [];
  i: number[] = [];
  tri(a: V3, b: V3, d: V3, col: RGB) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    const base = this.p.length / 3;
    for (const v of [a, b, d]) {
      this.p.push(v[0], v[1], v[2]);
      this.n.push(nx, ny, nz);
      this.c.push(col[0], col[1], col[2], 255);
    }
    this.i.push(base, base + 1, base + 2);
  }
  quad(a: V3, b: V3, c: V3, d: V3, col: RGB) {
    this.tri(a, b, c, col);
    this.tri(a, c, d, col);
  }
  build(): FlatMesh {
    return {
      positions: new Float32Array(this.p),
      normals: new Float32Array(this.n),
      colors: new Uint8Array(this.c),
      indices: new Uint16Array(this.i),
    };
  }
}

/** Cone (CCW winding seen from outside), base at y0, apex at y1. */
export function cone(segments: number, radius: number, y0: number, y1: number, col: RGB, col2?: RGB): FlatMesh {
  const b = new Builder();
  for (let s = 0; s < segments; s++) {
    const a0 = (s / segments) * Math.PI * 2, a1 = ((s + 1) / segments) * Math.PI * 2;
    const p0: V3 = [Math.cos(a0) * radius, y0, Math.sin(a0) * radius];
    const p1: V3 = [Math.cos(a1) * radius, y0, Math.sin(a1) * radius];
    const shade = col2 && s % 2 ? col2 : col;
    b.tri(p0, [0, y1, 0], p1, shade); // side
    b.tri(p0, p1, [0, y0, 0], col); // bottom cap
  }
  return b.build();
}

/** Prism / cylinder with flat sides. */
export function prism(segments: number, radius: number, y0: number, y1: number, col: RGB): FlatMesh {
  const b = new Builder();
  for (let s = 0; s < segments; s++) {
    const a0 = (s / segments) * Math.PI * 2, a1 = ((s + 1) / segments) * Math.PI * 2;
    const c0 = Math.cos(a0) * radius, s0 = Math.sin(a0) * radius;
    const c1 = Math.cos(a1) * radius, s1 = Math.sin(a1) * radius;
    b.quad([c0, y0, s0], [c0, y1, s0], [c1, y1, s1], [c1, y0, s1], col);
    b.tri([c0, y1, s0], [0, y1, 0], [c1, y1, s1], col);
    b.tri([c0, y0, s0], [c1, y0, s1], [0, y0, 0], col);
  }
  return b.build();
}

/** Merge meshes into one buffer set (index offsets fixed up). */
export function merge(...meshes: FlatMesh[]): FlatMesh {
  const nv = meshes.reduce((n, m) => n + m.positions.length / 3, 0);
  const ni = meshes.reduce((n, m) => n + m.indices.length, 0);
  const out: FlatMesh = {
    positions: new Float32Array(nv * 3), normals: new Float32Array(nv * 3),
    colors: new Uint8Array(nv * 4), indices: new Uint16Array(ni),
  };
  let vo = 0, io = 0;
  for (const m of meshes) {
    out.positions.set(m.positions, vo * 3);
    out.normals.set(m.normals, vo * 3);
    out.colors.set(m.colors, vo * 4);
    for (let k = 0; k < m.indices.length; k++) out.indices[io + k] = m.indices[k]! + vo;
    vo += m.positions.length / 3;
    io += m.indices.length;
  }
  return out;
}

/** A low-poly tree: brown 6-sided trunk + two-tone green 7-sided canopy. */
export function lowPolyTree(): FlatMesh {
  return merge(
    prism(6, 0.15, 0, 0.8, [110, 70, 40]),
    cone(7, 0.7, 0.6, 2.2, [40, 150, 60], [30, 120, 50]),
  );
}

export function bounds(m: FlatMesh): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < m.positions.length; k += 3) {
    for (let a = 0; a < 3; a++) {
      const v = m.positions[k + a]!;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  }
  return { min, max };
}
