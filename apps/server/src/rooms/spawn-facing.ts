/**
 * Which way a player faces when they first appear (the camera starts behind them, so this is the
 * first view of the world). Every join used to face +Z (yaw 0) whatever was there; on many seeds that
 * is straight into the island's hill. Now: toward the world's builds (size-weighted), else toward the
 * village site, and never into rising ground right in front when an open heading is near.
 */
import { type WorldState, isPendingEntity, worldBounds } from "@buildparty/protocol";
import { buildTerrain, type GeneratedTerrain, heightAt } from "@buildparty/simulation";

type V3 = readonly [number, number, number];

/** Something worth looking at, on the ground plane, with a weight (bigger builds pull harder). */
export interface Interest {
  x: number;
  z: number;
  weight: number;
}

const STEP_DEG = 15;
const EYE_M = 1.6;
/** Rising ground steeper than this (deg above eye level, within VIEW_M) counts as a wall. */
const WALL_DEG = 8;
const VIEW_M = 60;

const norm = (d: number) => ((d % 360) + 360) % 360;
const angleDiff = (a: number, b: number) => {
  const d = Math.abs(norm(a) - norm(b));
  return d > 180 ? 360 - d : d;
};

/** Highest elevation angle (deg) of the ground ahead along `yawDeg` (0 = +Z, 90 = +X), from eye height. */
export function blockedAngle(ground: (x: number, z: number) => number, spawn: V3, yawDeg: number): number {
  const r = (yawDeg * Math.PI) / 180;
  const eye = spawn[1] + EYE_M;
  let max = -90;
  for (let d = 6; d <= VIEW_M; d += 3) {
    const h = ground(spawn[0] + Math.sin(r) * d, spawn[2] + Math.cos(r) * d);
    max = Math.max(max, (Math.atan2(h - eye, d) * 180) / Math.PI);
  }
  return max;
}

/**
 * Facing (deg, 0 = +Z) for a player appearing at `spawn`: the heading that best balances "toward the
 * interest" (weighted mean direction of `interest`, else `fallback`) against "not into a slope".
 */
export function spawnFacingYaw(a: { ground: (x: number, z: number) => number; spawn: V3; interest: readonly Interest[]; fallback?: readonly [number, number] | null }): number {
  let vx = 0;
  let vz = 0;
  for (const p of a.interest) {
    const dx = p.x - a.spawn[0];
    const dz = p.z - a.spawn[2];
    const len = Math.hypot(dx, dz);
    if (len < 3 || !(p.weight > 0)) continue;
    vx += (dx / len) * p.weight;
    vz += (dz / len) * p.weight;
  }
  if (Math.hypot(vx, vz) < 1e-6 && a.fallback) {
    const dx = a.fallback[0] - a.spawn[0];
    const dz = a.fallback[1] - a.spawn[2];
    if (Math.hypot(dx, dz) >= 8) [vx, vz] = [dx, dz];
  }
  const aim = Math.hypot(vx, vz) > 1e-6 ? norm((Math.atan2(vx, vz) * 180) / Math.PI) : null;
  let best = aim ?? 0;
  let bestCost = Infinity;
  for (let h = 0; h < 360; h += STEP_DEG) {
    const block = blockedAngle(a.ground, a.spawn, h);
    const cost = (aim === null ? 0 : angleDiff(h, aim) / 180) + Math.max(0, block - WALL_DEG) / 10 + block / 1000;
    if (cost < bestCost) {
      bestCost = cost;
      best = h;
    }
  }
  // Exact aim when it is itself open (the 15 degree grid only decides between open and blocked).
  if (aim !== null && angleDiff(best, aim) < STEP_DEG && blockedAngle(a.ground, a.spawn, aim) <= WALL_DEG) return Math.round(aim * 10) / 10;
  return best;
}

/** Root builds of a world as interest points (decoration, spawn markers and pending ghosts excluded). */
export function worldInterest(state: WorldState): Interest[] {
  const out: Interest[] = [];
  for (const e of Object.values(state.entities)) {
    if (e.parent !== null || isPendingEntity(e) || e.type === "spawn" || e.tags.includes("decor") || e.tags.includes("spawn")) continue;
    let b: { min: readonly number[]; max: readonly number[] };
    try {
      b = worldBounds(state, e.id);
    } catch {
      continue;
    }
    const sx = b.max[0]! - b.min[0]!;
    const sz = b.max[2]! - b.min[2]!;
    if (![sx, sz].every(Number.isFinite)) continue;
    out.push({ x: (b.min[0]! + b.max[0]!) / 2, z: (b.min[2]! + b.max[2]!) / 2, weight: Math.min(40, Math.max(2, Math.hypot(sx, sz))) });
  }
  return out;
}

const terrainCache = new Map<string, GeneratedTerrain>();

function terrainOf(state: WorldState): GeneratedTerrain {
  const edits = state.terrain.edits;
  const key = `${JSON.stringify(state.terrain.descriptor)}|${edits.length}|${edits.at(-1)?.editId ?? ""}`;
  let t = terrainCache.get(key);
  if (!t) {
    t = buildTerrain(state.terrain.descriptor, edits);
    if (terrainCache.size > 8) terrainCache.delete(terrainCache.keys().next().value as string);
    terrainCache.set(key, t);
  }
  return t;
}

/** Facing for a player appearing at `spawn` in `state`; 0 when anything about the world is unreadable. */
export function spawnYawFor(state: WorldState, spawn: V3): number {
  try {
    const t = terrainOf(state);
    const v = t.landmarks.villageSite;
    return spawnFacingYaw({ ground: (x, z) => heightAt(t.heightfield, x, z), spawn, interest: worldInterest(state), fallback: v ? [v[0], v[2]] : null });
  } catch {
    return 0;
  }
}
