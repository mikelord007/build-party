/** Affine 3x4 matrices (row-major `[r00 r01 r02 tx, r10 r11 r12 ty, r20 r21 r22 tz]`) and quaternion helpers. */
import { cos, sin, atan2 } from "../util/dmath.js";
import type { V3 } from "./types.js";

export type Mat = number[]; // length 12
export type Q = [number, number, number, number];

export const IDENTITY: Readonly<Mat> = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

export function mat(): Mat {
  return IDENTITY.slice();
}

export function mul(a: Readonly<Mat>, b: Readonly<Mat>): Mat {
  const o = new Array<number>(12);
  for (let r = 0; r < 3; r++) {
    const a0 = a[r * 4]!, a1 = a[r * 4 + 1]!, a2 = a[r * 4 + 2]!, a3 = a[r * 4 + 3]!;
    o[r * 4] = a0 * b[0]! + a1 * b[4]! + a2 * b[8]!;
    o[r * 4 + 1] = a0 * b[1]! + a1 * b[5]! + a2 * b[9]!;
    o[r * 4 + 2] = a0 * b[2]! + a1 * b[6]! + a2 * b[10]!;
    o[r * 4 + 3] = a0 * b[3]! + a1 * b[7]! + a2 * b[11]! + a3;
  }
  return o;
}

export function apply(m: Readonly<Mat>, p: readonly number[]): V3 {
  const x = p[0]!, y = p[1]!, z = p[2]!;
  return [m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!];
}

export function applyDir(m: Readonly<Mat>, d: readonly number[]): V3 {
  const x = d[0]!, y = d[1]!, z = d[2]!;
  return [m[0]! * x + m[1]! * y + m[2]! * z, m[4]! * x + m[5]! * y + m[6]! * z, m[8]! * x + m[9]! * y + m[10]! * z];
}

export function det(m: Readonly<Mat>): number {
  return m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) + m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!);
}

export function translation(x: number, y: number, z: number): Mat {
  return [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
}
export function scaling(x: number, y: number, z: number): Mat {
  return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0];
}
export function rotationX(a: number): Mat {
  const c = cos(a), s = sin(a);
  return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0];
}
export function rotationY(a: number): Mat {
  const c = cos(a), s = sin(a);
  return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0];
}
export function rotationZ(a: number): Mat {
  const c = cos(a), s = sin(a);
  return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0];
}

export function fromQuat(q: readonly number[]): Mat {
  const x = q[0]!, y = q[1]!, z = q[2]!, w = q[3]!;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0,
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0,
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0,
  ];
}

/** TRS -> matrix (translation, quaternion, scale), glTF order T * R * S. */
export function fromTRS(t: readonly number[], q: readonly number[], s: readonly number[]): Mat {
  const r = fromQuat(q);
  return [
    r[0]! * s[0]!, r[1]! * s[1]!, r[2]! * s[2]!, t[0]!,
    r[4]! * s[0]!, r[5]! * s[1]!, r[6]! * s[2]!, t[1]!,
    r[8]! * s[0]!, r[9]! * s[1]!, r[10]! * s[2]!, t[2]!,
  ];
}

// --------------------------------------------------------------------------------------------
// Quaternions [x, y, z, w]
// --------------------------------------------------------------------------------------------

export const Q_IDENTITY: Q = [0, 0, 0, 1];

export function qAxisAngle(axis: readonly number[], angle: number): Q {
  const l = Math.sqrt(axis[0]! * axis[0]! + axis[1]! * axis[1]! + axis[2]! * axis[2]!) || 1;
  const s = sin(angle / 2) / l;
  return qClean([axis[0]! * s, axis[1]! * s, axis[2]! * s, cos(angle / 2)]);
}
export function qYaw(angle: number): Q {
  return qAxisAngle([0, 1, 0], angle);
}
export function qMul(a: readonly number[], b: readonly number[]): Q {
  const ax = a[0]!, ay = a[1]!, az = a[2]!, aw = a[3]!;
  const bx = b[0]!, by = b[1]!, bz = b[2]!, bw = b[3]!;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}
export function qNormalize(q: readonly number[]): Q {
  const l = Math.sqrt(q[0]! * q[0]! + q[1]! * q[1]! + q[2]! * q[2]! + q[3]! * q[3]!) || 1;
  return [q[0]! / l, q[1]! / l, q[2]! / l, q[3]! / l];
}
/** Normalise and round tiny noise so JSON stays compact and stable. */
export function qClean(q: readonly number[]): Q {
  const n = qNormalize(q);
  return n.map((v) => {
    const r = Math.round(v * 1e9) / 1e9;
    return Object.is(r, -0) ? 0 : r;
  }) as Q;
}
export function qRotate(q: readonly number[], v: readonly number[]): V3 {
  return apply(fromQuat(q), v);
}
/** Rotation from yaw (about +Y) then pitch (about local +X), radians. */
export function qYawPitch(yaw: number, pitch: number): Q {
  return qMul(qYaw(yaw), qAxisAngle([1, 0, 0], pitch));
}
/** Quaternion that rotates local +Z to `dir` (keeping +Y as up when possible). */
export function qLookDir(dir: readonly number[]): Q {
  const yaw = atan2(dir[0]!, dir[2]!);
  const h = Math.sqrt(dir[0]! * dir[0]! + dir[2]! * dir[2]!);
  const pitch = -atan2(dir[1]!, h);
  return qClean(qYawPitch(yaw, pitch));
}

// --------------------------------------------------------------------------------------------
// Small vector helpers
// --------------------------------------------------------------------------------------------

export function vAdd(a: readonly number[], b: readonly number[]): V3 {
  return [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];
}
export function vSub(a: readonly number[], b: readonly number[]): V3 {
  return [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
}
export function vScale(a: readonly number[], s: number): V3 {
  return [a[0]! * s, a[1]! * s, a[2]! * s];
}
export function vDot(a: readonly number[], b: readonly number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}
export function vCross(a: readonly number[], b: readonly number[]): V3 {
  return [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
}
export function vLen(a: readonly number[]): number {
  return Math.sqrt(a[0]! * a[0]! + a[1]! * a[1]! + a[2]! * a[2]!);
}
export function vNorm(a: readonly number[]): V3 {
  const l = vLen(a) || 1;
  return [a[0]! / l, a[1]! / l, a[2]! / l];
}
export function vLerp(a: readonly number[], b: readonly number[], t: number): V3 {
  return [a[0]! + (b[0]! - a[0]!) * t, a[1]! + (b[1]! - a[1]!) * t, a[2]! + (b[2]! - a[2]!) * t];
}
