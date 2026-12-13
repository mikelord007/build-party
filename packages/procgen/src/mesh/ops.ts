/** Whole-mesh operations: transform, merge, stats, validation, byte estimates. */
import { type Mat, apply, applyDir, det, vCross, vLen, vNorm, vSub } from "./matrix.js";
import { type Bounds, type MeshData, type MeshGroup, type V3, emptyBounds } from "./types.js";
import { emptyMesh } from "./builder.js";

export function computeBounds(positions: Float32Array): Bounds {
  const b = emptyBounds();
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = positions[i + k]!;
      if (v < b.min[k]!) b.min[k] = v;
      if (v > b.max[k]!) b.max[k] = v;
    }
  }
  if (positions.length === 0) return { min: [0, 0, 0], max: [0, 0, 0] };
  return b;
}

/** Apply an affine transform (normals re-derived from faces, winding fixed for mirrors). */
export function transformMesh(m: MeshData, t: Readonly<Mat>): MeshData {
  const positions = new Float32Array(m.positions.length);
  for (let i = 0; i < m.positions.length; i += 3) {
    const p = apply(t, [m.positions[i]!, m.positions[i + 1]!, m.positions[i + 2]!]);
    positions[i] = p[0];
    positions[i + 1] = p[1];
    positions[i + 2] = p[2];
  }
  const indices = m.indices.slice();
  if (det(t) < 0) {
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i + 1]!;
      indices[i + 1] = indices[i + 2]!;
      indices[i + 2] = a;
    }
  }
  const normals = new Float32Array(m.normals.length);
  for (let i = 0; i < m.normals.length; i += 3) {
    // Rigid + uniform-scale transforms map normals like directions; for non-uniform scale we
    // recompute below from the faces, which is exact for flat-shaded meshes.
    const n = vNorm(applyDir(t, [m.normals[i]!, m.normals[i + 1]!, m.normals[i + 2]!]));
    normals[i] = n[0];
    normals[i + 1] = n[1];
    normals[i + 2] = n[2];
  }
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i]! * 3, ib = indices[i + 1]! * 3, ic = indices[i + 2]! * 3;
    const a: V3 = [positions[ia]!, positions[ia + 1]!, positions[ia + 2]!];
    const n = vNorm(vCross(vSub([positions[ib]!, positions[ib + 1]!, positions[ib + 2]!], a), vSub([positions[ic]!, positions[ic + 1]!, positions[ic + 2]!], a)));
    for (const v of [ia, ib, ic]) {
      normals[v] = n[0];
      normals[v + 1] = n[1];
      normals[v + 2] = n[2];
    }
  }
  return { ...m, positions, normals, indices, groups: m.groups.map((g) => ({ ...g })), bounds: computeBounds(positions) };
}

/** Merge meshes; groups with the same material key are kept as separate runs but materials are shared. */
export function mergeMeshes(meshes: readonly MeshData[]): MeshData {
  const list = meshes.filter((m) => m.indices.length > 0);
  if (list.length === 0) return emptyMesh();
  // Collect groups by material so the merged mesh has one group per material.
  const byMat = new Map<string, { m: MeshData; g: MeshGroup }[]>();
  const materials: MeshData["materials"] = {};
  for (const m of list) {
    for (const g of m.groups) {
      materials[g.material] = m.materials[g.material]!;
      const arr = byMat.get(g.material) ?? [];
      arr.push({ m, g });
      byMat.set(g.material, arr);
    }
  }
  let vtx = 0;
  let idx = 0;
  for (const m of list) {
    vtx += m.positions.length / 3;
    idx += m.indices.length;
  }
  const positions = new Float32Array(vtx * 3);
  const normals = new Float32Array(vtx * 3);
  const colours = new Uint8Array(vtx * 4);
  const indices = new Uint32Array(idx);
  const groups: MeshGroup[] = [];
  let vo = 0;
  let io = 0;
  for (const key of [...byMat.keys()].sort()) {
    const vertexStart = vo;
    const indexStart = io;
    for (const { m, g } of byMat.get(key)!) {
      positions.set(m.positions.subarray(g.vertexStart * 3, (g.vertexStart + g.vertexCount) * 3), vo * 3);
      normals.set(m.normals.subarray(g.vertexStart * 3, (g.vertexStart + g.vertexCount) * 3), vo * 3);
      colours.set(m.colours.subarray(g.vertexStart * 4, (g.vertexStart + g.vertexCount) * 4), vo * 4);
      for (let i = 0; i < g.indexCount; i++) indices[io + i] = m.indices[g.indexStart + i]! - g.vertexStart + vo;
      vo += g.vertexCount;
      io += g.indexCount;
    }
    groups.push({ material: key, vertexStart, vertexCount: vo - vertexStart, indexStart, indexCount: io - indexStart });
  }
  return { positions, normals, colours, indices, groups, materials, bounds: computeBounds(positions) };
}

