/**
 * NPC movement primitives for the behaviour system: steering (seek with arrival, path / patrol,
 * orbit, follow), feeler-based obstacle avoidance and a capsule mover. All deterministic and
 * budgeted (fixed ray counts, bounded loops).
 */
import { type V3, DEG2RAD, approach, clampN, datan2, dcos, dsin, len2, len3, RAD2DEG, wrapDeg } from "./dmath.js";
import type { CapsuleSize, PhysicsWorld } from "./world.js";

export interface NpcState {
  /** Feet (ground NPCs) or body bottom (flyers). */
  position: V3;
  velocity: V3;
  yaw: number;
  grounded: boolean;
  /** Current waypoint index for path following. */
  waypoint: number;
  /** Completed loops of a looping path. */
  laps: number;
}

export function createNpcState(position: readonly [number, number, number], yaw = 0): NpcState {
  return { position: [position[0], position[1], position[2]], velocity: [0, 0, 0], yaw, grounded: false, waypoint: 0, laps: 0 };
}

export interface SeekOptions {
  maxSpeed: number;
  /** Stop inside this distance. */
  arriveRadius?: number;
  /** Start slowing down inside this distance. */
  slowRadius?: number;
  /** Steer in 3D (flyers); ground NPCs ignore the vertical. */
  flying?: boolean;
}

/** Desired velocity towards `target` with arrival (slows down, then stops). */
export function seek(position: readonly number[], target: readonly number[], o: SeekOptions): { velocity: V3; arrived: boolean; distance: number } {
  const dx = (target[0] as number) - (position[0] as number);
  const dy = o.flying ? (target[1] as number) - (position[1] as number) : 0;
  const dz = (target[2] as number) - (position[2] as number);
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const arrive = o.arriveRadius ?? 0.5;
  if (d <= arrive) return { velocity: [0, 0, 0], arrived: true, distance: d };
  // Linear ramp on the full distance (not d - arrive) so the arrive radius is reached in finite time.
  const slow = o.slowRadius ?? 3;
  const speed = slow > 0 && d < slow ? (o.maxSpeed * d) / slow : o.maxSpeed;
  return { velocity: [(dx / d) * speed, (dy / d) * speed, (dz / d) * speed], arrived: false, distance: d };
}

export interface Path {
  points: readonly (readonly [number, number, number])[];
  loop: boolean;
}

export interface PathOptions extends SeekOptions {
  /** Advance to the next waypoint inside this distance (default 1.5 m). */
  reachRadius?: number;
}

/**
 * Follow / patrol a path. Advances at most `points.length` waypoints per call (budget). For a
 * non-looping path the last point is approached with arrival; `done` once reached.
 */
