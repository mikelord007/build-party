/**
 * Minimal, allocation-light vector / quaternion / transform maths shared by every process.
 *
 * Conventions: metres, Y-up, right-handed. Quaternions are unit `[x, y, z, w]` (Hamilton).
 * Entity "front" is local +Z. Yaw is a rotation about +Y in degrees; yaw 0 faces +Z and
 * yaw 90 faces +X, i.e. facing(yaw) = (sin yaw, 0, cos yaw).
 * Euler helpers use intrinsic order YXZ (yaw, then pitch, then roll), matching three.js 'YXZ'.
 *
 * Note: trig helpers (`Math.sin`/`cos`/`atan2`) are for authoring and queries only; they are not
 * guaranteed bit-identical across JS engines, so never feed their results into content hashes
 * without first storing the produced values.
 */

export type Vec3Tuple = readonly [number, number, number];
export type QuatTuple = readonly [number, number, number, number];

export interface TransformLike {
  readonly position: Vec3Tuple;
  readonly rotation: QuatTuple;
  readonly scale: Vec3Tuple;
}

export interface AABBLike {
  readonly min: Vec3Tuple;
  readonly max: Vec3Tuple;
}

const DEG = Math.PI / 180;

export const VEC3_ZERO: Vec3Tuple = [0, 0, 0];
export const VEC3_ONE: Vec3Tuple = [1, 1, 1];
export const VEC3_UP: Vec3Tuple = [0, 1, 0];
export const QUAT_IDENTITY: QuatTuple = [0, 0, 0, 1];
export const TRANSFORM_IDENTITY: TransformLike = { position: VEC3_ZERO, rotation: QUAT_IDENTITY, scale: VEC3_ONE };

