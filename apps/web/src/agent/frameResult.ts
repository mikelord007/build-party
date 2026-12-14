/**
 * Frame a finished build (design review P0-02): the camera ends 1.6 x the build's bounding radius
 * from its centre, 25 degrees above the horizon, on the side of the build the avatar stands on, in
 * 400 ms with the --ease-out curve (instant under reduced motion).
 *
 * The follow camera orbits the avatar, so the goal is solved in the vertical plane through the
 * build centre and the avatar: the camera sits behind the avatar, looking through it at the build.
 * When the avatar stands inside the new build, the camera still ends outside it (above and beyond
 * the nearest edge) instead of inside a wall. Moving the avatar itself is server authority.
 */
import type { WorldView } from "../engine/worldView";

export const FRAME = { radiusFactor: 1.6, elevationDeg: 25, durationMs: 400, minDistance: 2.2, maxDistance: 38, minPitch: -25, maxPitch: 80, pivotHeight: 1.45, aimLift: 0.13, minAxisPitch: -10 } as const;

export interface OrbitGoal {
  yawDeg: number;
  pitchDeg: number;
  distance: number;
  /** The avatar stands inside the build's footprint. */
  inside: boolean;
}

type BoxLike = { min: readonly number[]; max: readonly number[] };

/**
 * Orbit goal (yaw, pitch, arm length) for a follow camera pivoting at `pivot` (avatar head) that
 * frames `box`. `fallbackYawDeg` is used when the avatar is exactly at the box centre.
 */
export function orbitGoalFor(box: BoxLike, pivot: readonly number[], fallbackYawDeg = 0): OrbitGoal {
  const c = [0, 1, 2].map((i) => (box.min[i]! + box.max[i]!) / 2);
  const r = Math.max(1, Math.hypot(box.max[0]! - box.min[0]!, box.max[1]! - box.min[1]!, box.max[2]! - box.min[2]!) / 2);
  const inside = pivot[0]! >= box.min[0]! && pivot[0]! <= box.max[0]! && pivot[2]! >= box.min[2]! && pivot[2]! <= box.max[2]!;
  // Horizontal unit vector from the build centre towards the side the camera should end on.
  let ux = pivot[0]! - c[0]!, uz = pivot[2]! - c[2]!;
  if (inside) {
    // Towards the nearest edge of the footprint.
    const toEdge = [
      { d: pivot[0]! - box.min[0]!, x: -1, z: 0 },
      { d: box.max[0]! - pivot[0]!, x: 1, z: 0 },
      { d: pivot[2]! - box.min[2]!, x: 0, z: -1 },
      { d: box.max[2]! - pivot[2]!, x: 0, z: 1 },
    ].sort((a, b) => a.d - b.d)[0]!;
    ux = toEdge.x;
    uz = toEdge.z;
  }
  let len = Math.hypot(ux, uz);
  if (len < 1e-3) {
    const y = (fallbackYawDeg * Math.PI) / 180;
    ux = -Math.sin(y);
    uz = -Math.cos(y);
    len = 1;
  }
  ux /= len;
  uz /= len;
  // The camera looks along -u (towards the build), so its yaw faces -u.
  const yawDeg = (Math.atan2(-ux, -uz) * 180) / Math.PI;
  // Avatar's outward offset from the centre along u, and its height above the centre.
  const s = (pivot[0]! - c[0]!) * ux + (pivot[2]! - c[2]!) * uz;
  const dy = pivot[1]! - c[1]!;
  const want = FRAME.radiusFactor * r;
  const el = (FRAME.elevationDeg * Math.PI) / 180;
  const a = want * Math.cos(el) - s;
  const b = want * Math.sin(el) - dy;
  let distance: number;
  let pitchDeg: number;
  if (a > 0.5) {
    distance = Math.hypot(a, b);
    pitchDeg = (Math.atan2(b, a) * 180) / Math.PI;
  } else {
    // Already further away than the framing distance: stay close behind and aim at the centre.
    distance = 6;
    pitchDeg = Math.max(FRAME.elevationDeg * 0.5, (Math.atan2(dy, Math.max(0.5, s)) * 180) / Math.PI);
  }
  distance = Math.max(FRAME.minDistance, Math.min(FRAME.maxDistance, distance));
  // The camera aims a little above the avatar (AIM_LIFT), and its arm may have been clamped (a
  // build bigger than the arm can frame): solve the pitch that puts the build centre on the view axis.
  if (s > 0.5) {
    const solved = pitchOnAxis(distance, s, -dy);
    if (solved !== null) pitchDeg = Math.max(FRAME.minAxisPitch, solved);
  } else {
    // The build is (nearly) straight under or over the avatar: look down at it from above, never
    // up into the sky.
    pitchDeg = dy > 0 ? Math.max(FRAME.elevationDeg, (Math.atan2(dy, Math.max(0.5, s)) * 180) / Math.PI) : FRAME.elevationDeg;
  }
  pitchDeg = Math.max(FRAME.minPitch, Math.min(FRAME.maxPitch, pitchDeg));
  return { yawDeg, pitchDeg, distance, inside };
}