export function followPath(npc: Pick<NpcState, "position" | "waypoint" | "laps">, path: Path, o: PathOptions): { velocity: V3; waypoint: number; laps: number; done: boolean } {
  const n = path.points.length;
  if (!n) return { velocity: [0, 0, 0], waypoint: 0, laps: npc.laps, done: true };
  let wp = clampN(npc.waypoint, 0, n - 1);
  let laps = npc.laps;
  const reach = o.reachRadius ?? 1.5;
  const dist = (p: readonly number[]) => {
    const dx = (p[0] as number) - npc.position[0];
    const dy = o.flying ? (p[1] as number) - npc.position[1] : 0;
    const dz = (p[2] as number) - npc.position[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  };
  for (let guard = 0; guard < n; guard++) {
    const last = wp === n - 1;
    if (last && !path.loop) break;
    if (dist(path.points[wp] as V3) > reach) break;
    wp = (wp + 1) % n;
    if (wp === 0) laps++;
  }
  const isFinal = wp === n - 1 && !path.loop;
  const target = path.points[wp] as V3;
  const r = seek(npc.position, target, isFinal ? o : { ...o, slowRadius: 0, arriveRadius: 0 });
  return { velocity: r.velocity, waypoint: wp, laps, done: isFinal && r.arrived };
}

export interface OrbitOptions {
  centre: readonly [number, number, number];
  radius: number;
  /** Height of the orbit above `centre[1]`. */
  altitude: number;
  speed: number;
  clockwise?: boolean;
  /** Radial correction gain (1/s). */
  gain?: number;
}

/** Desired velocity to circle `centre` at `radius` and `altitude` (flyers; ground NPCs ignore y). */
export function orbit(position: readonly number[], o: OrbitOptions): V3 {
  const rx = (position[0] as number) - o.centre[0];
  const rz = (position[2] as number) - o.centre[2];
  const d = len2(rx, rz);
  const ux = d > 1e-6 ? rx / d : 1;
  const uz = d > 1e-6 ? rz / d : 0;
  // Tangent: counter-clockwise seen from above is (-uz, ux) in (x, z).
  const s = o.clockwise ? -1 : 1;
  const tx = -uz * s;
  const tz = ux * s;
  const k = o.gain ?? 1.5;
  const radial = clampN((o.radius - d) * k, -o.speed, o.speed);
  const vy = clampN((o.centre[1] + o.altitude - (position[1] as number)) * k, -o.speed, o.speed);
  let vx = tx * o.speed + ux * radial;
  let vz = tz * o.speed + uz * radial;
  const h = len2(vx, vz);
  if (h > o.speed * 1.2) {
    vx *= (o.speed * 1.2) / h;
    vz *= (o.speed * 1.2) / h;
  }
  return [vx, vy, vz];
}

/** Desired velocity to keep `distance` metres behind a moving target (arrives at that distance). */
export function followEntity(position: readonly number[], targetPosition: readonly number[], distance: number, o: Omit<SeekOptions, "arriveRadius">): V3 {
  const r = seek(position, targetPosition, { ...o, arriveRadius: distance, slowRadius: distance + (o.slowRadius ?? 1.5) });
  return r.velocity;
}

export interface AvoidOptions {
  radius?: number;
  /** Seconds of look-ahead (feeler length = speed * lookAhead, min 1 m). */
  lookAhead?: number;
  /** Height of the feelers above the feet. */
  height?: number;
  excludeIds?: readonly string[];
}

const FEELER_ANGLES = [0, 30, -30, 60, -60, 90, -90];

/**
 * Feeler-based obstacle avoidance: if the desired direction is blocked within the look-ahead,
 * rotate it by the first free angle in [0, ±30, ±60, ±90] (7 sphere casts max).
 */
export function avoidObstacles(world: PhysicsWorld, position: readonly number[], desired: readonly number[], o: AvoidOptions = {}): V3 {
  const vx = desired[0] as number;
  const vz = desired[2] as number;
  const speed = len2(vx, vz);
  if (speed < 1e-6) return [vx, desired[1] as number, vz];
  const len = Math.max(1, speed * (o.lookAhead ?? 0.8));
  const r = o.radius ?? 0.4;
  const h = o.height ?? 0.9;
  const base = datan2(vx, vz);
  for (const a of FEELER_ANGLES) {
    const ang = base + a * DEG2RAD;
    const dx = dsin(ang);
    const dz = dcos(ang);
    const blocked = world.overlapShape(
      { kind: "capsule", radius: r, halfHeight: len / 2 },
      [(position[0] as number) + (dx * len) / 2, (position[1] as number) + h, (position[2] as number) + (dz * len) / 2],
      capsuleAlong(dx, dz),
      o.excludeIds ? { excludeIds: o.excludeIds } : {},
    ).length > 0;
    if (!blocked) return [dx * speed, desired[1] as number, dz * speed];
  }
  return [0, desired[1] as number, 0];
}

/** Quaternion turning the capsule's +Y axis onto the horizontal direction (dx, 0, dz). */
function capsuleAlong(dx: number, dz: number): [number, number, number, number] {
  // Rotate +Y to d: axis = Y x d = (dz, 0, -dx), angle 90 degrees.
  const s = 0.7071067811865476;
  const l = len2(dx, dz) || 1;
  return [(dz / l) * s, 0, (-dx / l) * s, s];
}

export interface NpcMoveOptions {
  size: CapsuleSize;
  flying?: boolean;
  /** Acceleration towards the desired velocity (m/s^2). */
  accel?: number;
  gravity?: number;
  stepHeight?: number;
  maxSlopeDeg?: number;
  /** The NPC's own collider id(s). */
  excludeIds?: readonly string[];
  /** Max turn rate for facing (deg/s). */
  turnRateDeg?: number;
}

/** Move an NPC towards a desired velocity with the KCC (collides, steps, snaps to ground). */
export function stepNpc(world: PhysicsWorld, npc: NpcState, desired: readonly number[], dt: number, o: NpcMoveOptions): NpcState {
  const s: NpcState = { ...npc, position: [...npc.position], velocity: [...npc.velocity] };
  if (!(dt > 0)) return s;
  const a = (o.accel ?? 20) * dt;
  let vx = approach(s.velocity[0], desired[0] as number, a);
  let vz = approach(s.velocity[2], desired[2] as number, a);
  let vy: number;
  let dy: number;
  if (o.flying) {
    vy = approach(s.velocity[1], desired[1] as number, a);
    dy = vy * dt;
  } else if (s.grounded) {
    vy = 0;
    dy = -0.5 * dt;
  } else {
    const vy0 = s.velocity[1];
    vy = Math.max(vy0 - (o.gravity ?? 20) * dt, -50);
    dy = ((vy0 + vy) / 2) * dt;
  }
  const mv = world.moveCapsule(s.position, o.size, [vx * dt, dy, vz * dt], {
    stepHeight: o.flying ? 0 : (o.stepHeight ?? 0.3),
    maxSlopeDeg: o.maxSlopeDeg ?? 40,
    snap: o.flying ? null : 0.3,
    excludeIds: o.excludeIds,
    shape: o.size.halfHeight > 0 ? "capsule" : "ball",
  });
  s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
  if (mv.hitWall) {
    vx = mv.movement[0] / dt;
    vz = mv.movement[2] / dt;
  }
  s.grounded = !o.flying && mv.grounded;
  if (s.grounded) vy = 0;
  s.velocity = [vx, vy, vz];
  if (len2(vx, vz) > 0.05) {
    const want = datan2(vx, vz) * RAD2DEG;
    const rate = (o.turnRateDeg ?? 360) * dt;
    const diff = wrapDeg(want - s.yaw);
    s.yaw = wrapDeg(s.yaw + clampN(diff, -rate, rate));
  }
  return s;
}

/** Distance helper exported for behaviour code. */
export function distance3(a: readonly number[], b: readonly number[]): number {
  return len3([(a[0] as number) - (b[0] as number), (a[1] as number) - (b[1] as number), (a[2] as number) - (b[2] as number)]);
}
