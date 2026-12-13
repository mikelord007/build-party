/**
 * TEMPORARY local kinematic walker for the offline sandbox.
 *
 * This stands in for the shared Rapier character controller (`packages/simulation/src/physics`)
 * until the networking phase wires client prediction to it. It is deliberately simple: gravity,
 * jump, a slope limit against the heightfield, wading at the water line, flight, and push-out /
 * stand-on for entity bounding boxes. Do not build gameplay on its exact feel.
 */
import type { PlayerInput } from "@buildparty/protocol";
import { type Heightfield, WALKABLE_SLOPE_TAN, heightAt, isInsideTerrain, slopeTanAt } from "@buildparty/simulation";
import type { LocalPlayerPose, Vec3 } from "../engine/sources";

export const WALKER_TUNING = {
  walkSpeed: 4.5,
  sprintSpeed: 7.5,
  flySpeed: 10,
  flySprintSpeed: 20,
  groundAccel: 40,
  airAccel: 10,
  gravity: 24,
  jumpSpeed: 8.2,
  turnRate: 12,
  radius: 0.38,
  wadeDepth: 1.1,
} as const;

export interface WalkerObstacle {
  min: Vec3;
  max: Vec3;
}

export interface WalkerState {
  position: Vec3;
  velocity: Vec3;
  yawDeg: number;
  grounded: boolean;
  flying: boolean;
  sprinting: boolean;
}

export function createWalkerState(position: Vec3, yawDeg = 0): WalkerState {
  return { position: [...position] as Vec3, velocity: [0, 0, 0], yawDeg, grounded: true, flying: false, sprinting: false };
}

function groundHeight(hf: Heightfield, x: number, z: number, waterLevel: number): number {
  const h = isInsideTerrain(hf, x, z) ? heightAt(hf, x, z) : waterLevel - 20;
  // Wade: never sink deeper than wadeDepth below the water surface.
  return Math.max(h, waterLevel - WALKER_TUNING.wadeDepth);
}

/** Advance one fixed step. Pure: returns a new state. */
export function stepWalker(s: WalkerState, input: PlayerInput, hf: Heightfield, waterLevel: number, obstacles: readonly WalkerObstacle[] = []): WalkerState {
  const T = WALKER_TUNING;
  const dt = input.dt;
  const yaw = (input.yawDeg * Math.PI) / 180;
  const fwd: [number, number] = [Math.sin(yaw), Math.cos(yaw)];
  const right: [number, number] = [-Math.cos(yaw), Math.sin(yaw)];
  const [mx, mz] = input.move;
  let dx = right[0] * mx + fwd[0] * mz;
  let dz = right[1] * mx + fwd[1] * mz;
  const len = Math.hypot(dx, dz);
  if (len > 1) {
    dx /= len;
    dz /= len;
  }
  const speed = s.flying ? (input.sprint ? T.flySprintSpeed : T.flySpeed) : input.sprint ? T.sprintSpeed : T.walkSpeed;
  const accel = s.flying || s.grounded ? T.groundAccel : T.airAccel;
  const v: Vec3 = [...s.velocity] as Vec3;
  const approach = (cur: number, target: number) => {
    const d = target - cur;
    const maxD = accel * dt;
    return Math.abs(d) <= maxD ? target : cur + Math.sign(d) * maxD;
  };
  v[0] = approach(v[0], dx * speed);
  v[2] = approach(v[2], dz * speed);
  let grounded = s.grounded;
  if (s.flying) {
    const vy = (input.flyUp ? 1 : 0) - (input.flyDown ? 1 : 0);
    v[1] = approach(v[1], vy * speed * 0.6);
  } else {
    if (input.jump && s.grounded) {
      v[1] = T.jumpSpeed;
      grounded = false;
    } else v[1] -= T.gravity * dt;
  }
  const p: Vec3 = [...s.position] as Vec3;
  // Horizontal move with slope limit (only blocks climbing steep ground).
  let nx = p[0] + v[0] * dt;
  let nz = p[2] + v[2] * dt;
  if (!s.flying && (s.grounded || grounded)) {
    const hNow = groundHeight(hf, p[0], p[2], waterLevel);
    const hNext = groundHeight(hf, nx, nz, waterLevel);
    const steep = isInsideTerrain(hf, nx, nz) && slopeTanAt(hf, nx, nz) > WALKABLE_SLOPE_TAN * 1.25 && hNext > hNow + 0.05;
    if (steep) {
      nx = p[0];
      nz = p[2];
      v[0] *= 0.2;
      v[2] *= 0.2;
    }
  }
  // Keep on the island square.
  const lim = hf.size / 2 - 2;
  nx = Math.max(-lim, Math.min(lim, nx));
  nz = Math.max(-lim, Math.min(lim, nz));
  p[0] = nx;
  p[2] = nz;
  p[1] += v[1] * dt;
  // Entity boxes: stand on tops, otherwise push out on the shortest XZ axis.
  let floor = groundHeight(hf, p[0], p[2], waterLevel);
  const r = T.radius;
  for (const b of obstacles) {
    if (p[0] + r <= b.min[0] || p[0] - r >= b.max[0] || p[2] + r <= b.min[2] || p[2] - r >= b.max[2]) continue;
    if (p[1] + 1.4 <= b.min[1]) continue;
    if (s.position[1] >= b.max[1] - 0.45) {
      floor = Math.max(floor, b.max[1]);
      continue;
    }
    const pushes = [b.max[0] + r - p[0], b.min[0] - r - p[0], b.max[2] + r - p[2], b.min[2] - r - p[2]];
    let best = 0;
    for (let i = 1; i < 4; i++) if (Math.abs(pushes[i]!) < Math.abs(pushes[best]!)) best = i;
    if (best < 2) p[0] += pushes[best]!;
    else p[2] += pushes[best]!;
  }
  if (p[1] <= floor) {
    p[1] = floor;
    if (v[1] < 0) v[1] = 0;
    grounded = !s.flying || v[1] <= 0;
    if (s.flying && input.flyDown) grounded = true;
  } else if (!s.flying) {
    // Snap down small steps while walking downhill.
    if (s.grounded && v[1] <= 0 && p[1] - floor < 0.35) {
      p[1] = floor;
      v[1] = 0;
      grounded = true;
    } else grounded = false;
  } else grounded = false;
  // Face the movement direction.
  let yawDeg = s.yawDeg;
  if (Math.hypot(v[0], v[2]) > 0.4 && len > 0.05) {
    const target = (Math.atan2(dx, dz) * 180) / Math.PI;
    let d = ((target - yawDeg + 540) % 360) - 180;
    const maxTurn = (T.turnRate * dt * 180) / Math.PI;
    d = Math.max(-maxTurn, Math.min(maxTurn, d));
    yawDeg = (((yawDeg + d) % 360) + 360) % 360;
  }
  return { position: p, velocity: v, yawDeg, grounded, flying: s.flying, sprinting: input.sprint && len > 0.05 };
}

export function lerpPose(a: WalkerState, b: WalkerState, t: number): LocalPlayerPose {
  let d = ((b.yawDeg - a.yawDeg + 540) % 360) - 180;
  if (d === -180) d = 180;
  return {
    position: [a.position[0] + (b.position[0] - a.position[0]) * t, a.position[1] + (b.position[1] - a.position[1]) * t, a.position[2] + (b.position[2] - a.position[2]) * t],
    yawDeg: a.yawDeg + d * t,
    velocity: b.velocity,
    grounded: b.grounded,
    flying: b.flying,
    sprinting: b.sprinting,
  };
}
