/**
 * CPU preview images: procgen's software rasteriser over a terrain patch mesh, encoded as PNG with
 * node:zlib (deterministic for a given zlib build). Views: an isometric-ish 3/4 view and a
 * near-top-down plan (pitch 89).
 */
import { deflateSync } from "node:zlib";
import { type BuiltAsset, type Mat, type MeshData, type PreviewItem, encodePng, fromTRS, mul, previewItemsFromBuilt, renderPreview } from "@buildparty/procgen";
import { type Heightfield, cellSize, heightAt, isInsideTerrain } from "@buildparty/simulation";
import type { StepWriter } from "../runtime/context.js";
import { type FileRef, ref } from "./emit.js";

export const pngDeflate = (raw: Uint8Array) => new Uint8Array(deflateSync(raw, { level: 9 }));

export function toPng(img: { width: number; height: number; rgba: Uint8Array }): Uint8Array {
  return encodePng(img.rgba, img.width, img.height, pngDeflate);
}

/** World-space preview items of a built asset placed at (position, rotation). */
export function placedItems(built: BuiltAsset, position: readonly number[], rotation: readonly number[], opts: { lod?: number } = {}): PreviewItem[] {
  const root = fromTRS(position, rotation, [1, 1, 1]);
  return previewItemsFromBuilt(built, { lod: opts.lod ?? 0 }).map((it) => ({ ...it, matrix: mul(root, it.matrix as Mat) }));
}

export function itemsBounds(items: readonly PreviewItem[]): { min: [number, number, number]; max: [number, number, number] } | null {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const it of items) {
    const b = it.mesh.bounds;
    const m = it.matrix;
    for (let c = 0; c < 8; c++) {
      const p = [c & 1 ? b.max[0] : b.min[0], c & 2 ? b.max[1] : b.min[1], c & 4 ? b.max[2] : b.min[2]];
      for (let k = 0; k < 3; k++) {
        const v = m[k * 4]! * p[0]! + m[k * 4 + 1]! * p[1]! + m[k * 4 + 2]! * p[2]! + m[k * 4 + 3]!;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
    }
  }
  return min[0] <= max[0] ? { min, max } : null;
}

function hexToRgb8(h: string): [number, number, number] {
  const n = Number.parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const SAND = hexToRgb8("#E8D39A");
const GRASS = hexToRgb8("#7FB65A");
const GRASS_HI = hexToRgb8("#5E9A48");
const ROCK = hexToRgb8("#9A8F86");
const WATER = hexToRgb8("#5DA9D6");

/** Flat-shaded terrain patch (square around `centre`, `resolution` quads per side), water clamped to sea level. */
export function terrainPatchMesh(hf: Heightfield, centre: readonly [number, number], radius: number, resolution: number): MeshData | null {
  const n = Math.max(4, Math.min(resolution, 128));
  const step = Math.max((radius * 2) / n, cellSize(hf) * 0.5);
  const x0 = centre[0] - (n * step) / 2;
  const z0 = centre[1] - (n * step) / 2;
  const sea = hf.seaLevel;
  const H = (x: number, z: number) => (isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : sea - 4);
  const grid = new Float32Array((n + 1) * (n + 1));
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) grid[j * (n + 1) + i] = H(x0 + i * step, z0 + j * step);
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const tri = (a: number[], b: number[], c: number[]) => {
    const wet = a[1]! < sea && b[1]! < sea && c[1]! < sea;
    const pts = [a, b, c].map((p) => (wet ? [p[0]!, sea, p[2]!] : p));
    const ux = pts[1]![0]! - pts[0]![0]!, uy = pts[1]![1]! - pts[0]![1]!, uz = pts[1]![2]! - pts[0]![2]!;
    const vx = pts[2]![0]! - pts[0]![0]!, vy = pts[2]![1]! - pts[0]![1]!, vz = pts[2]![2]! - pts[0]![2]!;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (!(l > 1e-12)) return;
    nx /= l; ny /= l; nz /= l;
    if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
    const meanY = (pts[0]![1]! + pts[1]![1]! + pts[2]![1]!) / 3;
    const col4 = wet ? WATER : ny < 0.75 ? ROCK : meanY < sea + 0.8 ? SAND : meanY > sea + 6 ? GRASS_HI : GRASS;
    const order = ny >= 0 ? [0, 2, 1] : [0, 1, 2];
    for (const k of order) {
      pos.push(pts[k]![0]!, pts[k]![1]!, pts[k]![2]!);
      nor.push(nx, ny, nz);
      col.push(col4[0], col4[1], col4[2], 255);
    }
  };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const xa = x0 + i * step, xb = xa + step, za = z0 + j * step, zb = za + step;
      const a = [xa, grid[j * (n + 1) + i]!, za], b = [xb, grid[j * (n + 1) + i + 1]!, za];
      const c = [xa, grid[(j + 1) * (n + 1) + i]!, zb], d = [xb, grid[(j + 1) * (n + 1) + i + 1]!, zb];
      tri(a, b, d);
      tri(a, d, c);
    }
  }
  if (pos.length === 0) return null;
  const positions = new Float32Array(pos);
  const vcount = positions.length / 3;
  const indices = new Uint32Array(vcount);
  for (let i = 0; i < vcount; i++) indices[i] = i;
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vcount; i++) for (let k = 0; k < 3; k++) {
    const v = positions[i * 3 + k]!;
    if (v < min[k]!) min[k] = v;
    if (v > max[k]!) max[k] = v;
  }
  return {
    positions,
    normals: new Float32Array(nor),
    colours: new Uint8Array(col),
    indices,
    groups: [{ material: "terrain", vertexStart: 0, vertexCount: vcount, indexStart: 0, indexCount: vcount }],
    materials: { terrain: { slot: null, colour: "#FFFFFF", roughness: 1, metalness: 0 } },
    bounds: { min, max },
  };
}

