/**
 * Ribbons (paths, roads, track surfaces) and terrain sampling in a recipe's local frame.
 */
import { heightAt } from "@buildparty/simulation";
import type { MeshBuilder } from "../mesh/builder.js";
import { fromQuat } from "../mesh/matrix.js";
import { hypot } from "../util/dmath.js";
import type { V3 } from "../mesh/types.js";
import type { BuildContext } from "./types.js";

/** Ground height sampler in the root's local frame: local (x, z) -> local y of the terrain surface. */
export type Ground = (x: number, z: number) => number;

/**
 * Terrain sampler for a root placed at `ctx.position` with `ctx.rotation`.
 *
 * Convention (same as `assemble`'s root transform and the worker's placement): world = position +
 * R(rotation) * local, with R the glTF/protocol quaternion [x, y, z, w] (`fromQuat`). A placement yaw
 * of θ degrees is `quatFromYawDeg(θ)` = rotation about +Y, right-handed: local +Z (the asset's
 * front) maps to world (sin θ, 0, cos θ), so yaw 90 turns local +Z to world +X and local +X to
 * world -Z. The local point (x, 0, z) is transformed to world XZ, the heightfield is sampled there,
 * and the height is returned relative to the root (`- position.y`). Roots are expected to be
 * yaw-only (upright); pitch/roll are applied to the XZ mapping but heights stay along world Y.
 */
export function groundSampler(ctx: BuildContext): Ground | undefined {
  const hf = ctx.terrain;
  if (!hf) return undefined;
  const [px, py, pz] = ctx.position ?? [0, 0, 0];
  const q = ctx.rotation;
  if (!q || (q[0] === 0 && q[1] === 0 && q[2] === 0)) return (x, z) => heightAt(hf, x + px, z + pz) - py;
  const m = fromQuat(q);
  // world x = m00 x + m02 z + px, world z = m20 x + m22 z + pz (local y = 0)
  const m00 = m[0]!, m02 = m[2]!, m20 = m[8]!, m22 = m[10]!;
  return (x, z) => heightAt(hf, m00 * x + m02 * z + px, m20 * x + m22 * z + pz) - py;
}

export interface RibbonOptions {
  closed?: boolean;
  /** Drape both edges on this ground (y = ground + lift) instead of the path's own y. */
  drape?: Ground | undefined;
  lift?: number;
  /** Side walls reaching this far below the surface (hides gaps on slopes). */
  skirt?: number;
  /** Per-point bank angle in radians (positive raises the left edge). */
  bank?: readonly number[];
  /** Thickness of a slab underside (floating tracks); 0 = no underside. */
  thickness?: number;
  /** Lateral offset range [from, to] across the ribbon (default [-w/2, w/2]). */
  span?: [number, number];
  /** Grey multiplier per segment (cobbles, planks, kerb stripes). */
  tone?: (segment: number) => number;
}

/** Left-pointing unit side vector (XZ) at point i. */
export function sideAt(path: readonly V3[], i: number, closed: boolean): [number, number] {
  const n = path.length;
  const prev = path[closed ? (i - 1 + n) % n : Math.max(0, i - 1)]!;
  const next = path[closed ? (i + 1) % n : Math.min(n - 1, i + 1)]!;
  const tx = next[0] - prev[0], tz = next[2] - prev[2];
  const l = hypot(tx, tz) || 1;
  // left of travel direction (Y-up, right-handed): (tz, -tx) rotated -> (-tz, tx)? left = up x t
  return [tz / l, -tx / l];
}

/** Edge points of a ribbon. Returns [left[], right[]]. */
export function ribbonEdges(path: readonly V3[], width: number, o: RibbonOptions = {}): [V3[], V3[]] {
  const closed = o.closed ?? false;
  const lift = o.lift ?? 0.05;
  const [s0, s1] = o.span ?? [-width / 2, width / 2];
  const L: V3[] = [], R: V3[] = [];
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!;
    const [sx, sz] = sideAt(path, i, closed);
    const bank = o.bank?.[i] ?? 0;
    // s1 side is "left" (+side vector)
    const a: V3 = [p[0] + sx * s1, p[1] + bank * s1, p[2] + sz * s1];
    const c: V3 = [p[0] + sx * s0, p[1] + bank * s0, p[2] + sz * s0];
    if (o.drape) {
      a[1] = o.drape(a[0], a[2]) + lift;
      c[1] = o.drape(c[0], c[2]) + lift;
    }
    L.push(a);
    R.push(c);
  }
  return [L, R];
}

/**
 * Flat-shaded strip along `path`. Bank is given as a slope (metres of rise per metre of lateral
 * offset), which keeps everything free of trigonometry.
 */
export function ribbonMesh(b: MeshBuilder, path: readonly V3[], width: number, o: RibbonOptions = {}): void {
  const closed = o.closed ?? false;
  const [L, R] = ribbonEdges(path, width, o);
  const n = path.length;
  const segs = closed ? n : n - 1;
  const skirt = o.skirt ?? 0;
  const th = o.thickness ?? 0;
  for (let i = 0; i < segs; i++) {
    const i2 = (i + 1) % n;
    const l0 = L[i]!, l1 = L[i2]!, r0 = R[i]!, r1 = R[i2]!;
    if (o.tone) b.grey(o.tone(i));
    upQuad(b, r0, r1, l1, l0);
    const drop = th > 0 ? th : skirt;
    if (drop > 0) {
      const d = (p: V3): V3 => [p[0], p[1] - drop, p[2]];
      // side walls facing outwards
      faceAway(b, [l0, l1, d(l1), d(l0)], mid(r0, r1));
      faceAway(b, [r0, r1, d(r1), d(r0)], mid(l0, l1));
      if (th > 0) upQuad(b, d(l0), d(l1), d(r1), d(r0), true);
    }
  }
  if (o.tone) b.grey(1);
  if (!closed && (skirt > 0 || th > 0)) {
    const drop = th > 0 ? th : skirt;
    const d = (p: V3): V3 => [p[0], p[1] - drop, p[2]];
    faceAway(b, [L[0]!, R[0]!, d(R[0]!), d(L[0]!)], path[Math.min(1, n - 1)]!);
    faceAway(b, [L[n - 1]!, R[n - 1]!, d(R[n - 1]!), d(L[n - 1]!)], path[Math.max(0, n - 2)]!);
  }
}

function mid(a: V3, c: V3): V3 {
  return [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2, (a[2] + c[2]) / 2];
}

/** Quad oriented so its normal points up (or down when `down`). */
function upQuad(b: MeshBuilder, a: V3, c: V3, d: V3, e: V3, down = false): void {
  const ny = (c[2] - a[2]) * (d[0] - a[0]) - (c[0] - a[0]) * (d[2] - a[2]);
  const j = b.nextJitter();
  if ((ny >= 0) !== down) {
    b.tri(a, c, d, j);
    b.tri(a, d, e, j);
  } else {
    b.tri(a, d, c, j);
    b.tri(a, e, d, j);
  }
}

/** Quad oriented away from a reference point. */
function faceAway(b: MeshBuilder, q: V3[], from: V3): void {
  const [a, c, d, e] = q as [V3, V3, V3, V3];
  const u = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
  const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
  const cx = (a[0] + d[0]) / 2 - from[0], cy = (a[1] + d[1]) / 2 - from[1], cz = (a[2] + d[2]) / 2 - from[2];
  const j = b.nextJitter();
  if (n[0]! * cx + n[1]! * cy + n[2]! * cz >= 0) b.quad(a, c, d, e, j);
  else b.quad(e, d, c, a, j);
}