export interface MeshStats {
  triangles: number;
  vertices: number;
  /** Bytes as written to GLB (f32 positions + normals, u8x4 colours, u16/u32 indices per group). */
  bytes: number;
  groups: number;
}

export function meshStats(m: MeshData): MeshStats {
  let bytes = 0;
  for (const g of m.groups) {
    bytes += g.vertexCount * (12 + 12 + 4);
    bytes += g.indexCount * (g.vertexCount <= 0xffff ? 2 : 4);
    bytes += 16; // alignment padding upper bound per view set
  }
  return { triangles: m.indices.length / 3, vertices: m.positions.length / 3, bytes, groups: m.groups.length };
}

export interface MeshIssue {
  code: "nonFinite" | "indexOutOfRange" | "groupRange" | "degenerate" | "badNormal" | "badCount" | "unknownMaterial";
  message: string;
}

/** Structural validation: finite numbers, index bounds, group ranges, unit normals, no degenerate faces. */
export function validateMesh(m: MeshData, opts: { minArea?: number } = {}): MeshIssue[] {
  const issues: MeshIssue[] = [];
  const nv = m.positions.length / 3;
  if (m.positions.length % 3 || m.normals.length !== m.positions.length || m.colours.length !== nv * 4 || m.indices.length % 3) {
    issues.push({ code: "badCount", message: "attribute lengths disagree" });
    return issues;
  }
  for (let i = 0; i < m.positions.length; i++) {
    if (!Number.isFinite(m.positions[i]!) || !Number.isFinite(m.normals[i]!)) {
      issues.push({ code: "nonFinite", message: `non-finite value at float ${i}` });
      break;
    }
  }
  for (let i = 0; i < m.normals.length; i += 3) {
    const l = vLen([m.normals[i]!, m.normals[i + 1]!, m.normals[i + 2]!]);
    if (Math.abs(l - 1) > 1e-3) {
      issues.push({ code: "badNormal", message: `normal ${i / 3} has length ${l}` });
      break;
    }
  }
  let covered = 0;
  for (const g of m.groups) {
    if (!m.materials[g.material]) issues.push({ code: "unknownMaterial", message: `group material '${g.material}' missing` });
    if (g.vertexStart + g.vertexCount > nv || g.indexStart + g.indexCount > m.indices.length || g.indexCount % 3) {
      issues.push({ code: "groupRange", message: `group '${g.material}' out of range` });
      continue;
    }
    covered += g.indexCount;
    for (let i = g.indexStart; i < g.indexStart + g.indexCount; i++) {
      const v = m.indices[i]!;
      if (v < g.vertexStart || v >= g.vertexStart + g.vertexCount) {
        issues.push({ code: "indexOutOfRange", message: `index ${i} = ${v} outside group '${g.material}'` });
        break;
      }
    }
  }
  if (covered !== m.indices.length) issues.push({ code: "groupRange", message: "groups do not cover all indices" });
  const minArea = opts.minArea ?? 1e-8;
  for (let i = 0; i < m.indices.length; i += 3) {
    const ia = m.indices[i]! * 3, ib = m.indices[i + 1]! * 3, ic = m.indices[i + 2]! * 3;
    if (ia >= nv * 3 || ib >= nv * 3 || ic >= nv * 3) {
      issues.push({ code: "indexOutOfRange", message: `triangle ${i / 3} references missing vertex` });
      break;
    }
    const a: V3 = [m.positions[ia]!, m.positions[ia + 1]!, m.positions[ia + 2]!];
    const area = vLen(vCross(vSub([m.positions[ib]!, m.positions[ib + 1]!, m.positions[ib + 2]!], a), vSub([m.positions[ic]!, m.positions[ic + 1]!, m.positions[ic + 2]!], a))) / 2;
    if (!(area > minArea)) {
      issues.push({ code: "degenerate", message: `triangle ${i / 3} is degenerate (area ${area})` });
      break;
    }
  }
  return issues;
}

/** Union of two bounds. */
export function unionBounds(a: Bounds, b: Bounds): Bounds {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/** Bounds of an AABB after an affine transform. */
export function transformBounds(b: Bounds, t: Readonly<Mat>): Bounds {
  const out = emptyBounds();
  for (const x of [b.min[0], b.max[0]]) {
    for (const y of [b.min[1], b.max[1]]) {
      for (const z of [b.min[2], b.max[2]]) {
        const p = apply(t, [x, y, z]);
        for (let k = 0; k < 3; k++) {
          out.min[k] = Math.min(out.min[k]!, p[k]!);
          out.max[k] = Math.max(out.max[k]!, p[k]!);
        }
      }
    }
  }
  return out;
}