export interface ViewSpec {
  name: string;
  kind: "iso" | "plan";
  yawDeg: number;
  pitchDeg: number;
}

export function standardViews(o: { plan: boolean; yawDeg: number; pitchDeg: number }): ViewSpec[] {
  const v: ViewSpec[] = [{ name: "preview", kind: "iso", yawDeg: o.yawDeg, pitchDeg: o.pitchDeg }];
  if (o.plan) v.push({ name: "plan", kind: "plan", yawDeg: 0, pitchDeg: 89 });
  return v;
}

/** Add a terrain patch sized to the items to the scene (no-op without a heightfield). */
export function withTerrain(items: PreviewItem[], hf: Heightfield | null, opts: { centre?: [number, number]; radius?: number; resolution?: number } = {}): PreviewItem[] {
  if (!hf) return items;
  const b = itemsBounds(items);
  const centre = opts.centre ?? (b ? [(b.min[0] + b.max[0]) / 2, (b.min[2] + b.max[2]) / 2] : [0, 0]);
  const radius = opts.radius ?? (b ? Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) * 0.5 * 1.35 + 4 : 30);
  const mesh = terrainPatchMesh(hf, centre as [number, number], radius, opts.resolution ?? 48);
  return mesh ? [{ mesh, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] }, ...items] : items;
}

/** Render views and write them as PNG outputs (`<prefix><view>.png`). */
export async function writeViews(w: StepWriter, items: readonly PreviewItem[], views: readonly ViewSpec[], size: number, prefix = "", tick?: () => Promise<void>): Promise<{ name: string; kind: "iso" | "plan"; file: FileRef; width: number; height: number }[]> {
  const out: { name: string; kind: "iso" | "plan"; file: FileRef; width: number; height: number }[] = [];
  for (const v of views) {
    if (tick) await tick();
    const img = renderPreview(items, { yawDeg: v.yawDeg, pitchDeg: v.pitchDeg, margin: 0.06 }, size, v.kind === "plan" ? { shadow: false } : {});
    const f = await w.write(`${prefix}${v.name}.png`, toPng(img), { kind: "preview", mime: "image/png" });
    out.push({ name: v.name, kind: v.kind, file: ref(f), width: img.width, height: img.height });
  }
  return out;
}
