/**
 * Placement on the pinned terrain: final transform from a ground position (snap), yaw (explicit or
 * "entrance faces a target"), foundation levelling report under the rotated footprint with a
 * proposed `terrain.edit` flatten, and XZ overlaps with existing world entities.
 */
import { type AABBLike, type TerrainEditChange, quatFromYawDeg, quatRotate, rampRegion, worldBounds, yawDegFromDirection } from "@buildparty/protocol";
import { type Heightfield, applyTerrainEdit, cellSize, heightAt, isInsideTerrain, planApproachRamp, slopeAt } from "@buildparty/simulation";
import type { z } from "zod";
import type { PlacementSchema } from "../contracts.js";
import type { WorldContext } from "../world/world.js";

export type Placement = z.output<typeof PlacementSchema>;
type V3 = [number, number, number];
type Q = [number, number, number, number];

export const r4 = (v: number) => {
  const r = Math.round(v * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
};
export const r4v = <T extends number[]>(v: T): T => v.map(r4) as T;

export interface PlacementOutcome {
  position: V3;
  rotation: Q;
  yawDeg: number;
  report: {
    groundY: number;
    yawDeg: number;
    facedToward: [number, number] | null;
    entranceFacing: [number, number] | null;
    foundation: {
      minY: number;
      maxY: number;
      meanY: number;
      step: number;
      samples: number;
      needsLevelling: boolean;
      flatten: TerrainEditChange | null;
      cutM3: number;
      fillM3: number;
    } | null;
    approach: {
      from: V3;
      to: V3;
      lengthM: number;
      gradeDeg: number;
      direction: "down" | "up";
      landed: boolean;
      width: number;
      maxSlopeDeg: number;
      ramp: TerrainEditChange;
    } | null;
    terrainEdits: TerrainEditChange[];
    overlaps: { id: string; name: string }[];
    terrainSource: "mount" | "inline" | "none";
  };
}

/** Apply proposed terrain edits (in order) to a heightfield in memory. */
export function applyProposals(hf: Heightfield, edits: readonly TerrainEditChange[]): Heightfield {
  return edits.reduce((acc, c) => applyTerrainEdit(acc, c.edit), hf);
}

/** Rotated footprint corners (XZ) of local bounds placed at (x, z) with yaw, grown by `grow`. */
export function footprint(bounds: AABBLike, x: number, z: number, yawDeg: number, grow = 0): [number, number][] {
  const q = quatFromYawDeg(yawDeg);
  const corners: [number, number][] = [
    [bounds.min[0] - grow, bounds.min[2] - grow],
    [bounds.max[0] + grow, bounds.min[2] - grow],
    [bounds.max[0] + grow, bounds.max[2] + grow],
    [bounds.min[0] - grow, bounds.max[2] + grow],
  ];
  return corners.map(([cx, cz]) => {
    const p = quatRotate(q, [cx, 0, cz]);
    return [r4(x + p[0]), r4(z + p[2])];
  });
}

function pointInQuad(p: [number, number], poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]!;
    const [xj, zj] = poly[j]!;
    if (zi > p[1] !== zj > p[1] && p[0] < ((xj - xi) * (p[1] - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Heights sampled on a grid inside the footprint polygon. */
export function sampleFootprint(hf: Heightfield, poly: [number, number][]): { heights: number[]; cellArea: number } {
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const step = Math.max(0.5, Math.min(cellSize(hf), Math.max(x1 - x0, z1 - z0) / 24));
  const heights: number[] = [];
  for (let z = z0 + step / 2; z < z1; z += step) {
    for (let x = x0 + step / 2; x < x1; x += step) {
      if (!pointInQuad([x, z], poly)) continue;
      if (!isInsideTerrain(hf, x, z)) continue;
      heights.push(heightAt(hf, x, z));
    }
  }
  for (const [x, z] of poly) if (isInsideTerrain(hf, x, z)) heights.push(heightAt(hf, x, z));
  return { heights, cellArea: step * step };
}

export function resolvePlacement(
  p: Placement,
  localBounds: AABBLike,
  anchors: Record<string, { position: readonly number[]; rotation?: readonly number[] | undefined }>,
  world: WorldContext,
  hints: { approachWidth?: number | undefined } = {},
): PlacementOutcome {
  const x = p.position[0];
  const z = p.position.length === 3 ? p.position[2]! : p.position[1]!;
  let yaw = p.yawDeg ?? 0;
  let facedToward: [number, number] | null = null;
  const anchor = anchors[p.anchor];
  const anchorLocalFacing = anchor ? quatRotate((anchor.rotation ?? [0, 0, 0, 1]) as Q, [0, 0, 1]) : ([0, 0, 1] as V3);
  if (p.faceToward) {
    const dx = p.faceToward[0] - x, dz = p.faceToward[1] - z;
    if (dx * dx + dz * dz > 1e-9) {
      const desired = yawDegFromDirection([dx, 0, dz]);
      const local = yawDegFromDirection(anchorLocalFacing);
      yaw = desired - local;
      facedToward = [p.faceToward[0], p.faceToward[1]];
    }
  }
  yaw = r4(((yaw % 360) + 540) % 360 - 180);
  const rotation = r4v(quatFromYawDeg(yaw)) as Q;
  // re-normalise after rounding
  const ql = Math.hypot(...rotation);
  const rot = rotation.map((v) => v / ql) as Q;
  const entranceFacing = anchor ? (() => {
    const f = quatRotate(rot, anchorLocalFacing);
    const l = Math.hypot(f[0], f[2]) || 1;
    return [r4(f[0] / l), r4(f[2] / l)] as [number, number];
  })() : null;

  const hf = world.heightfield;
  let y = p.position.length === 3 ? p.position[1]! : 0;
  let foundation: PlacementOutcome["report"]["foundation"] = null;
  if (hf && p.snap === "ground") {
    const poly = footprint(localBounds, x, z, yaw);
    const { heights, cellArea } = sampleFootprint(hf, poly);
    if (heights.length === 0) {
      y = heightAt(hf, x, z);
    } else {
      const minY = Math.min(...heights), maxY = Math.max(...heights);
      const meanY = heights.reduce((s, h) => s + h, 0) / heights.length;
      const step = maxY - minY;
      const needs = step > p.foundationTolerance;
      const target = needs ? Math.round(meanY * 100) / 100 : minY;
      let cut = 0, fill = 0;
      if (needs) for (const h of heights) (h > target ? (cut += (h - target) * cellArea) : (fill += (target - h) * cellArea));
      const region = footprint(localBounds, x, z, yaw, p.foundationMargin);
      foundation = {
        minY: r4(minY),
        maxY: r4(maxY),
        meanY: r4(meanY),
        step: r4(step),
        samples: heights.length,
        needsLevelling: needs,
        flatten: needs
          ? { op: "terrain.edit", edit: { kind: "flatten", region: { shape: "polygon", points: region }, strength: 1, falloff: Math.min(Math.max(p.foundationMargin, 0.5), 20), targetHeight: target } }
          : null,
        cutM3: Math.round(cut * 10) / 10,
        fillM3: Math.round(fill * 10) / 10,
      };
      y = target;
    }
  }
  y = r4(y);
  // Proposed site works: foundation flatten, then a graded approach ramp from the entrance anchor
  // to walkable ground (planned on the levelled terrain), then a painted path along the ramp core.
  const terrainEdits: TerrainEditChange[] = [];
  if (foundation?.flatten) terrainEdits.push(foundation.flatten);
  let approach: PlacementOutcome["report"]["approach"] = null;
  if (hf && p.snap === "ground" && anchor && entranceFacing && p.approach !== false) {
    const ap = p.approach;
    const width = ap.width ?? Math.max(5, hints.approachWidth ?? 0);
    const levelled = applyProposals(hf, terrainEdits);
    const a = quatRotate(rot, anchor.position as V3);
    const start: V3 = [x + a[0], y + a[1], z + a[2]];
    // The ramp's full-width core reaches back from the anchor into the structure's footprint (over
    // the gap to e.g. the end of a drawbridge), so there is no soft-edge dip in between.
    let back = 0;
    const al = anchor.position, lf = anchorLocalFacing;
    const inFootprint = (t: number) => {
      const px = al[0]! - lf[0] * t, pz = al[2]! - lf[2] * t;
      return px >= localBounds.min[0] && px <= localBounds.max[0] && pz >= localBounds.min[2] && pz <= localBounds.max[2];
    };
    while (back < 30 && !inFootprint(back)) back += 0.25;
    const plan = planApproachRamp(levelled, start, entranceFacing, { maxGradeDeg: ap.maxGradeDeg, width, falloff: ap.falloff, maxLength: ap.maxLength, extendStart: Math.min(30, back + 1.5) });
    if (plan) {
      const ramp: TerrainEditChange = { op: "terrain.edit", edit: plan.edit };
      terrainEdits.push(ramp);
      terrainEdits.push({ op: "terrain.edit", edit: { kind: "paint", region: rampRegion(plan.from, plan.to, Math.max(1.5, width - 1.5), 0, 1), surface: "dirt", falloff: 0 } });
      const graded = applyTerrainEdit(levelled, plan.edit);
      let maxSlope = 0;
      const n = Math.max(2, Math.ceil(plan.length / 0.5));
      for (let i = 0; i <= n; i++) {
        const px = plan.from[0] + ((plan.to[0] - plan.from[0]) * i) / n, pz = plan.from[2] + ((plan.to[2] - plan.from[2]) * i) / n;
        if (isInsideTerrain(graded, px, pz)) maxSlope = Math.max(maxSlope, slopeAt(graded, px, pz));
      }
      approach = {
        from: plan.from,
        to: plan.to,
        lengthM: plan.length,
        gradeDeg: r4((Math.atan(plan.gradeTan) * 180) / Math.PI),
        direction: plan.direction,
        landed: plan.landed,
        width: r4(width),
        maxSlopeDeg: r4(maxSlope),
        ramp,
      };
    }
  }
  // Overlaps with existing root entities (their whole subtree bounds, XZ).
  const overlaps: { id: string; name: string }[] = [];
  const poly = footprint(localBounds, x, z, yaw);
  const fx0 = Math.min(...poly.map((q) => q[0])), fx1 = Math.max(...poly.map((q) => q[0]));
  const fz0 = Math.min(...poly.map((q) => q[1])), fz1 = Math.max(...poly.map((q) => q[1]));
  for (const id of Object.keys(world.state.entities).sort()) {
    const e = world.state.entities[id]!;
    if (e.parent !== null) continue;
    if (e.type === "light" || e.type === "marker" || e.type === "spawn" || e.type === "trigger") continue;
    // The decoration layer (tag `decor`) spans the map; builds clear it instead of avoiding it.
    if (e.tags.includes("decor")) continue;
    // A painted path is flat ground, and its box is the box of a long winding line: live Dec 2026 the
    // world-setup sand path (90 x 153 m box) blocked "Build a castle here" three times. Builds may cover it.
    if (e.type === "terrainFeature" && e.tags.includes("path")) continue;
    const wb = worldBounds(world.state, id);
    if (wb.max[0] > fx0 && wb.min[0] < fx1 && wb.max[2] > fz0 && wb.min[2] < fz1) {
      overlaps.push({ id, name: e.name });
      if (overlaps.length >= 64) break;
    }
  }
  return {
    position: [r4(x), y, r4(z)],
    rotation: rot,
    yawDeg: yaw,
    report: { groundY: y, yawDeg: yaw, facedToward, entranceFacing, foundation, approach, terrainEdits, overlaps, terrainSource: world.source },
  };
}
