/** Vector shorthands for recipe code (re-exports + deterministic angle helpers). */
import { atan2 } from "../util/dmath.js";
export { vAdd, vSub, vScale, vDot, vCross, vLen, vNorm, vLerp } from "../mesh/matrix.js";

export function atan2Safe(y: number, x: number): number {
  return atan2(y, x);
}

/** Yaw (radians, protocol convention: 0 faces +Z, +90 deg faces +X) of a ground direction. */
export function yawOf(dx: number, dz: number): number {
  return atan2(dx, dz);
}

export function dist2(a: readonly number[], b: readonly number[]): number {
  const dx = a[0]! - b[0]!;
  const dz = a[1]! - b[1]!;
  return Math.sqrt(dx * dx + dz * dz);
}