export function vec3(x: number, y: number, z: number): [number, number, number] {
  return [x, y, z];
}
export function v3add(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
export function v3sub(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
export function v3scale(a: Vec3Tuple, s: number): [number, number, number] {
  return [a[0] * s, a[1] * s, a[2] * s];
}
export function v3mul(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
}
export function v3dot(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
export function v3cross(a: Vec3Tuple, b: Vec3Tuple): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
export function v3length(a: Vec3Tuple): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
}
export function v3distance(a: Vec3Tuple, b: Vec3Tuple): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
export function v3normalize(a: Vec3Tuple): [number, number, number] {
  const l = v3length(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}
export function v3lerp(a: Vec3Tuple, b: Vec3Tuple, t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function quatMultiply(a: QuatTuple, b: QuatTuple): [number, number, number, number] {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
/** Conjugate == inverse for unit quaternions. */
export function quatConjugate(q: QuatTuple): [number, number, number, number] {
  return [-q[0], -q[1], -q[2], q[3]];
}
export function quatNormalize(q: QuatTuple): [number, number, number, number] {
  const l = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  return l > 0 ? [q[0] / l, q[1] / l, q[2] / l, q[3] / l] : [0, 0, 0, 1];
}
/** Rotate vector `v` by unit quaternion `q`. */
export function quatRotate(q: QuatTuple, v: Vec3Tuple): [number, number, number] {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)];
}
export function quatFromAxisAngleDeg(axis: Vec3Tuple, angleDeg: number): [number, number, number, number] {
  const n = v3normalize(axis);
  const h = (angleDeg * DEG) / 2;
  const s = Math.sin(h);
  return [n[0] * s, n[1] * s, n[2] * s, Math.cos(h)];
}
/** Rotation about +Y by `yawDeg` (yaw 0 faces +Z, yaw 90 faces +X). */
export function quatFromYawDeg(yawDeg: number): [number, number, number, number] {
  const h = (yawDeg * DEG) / 2;
  return [0, Math.sin(h), 0, Math.cos(h)];
}
/** Yaw (degrees, (-180, 180]) of the local +Z axis after rotation by `q`, projected on XZ. */
export function yawDegFromQuat(q: QuatTuple): number {
  const f = quatRotate(q, [0, 0, 1]);
  return yawDegFromDirection(f);
}
/** Yaw (degrees) of a direction on the XZ plane: atan2(x, z). */
export function yawDegFromDirection(dir: Vec3Tuple): number {
  return Math.atan2(dir[0], dir[2]) / DEG;
}
/** Unit facing vector for a yaw angle: (sin yaw, 0, cos yaw). */
export function directionFromYawDeg(yawDeg: number): [number, number, number] {
  return [Math.sin(yawDeg * DEG), 0, Math.cos(yawDeg * DEG)];
}

export interface EulerYXZDeg {
  /** Rotation about +Y (applied first). */
  yaw: number;
  /** Rotation about local +X. */
  pitch: number;
  /** Rotation about local +Z. */
  roll: number;
}

/** Quaternion from intrinsic YXZ Euler angles in degrees (three.js order 'YXZ'). */
export function quatFromEulerYXZDeg(e: EulerYXZDeg): [number, number, number, number] {
  const c1 = Math.cos((e.pitch * DEG) / 2);
  const s1 = Math.sin((e.pitch * DEG) / 2);
  const c2 = Math.cos((e.yaw * DEG) / 2);
  const s2 = Math.sin((e.yaw * DEG) / 2);
  const c3 = Math.cos((e.roll * DEG) / 2);
  const s3 = Math.sin((e.roll * DEG) / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
    c1 * c2 * c3 + s1 * s2 * s3,
  ];
}

/** Intrinsic YXZ Euler angles in degrees from a unit quaternion. */
export function eulerYXZDegFromQuat(q: QuatTuple): EulerYXZDeg {
  const [x, y, z, w] = q;
  const m11 = 1 - 2 * (y * y + z * z);
  const m13 = 2 * (x * z + w * y);
  const m21 = 2 * (x * y + w * z);
  const m22 = 1 - 2 * (x * x + z * z);
  const m23 = 2 * (y * z - w * x);
  const m31 = 2 * (x * z - w * y);
  const m33 = 1 - 2 * (x * x + y * y);
  const clamped = Math.max(-1, Math.min(1, m23));
  const pitch = Math.asin(-clamped);
  let yaw: number;
  let roll: number;
  if (Math.abs(clamped) < 0.9999999) {
    yaw = Math.atan2(m13, m33);
    roll = Math.atan2(m21, m22);
  } else {
    yaw = Math.atan2(-m31, m11);
    roll = 0;
  }
  return { yaw: yaw / DEG, pitch: pitch / DEG, roll: roll / DEG };
}

/** Apply a TRS transform to a point: position + rotation * (scale * p). */
export function transformPoint(t: TransformLike, p: Vec3Tuple): [number, number, number] {
  return v3add(t.position, quatRotate(t.rotation, v3mul(t.scale, p)));
}
/** Apply a TRS transform to a direction (no translation, no scale). */
export function transformDirection(t: TransformLike, d: Vec3Tuple): [number, number, number] {
  return quatRotate(t.rotation, d);
}
/** Inverse of {@link transformPoint}. Zero scale components map to 0. */
export function inverseTransformPoint(t: TransformLike, p: Vec3Tuple): [number, number, number] {
  const local = quatRotate(quatConjugate(t.rotation), v3sub(p, t.position));
  return [
    t.scale[0] !== 0 ? local[0] / t.scale[0] : 0,
    t.scale[1] !== 0 ? local[1] / t.scale[1] : 0,
    t.scale[2] !== 0 ? local[2] / t.scale[2] : 0,
  ];
}

/**
 * Compose parent * child TRS. Position and rotation are exact. Scale is the component-wise product
 * ("lossy scale"): exact for uniform scale or when child axes stay aligned with the parent's; with
 * non-uniform parent scale and a rotated child, the true result has shear that TRS cannot express.
 * Use point-wise chains (see world/query `localToWorldPoint`) when exactness matters.
 */
export function composeTransforms(parent: TransformLike, child: TransformLike): TransformLike {
  return {
    position: transformPoint(parent, child.position),
    rotation: quatNormalize(quatMultiply(parent.rotation, child.rotation)),
    scale: v3mul(parent.scale, child.scale),
  };
}

/** AABB of the 8 corners of `box` after applying `t`. */
export function transformAABB(t: TransformLike, box: AABBLike): { min: [number, number, number]; max: [number, number, number] } {
  return aabbOfPoints(aabbCorners(box).map((c) => transformPoint(t, c)));
}

export function aabbCorners(box: AABBLike): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < 8; i++) {
    out.push([i & 1 ? box.max[0] : box.min[0], i & 2 ? box.max[1] : box.min[1], i & 4 ? box.max[2] : box.min[2]]);
  }
  return out;
}

export function aabbOfPoints(points: readonly Vec3Tuple[]): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k++) {
      const v = p[k as 0 | 1 | 2];
      if (v < min[k as 0 | 1 | 2]) min[k as 0 | 1 | 2] = v;
      if (v > max[k as 0 | 1 | 2]) max[k as 0 | 1 | 2] = v;
    }
  }
  return { min, max };
}

export function aabbIntersects(a: AABBLike, b: AABBLike): boolean {
  return (
    a.min[0] <= b.max[0] &&
    a.max[0] >= b.min[0] &&
    a.min[1] <= b.max[1] &&
    a.max[1] >= b.min[1] &&
    a.min[2] <= b.max[2] &&
    a.max[2] >= b.min[2]
  );
}

/** True when `inner` lies fully within `outer` (inclusive). */
export function aabbContainsAABB(outer: AABBLike, inner: AABBLike): boolean {
  return (
    inner.min[0] >= outer.min[0] &&
    inner.min[1] >= outer.min[1] &&
    inner.min[2] >= outer.min[2] &&
    inner.max[0] <= outer.max[0] &&
    inner.max[1] <= outer.max[1] &&
    inner.max[2] <= outer.max[2]
  );
}

/** Squared distance from point to AABB (0 inside). */
export function aabbDistanceSq(box: AABBLike, p: Vec3Tuple): number {
  let d = 0;
  for (let k = 0; k < 3; k++) {
    const i = k as 0 | 1 | 2;
    const v = p[i];
    const e = v < box.min[i] ? box.min[i] - v : v > box.max[i] ? v - box.max[i] : 0;
    d += e * e;
  }
  return d;
}