/**
 * Pitch (deg, positive looks down) for an arm of length `arm` so that a point `ahead` metres in
 * front of the pivot and `up` metres above it sits on the line from the camera through the aim
 * point (pivot + AIM_LIFT x arm). Null when no pitch in range does it.
 */
export function pitchOnAxis(arm: number, ahead: number, up: number): number | null {
  const lift = FRAME.aimLift * arm;
  const yAt = (pDeg: number) => {
    const p = (pDeg * Math.PI) / 180;
    const camY = arm * Math.sin(p);
    const run = arm * Math.cos(p);
    if (run < 1e-3) return -Infinity;
    return camY + (lift - camY) * (1 + ahead / run);
  };
  let lo: number = FRAME.minPitch, hi: number = FRAME.maxPitch;
  // yAt falls as the pitch rises (a higher camera looks more steeply down through the aim point).
  if (yAt(lo) < up || yAt(hi) > up) return null;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (yAt(mid) > up) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** cubic-bezier(0.22, 1, 0.36, 1): the --ease-out token, solved for y at time t. */
export function easeOut(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  if (x === 0 || x === 1) return x;
  const p1x = 0.22, p1y = 1, p2x = 0.36, p2y = 1;
  const bez = (u: number, a: number, b: number) => 3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
  let lo = 0, hi = 1, u = x;
  for (let i = 0; i < 24; i++) {
    u = (lo + hi) / 2;
    if (bez(u, p1x, p2x) < x) lo = u;
    else hi = u;
  }
  return bez(u, p1y, p2y);
}

function angleDelta(a: number, b: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/** touch.look multipliers in WorldView (degrees per "pixel"). */
const YAW_PER_PX = 0.3;
const PITCH_PER_PX = 0.22;

let running: { cancel(): void } | null = null;

/** Glide the follow camera to frame `box` (see `orbitGoalFor`). Returns the goal, or null if the view isn't ready. */
export function frameBuild(view: WorldView, box: BoxLike, opts: { reducedMotion: boolean }): OrbitGoal | null {
  running?.cancel();
  running = null;
  const st = view.debugState();
  const cam = st.camera;
  const pose = st.pose;
  if (!cam || !pose) return null;
  const pivot = [pose.position[0], pose.position[1] + FRAME.pivotHeight, pose.position[2]];
  const goal = orbitGoalFor(box, pivot, cam.yawDeg);
  const from = { yaw: cam.yawDeg, pitch: cam.pitchDeg, dist: Math.max(0.1, cam.distance) };
  const dYaw = angleDelta(from.yaw, goal.yawDeg);
  const dPitch = goal.pitchDeg - from.pitch;
  const apply = (next: { yaw: number; pitch: number; dist: number }, prev: { yaw: number; pitch: number; dist: number }) => {
    view.touch.look((next.yaw - prev.yaw) / YAW_PER_PX, (next.pitch - prev.pitch) / PITCH_PER_PX);
    if (next.dist > 0 && prev.dist > 0) view.camera.zoom(next.dist / prev.dist);
  };
  if (opts.reducedMotion || typeof requestAnimationFrame !== "function") {
    apply({ yaw: from.yaw + dYaw, pitch: goal.pitchDeg, dist: goal.distance }, from);
    return goal;
  }
  const t0 = performance.now();
  let prev = { ...from };
  let raf = 0;
  let stopped = false;
  const tick = (now: number) => {
    if (stopped) return;
    const k = easeOut((now - t0) / FRAME.durationMs);
    const next = { yaw: from.yaw + dYaw * k, pitch: from.pitch + dPitch * k, dist: from.dist * Math.pow(goal.distance / from.dist, k) };
    apply(next, prev);
    prev = next;
    if (now - t0 < FRAME.durationMs) raf = requestAnimationFrame(tick);
    else running = null;
  };
  raf = requestAnimationFrame(tick);
  running = {
    cancel() {
      stopped = true;
      cancelAnimationFrame(raf);
    },
  };
  return goal;
}
