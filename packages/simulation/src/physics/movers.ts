/**
 * Kinematic mover helpers: deterministic pose tweens driven by the fixed simulation tick
 * (drawbridges, lifts, rotating platforms, ride cycles). Feed the result of
 * {@link KinematicTween.poseAt} to `PhysicsWorld.setKinematicTarget` every tick before `step()`;
 * characters standing on the collider ride along and are blocked by it.
 */
import { type V3, DEG2RAD, dcos, dsin, qrot } from "./dmath.js";
import type { Pose } from "./world.js";

export type Easing = "linear" | "easeIn" | "easeOut" | "easeInOut";

export function ease(e: Easing, t: number): number {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  switch (e) {
    case "linear":
      return u;
    case "easeIn":
      return u * u;
    case "easeOut":
      return 1 - (1 - u) * (1 - u);
    case "easeInOut":
      return u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);
  }
}

/** Quaternion multiply a * b ([x, y, z, w]). */
export function qmul(a: readonly number[], b: readonly number[]): [number, number, number, number] {
  const ax = a[0] as number, ay = a[1] as number, az = a[2] as number, aw = a[3] as number;
  const bx = b[0] as number, by = b[1] as number, bz = b[2] as number, bw = b[3] as number;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

/** Deterministic axis-angle quaternion (axis need not be normalised). */
export function qaxis(axis: readonly number[], deg: number): [number, number, number, number] {
  const l = Math.sqrt((axis[0] as number) ** 2 + (axis[1] as number) ** 2 + (axis[2] as number) ** 2) || 1;
  const h = deg * DEG2RAD * 0.5;
  const s = dsin(h) / l;
  return [(axis[0] as number) * s, (axis[1] as number) * s, (axis[2] as number) * s, dcos(h)];
}

function qnorm(q: readonly number[]): [number, number, number, number] {
  const l = Math.sqrt((q[0] as number) ** 2 + (q[1] as number) ** 2 + (q[2] as number) ** 2 + (q[3] as number) ** 2) || 1;
  return [(q[0] as number) / l, (q[1] as number) / l, (q[2] as number) / l, (q[3] as number) / l];
}

/** Deterministic normalised lerp between two quaternions (shorter arc). */
export function qlerp(a: readonly number[], b: readonly number[], t: number): [number, number, number, number] {
  const dot = (a[0] as number) * (b[0] as number) + (a[1] as number) * (b[1] as number) + (a[2] as number) * (b[2] as number) + (a[3] as number) * (b[3] as number);
  const s = dot < 0 ? -1 : 1;
  return qnorm([0, 1, 2, 3].map((i) => (a[i] as number) + ((b[i] as number) * s - (a[i] as number)) * t));
}

/**
 * Pose of a body rotated by `deg` about a LOCAL axis through a LOCAL pivot, relative to its base
 * pose (a drawbridge about its hinge, a door about its frame). Pivot [0,0,0] = the entity origin.
 */
export function hingePose(base: Pose, axisLocal: readonly number[], deg: number, pivotLocal: readonly number[] = [0, 0, 0]): Pose {
  const local = qaxis(axisLocal, deg);
  const rotation = qmul(base.rotation, local);
  // Keep the pivot fixed in world space: origin' = pivotW - R' * pivotLocal.
  const pivotW = add(base.position, qrot(base.rotation, pivotLocal));
  const off = qrot(rotation, pivotLocal);
  return { position: [pivotW[0] - off[0], pivotW[1] - off[1], pivotW[2] - off[2]], rotation };
}

/** Base pose offset by a LOCAL translation and a local axis rotation. */
export function offsetPose(base: Pose, offsetLocal: readonly number[], axisLocal?: readonly number[], deg = 0): Pose {
  const p = add(base.position, qrot(base.rotation, offsetLocal));
  const rotation = axisLocal && deg !== 0 ? qmul(base.rotation, qaxis(axisLocal, deg)) : ([...base.rotation] as [number, number, number, number]);
  return { position: p, rotation };
}

function add(a: readonly number[], b: readonly number[]): V3 {
  return [(a[0] as number) + (b[0] as number), (a[1] as number) + (b[1] as number), (a[2] as number) + (b[2] as number)];
}

/** Interpolated pose between two poses (position lerp, rotation nlerp). */
export function lerpPose(a: Pose, b: Pose, t: number): Pose {
  return {
    position: [a.position[0] + (b.position[0] - a.position[0]) * t, a.position[1] + (b.position[1] - a.position[1]) * t, a.position[2] + (b.position[2] - a.position[2]) * t],
    rotation: qlerp(a.rotation, b.rotation, t),
  };
}

/**
 * A tween in tick time. For hinge-style motion (`angle` set) the angle is interpolated and the pose
 * rebuilt about the pivot, so large rotations stay on the arc (no chord cutting).
 */
export interface KinematicTween {
  startTick: number;
  durationTicks: number;
  easing: Easing;
  from: Pose;
  to: Pose;
  /** Hinge mode: rotate `base` about `axis` through `pivot` from `fromDeg` to `toDeg`. */
  angle?: { base: Pose; axis: V3; pivot: V3; fromDeg: number; toDeg: number };
}

export function poseAt(t: KinematicTween, tick: number): Pose {
  const u = t.durationTicks <= 0 ? 1 : ease(t.easing, (tick - t.startTick) / t.durationTicks);
  if (t.angle) {
    const a = t.angle;
    return hingePose(a.base, a.axis, a.fromDeg + (a.toDeg - a.fromDeg) * u, a.pivot);
  }
  return lerpPose(t.from, t.to, u);
}

export function tweenDone(t: KinematicTween, tick: number): boolean {
  return tick - t.startTick >= t.durationTicks;
}

/** Periodic motion used by built-in hooks (spin / swing / mover / ride cycles). */
export function periodicPose(base: Pose, kind: "spin" | "swing" | "slide", o: { axis: readonly number[]; periodTicks: number; degrees?: number; offset?: readonly number[] }, tick: number): Pose {
  const period = Math.max(1, o.periodTicks);
  const phase = (tick % period) / period;
  if (kind === "spin") return hingePose(base, o.axis, 360 * phase);
  // Swing / slide: smooth back-and-forth using the deterministic sine.
  const s = dsin(phase * 2 * 3.141592653589793);
  if (kind === "swing") return hingePose(base, o.axis, (o.degrees ?? 45) * s);
  const off = o.offset ?? [0, 0, 0];
  const k = (1 - dcos(phase * 2 * 3.141592653589793)) / 2;
  return offsetPose(base, [(off[0] as number) * k, (off[1] as number) * k, (off[2] as number) * k]);
}
