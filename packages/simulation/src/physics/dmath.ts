/**
 * Deterministic scalar / vector helpers for the movement code. `Math.sin/cos/atan2` are not
 * guaranteed bit-identical across JS engines, so prediction-critical code uses these polynomial
 * versions built only from IEEE-exact operations (+ - * / and Math.round/abs/sqrt).
 */

export type V3 = [number, number, number];

const PIO2_HI = 1.5707963267341256;
const PIO2_LO = 6.077100506506192e-11;
const INV_PIO2 = 0.6366197723675814;
export const DEG2RAD = 0.017453292519943295;
export const RAD2DEG = 57.29577951308232;
export const PI = 3.141592653589793;

function sinKernel(x: number): number {
  const z = x * x;
  return x + x * z * (-1.6666666666666632e-1 + z * (8.33333333332249e-3 + z * (-1.984126982985795e-4 + z * (2.7557313707070068e-6 + z * (-2.5050760253406863e-8 + z * 1.58969099521155e-10)))));
}
function cosKernel(x: number): number {
  const z = x * x;
  return 1 - 0.5 * z + z * z * (4.16666666666666e-2 + z * (-1.388888888887411e-3 + z * (2.480158728947673e-5 + z * (-2.7557314351390663e-7 + z * (2.087572321298175e-9 + z * -1.1359647557788195e-11)))));
}

/** Deterministic sine (radians). Accurate to ~1e-15 for |x| < 1e6. */
export function dsin(x: number): number {
  const k = Math.round(x * INV_PIO2);
  const r = x - k * PIO2_HI - k * PIO2_LO;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return sinKernel(r);
  if (q === 1) return cosKernel(r);
  if (q === 2) return -sinKernel(r);
  return -cosKernel(r);
}
/** Deterministic cosine (radians). */
export function dcos(x: number): number {
  const k = Math.round(x * INV_PIO2);
  const r = x - k * PIO2_HI - k * PIO2_LO;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return cosKernel(r);
  if (q === 1) return -sinKernel(r);
  if (q === 2) return -cosKernel(r);
  return sinKernel(r);
}

/** Deterministic atan for |x| <= 1 (minimax-quality polynomial after argument halving). */
function atanUnit(x: number): number {
  // Halve twice: atan(x) = 2 atan(x / (1 + sqrt(1 + x^2))).
  const h1 = x / (1 + Math.sqrt(1 + x * x));
  const h2 = h1 / (1 + Math.sqrt(1 + h1 * h1));
  // |h2| <= tan(pi/16) ~ 0.199: Taylor to x^21 is exact to double precision.
  const z = h2 * h2;
  let s = 1 / 21;
  s = 1 / 19 - z * s;
  s = 1 / 17 - z * s;
  s = 1 / 15 - z * s;
  s = 1 / 13 - z * s;
  s = 1 / 11 - z * s;
  s = 1 / 9 - z * s;
  s = 1 / 7 - z * s;
  s = 1 / 5 - z * s;
  s = 1 / 3 - z * s;
  s = 1 - z * s;
  return 4 * h2 * s;
}

/** Deterministic atan2(y, x) in radians, range (-pi, pi]. */
export function datan2(y: number, x: number): number {
  if (x === 0 && y === 0) return 0;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  let a = ay <= ax ? atanUnit(ay / ax) : PI / 2 - atanUnit(ax / ay);
  if (x < 0) a = PI - a;
  return y < 0 ? -a : a;
}

/** Wrap degrees into [-180, 180). */
export function wrapDeg(d: number): number {
  let r = d - 360 * Math.floor((d + 180) / 360);
  if (r >= 180) r -= 360;
  return r;
}

/** Signed shortest difference b - a in degrees, in [-180, 180). */
export function deltaDeg(a: number, b: number): number {
  return wrapDeg(b - a);
}

export function clampN(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Move `v` towards `target` by at most `maxDelta`. */
export function approach(v: number, target: number, maxDelta: number): number {
  if (v < target) return Math.min(v + maxDelta, target);
  return Math.max(v - maxDelta, target);
}

/** Facing direction for yaw degrees: (sin yaw, 0, cos yaw) (protocol convention). */
export function forwardFromYaw(yawDeg: number): V3 {
  const r = yawDeg * DEG2RAD;
  return [dsin(r), 0, dcos(r)];
}
/** Right vector for yaw degrees: forward x up = (-cos yaw, 0, sin yaw). */
export function rightFromYaw(yawDeg: number): V3 {
  const r = yawDeg * DEG2RAD;
  return [-dcos(r), 0, dsin(r)];
}
/** Yaw (degrees) of a horizontal direction; 0 for zero vectors. */
export function yawFromDir(x: number, z: number): number {
  return datan2(x, z) * RAD2DEG;
}

export function len2(x: number, z: number): number {
  return Math.sqrt(x * x + z * z);
}
export function len3(v: readonly number[]): number {
  const x = v[0] as number;
  const y = v[1] as number;
  const z = v[2] as number;
  return Math.sqrt(x * x + y * y + z * z);
}
export function dist3(a: readonly number[], b: readonly number[]): number {
  const x = (a[0] as number) - (b[0] as number);
  const y = (a[1] as number) - (b[1] as number);
  const z = (a[2] as number) - (b[2] as number);
  return Math.sqrt(x * x + y * y + z * z);
}

/** Rotate v by unit quaternion q = [x, y, z, w]. */
export function qrot(q: readonly number[], v: readonly number[]): V3 {
  const qx = q[0] as number;
  const qy = q[1] as number;
  const qz = q[2] as number;
  const qw = q[3] as number;
  const vx = v[0] as number;
  const vy = v[1] as number;
  const vz = v[2] as number;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)];
}
export function qconj(q: readonly number[]): [number, number, number, number] {
  return [-(q[0] as number), -(q[1] as number), -(q[2] as number), q[3] as number];
}
/** Quaternion for a yaw (degrees) about +Y. */
export function qyaw(yawDeg: number): [number, number, number, number] {
  const h = yawDeg * DEG2RAD * 0.5;
  return [0, dsin(h), 0, dcos(h)];
}
/** Quaternion from intrinsic yaw, pitch, roll (degrees, order YXZ). */
export function qyxz(yawDeg: number, pitchDeg: number, rollDeg: number): [number, number, number, number] {
  const hy = yawDeg * DEG2RAD * 0.5;
  const hp = pitchDeg * DEG2RAD * 0.5;
  const hr = rollDeg * DEG2RAD * 0.5;
  const cy = dcos(hy);
  const sy = dsin(hy);
  const cp = dcos(hp);
  const sp = dsin(hp);
  const cr = dcos(hr);
  const sr = dsin(hr);
  // q = qy * qx * qz
  const x = cy * sp * cr + sy * cp * sr;
  const y = sy * cp * cr - cy * sp * sr;
  const z = cy * cp * sr - sy * sp * cr;
  const w = cy * cp * cr + sy * sp * sr;
  return [x, y, z, w];
}

/** FNV-1a 32-bit over the float64 bytes of `values` (bit-exact state hashing). */
export function hashNumbers(values: readonly number[]): string {
  const buf = new DataView(new ArrayBuffer(8));
  let h = 0x811c9dc5;
  for (const v of values) {
    buf.setFloat64(0, v, true);
    for (let i = 0; i < 8; i++) {
      h ^= buf.getUint8(i);
      h = Math.imul(h, 0x01000193);
    }
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
