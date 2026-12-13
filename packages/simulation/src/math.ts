/**
 * Geometry helpers. Vector / quaternion / TRS basics are re-exported from @buildparty/protocol so
 * every process shares one implementation. Tuples are `[x, y, z]`, ground points are `[x, z]`.
 */
import {
  type AABBLike,
  type QuatTuple,
  type TransformLike,
  type Vec3Tuple,
  quatConjugate,
  quatRotate,
  transformAABB,
  v3add,
  v3mul,
  v3scale,
  v3sub,
} from "@buildparty/protocol";

export {
  type AABBLike,
  type QuatTuple,
  type TransformLike,
  type Vec3Tuple,
  QUAT_IDENTITY,
  VEC3_ONE,
  VEC3_UP,
  VEC3_ZERO,
  aabbContainsAABB,
  aabbCorners,
  aabbDistanceSq,
  aabbIntersects,
  aabbOfPoints,
  composeTransforms,
  directionFromYawDeg,
  inverseTransformPoint,
  quatConjugate,
  quatFromAxisAngleDeg,
  quatFromEulerYXZDeg,
  quatFromYawDeg,
  quatMultiply,
  quatNormalize,
  quatRotate,
  transformAABB,
  transformDirection,
  transformPoint,
  v3add,
  v3cross,
  v3distance,
  v3dot,
  v3length,
  v3lerp,
  v3mul,
  v3normalize,
  v3scale,
  v3sub,
  vec3,
  yawDegFromDirection,
  yawDegFromQuat,
} from "@buildparty/protocol";

export type Vec2 = readonly [number, number];
export type MutableVec3 = [number, number, number];

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
/** Hermite smoothstep of `x` between edges e0 and e1 (polynomial only; deterministic). */
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------------------------
// AABB / OBB
// ---------------------------------------------------------------------------------------------

export function aabbCentre(b: AABBLike): MutableVec3 {
  return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
}
export function aabbHalfExtents(b: AABBLike): MutableVec3 {
  return [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
}
export function aabbExpand(b: AABBLike, margin: number): { min: MutableVec3; max: MutableVec3 } {
  return { min: [b.min[0] - margin, b.min[1] - margin, b.min[2] - margin], max: [b.max[0] + margin, b.max[1] + margin, b.max[2] + margin] };
}
export function aabbUnion(a: AABBLike, b: AABBLike): { min: MutableVec3; max: MutableVec3 } {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}
export function aabbContainsPoint(b: AABBLike, p: Vec3Tuple): boolean {
  return p[0] >= b.min[0] && p[0] <= b.max[0] && p[1] >= b.min[1] && p[1] <= b.max[1] && p[2] >= b.min[2] && p[2] <= b.max[2];
}
/** Overlap of two boxes on the XZ plane only (ignores height). */
export function aabbIntersectsXZ(a: AABBLike, b: AABBLike): boolean {
  return a.min[0] <= b.max[0] && a.max[0] >= b.min[0] && a.min[2] <= b.max[2] && a.max[2] >= b.min[2];
}

/** Oriented bounding box. */
export interface OBB {
  readonly centre: Vec3Tuple;
  readonly halfExtents: Vec3Tuple;
  readonly rotation: QuatTuple;
}

/** OBB of a local AABB placed by a TRS transform (scale folded into the extents). */
export function obbFromTransform(t: TransformLike, local: AABBLike): OBB {
  const c = aabbCentre(local);
  const h = aabbHalfExtents(local);
  return {
    centre: v3add(t.position, quatRotate(t.rotation, v3mul(t.scale, c))),
    halfExtents: [Math.abs(h[0] * t.scale[0]), Math.abs(h[1] * t.scale[1]), Math.abs(h[2] * t.scale[2])],
    rotation: t.rotation,
  };
}

export function obbToAABB(o: OBB): { min: MutableVec3; max: MutableVec3 } {
  return transformAABB(
    { position: o.centre, rotation: o.rotation, scale: [1, 1, 1] },
    { min: [-o.halfExtents[0], -o.halfExtents[1], -o.halfExtents[2]], max: [o.halfExtents[0], o.halfExtents[1], o.halfExtents[2]] },
  );
}

export function obbContainsPoint(o: OBB, p: Vec3Tuple): boolean {
  const l = quatRotate(quatConjugate(o.rotation), v3sub(p, o.centre));
  return Math.abs(l[0]) <= o.halfExtents[0] && Math.abs(l[1]) <= o.halfExtents[1] && Math.abs(l[2]) <= o.halfExtents[2];
}

export interface RayHit {
  /** Entry distance along the (normalised) ray; 0 when the origin is inside. */
  t: number;
  point: MutableVec3;
  /** Outward surface normal at the entry point ([0,0,0] when the origin is inside). */
  normal: MutableVec3;
}

/**
 * Ray vs AABB (slab method). `dir` need not be normalised; distances are in units of |dir|.
 * Returns the first hit with t in [0, maxT], or null.
 */
export function rayAABB(origin: Vec3Tuple, dir: Vec3Tuple, box: AABBLike, maxT = Infinity): RayHit | null {
  let tMin = 0;
  let tMax = maxT;
  let axis = -1;
  let sign = 0;
  for (let k = 0; k < 3; k++) {
    const i = k as 0 | 1 | 2;
    const o = origin[i];
    const d = dir[i];
    if (Math.abs(d) < 1e-12) {
      if (o < box.min[i] || o > box.max[i]) return null;
      continue;
    }
    let t1 = (box.min[i] - o) / d;
    let t2 = (box.max[i] - o) / d;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tMin) {
      tMin = t1;
      axis = k;
      sign = s;
    }
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }
  const normal: MutableVec3 = [0, 0, 0];
  if (axis >= 0) normal[axis as 0 | 1 | 2] = sign;
  return { t: tMin, point: v3add(origin, v3scale(dir, tMin)), normal };
}

/** Ray vs OBB: the ray is moved into the box frame and tested with {@link rayAABB}. */
export function rayOBB(origin: Vec3Tuple, dir: Vec3Tuple, o: OBB, maxT = Infinity): RayHit | null {
  const inv = quatConjugate(o.rotation);
  const lo = quatRotate(inv, v3sub(origin, o.centre));
  const ld = quatRotate(inv, dir);
  const h = o.halfExtents;
  const hit = rayAABB(lo, ld, { min: [-h[0], -h[1], -h[2]], max: [h[0], h[1], h[2]] }, maxT);
  if (!hit) return null;
  return { t: hit.t, point: v3add(origin, v3scale(dir, hit.t)), normal: quatRotate(o.rotation, hit.normal) };
}

// ---------------------------------------------------------------------------------------------
// 2D (XZ plane)
// ---------------------------------------------------------------------------------------------

/** Even-odd point-in-polygon on the XZ plane. Points exactly on an edge may go either way. */
export function pointInPolygon(p: Vec2, poly: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i] as Vec2;
    const b = poly[j] as Vec2;
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/** Squared distance from point to segment ab. */
export function distanceToSegmentSq(p: Vec2, a: Vec2, b: Vec2): number {
  const abx = b[0] - a[0];
  const abz = b[1] - a[1];
  const len2 = abx * abx + abz * abz;
  let t = len2 > 0 ? ((p[0] - a[0]) * abx + (p[1] - a[1]) * abz) / len2 : 0;
  t = clamp(t, 0, 1);
  const dx = a[0] + abx * t - p[0];
  const dz = a[1] + abz * t - p[1];
  return dx * dx + dz * dz;
}

/** Distance from point to the polygon boundary. */
export function distanceToPolygonEdge(p: Vec2, poly: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    best = Math.min(best, distanceToSegmentSq(p, poly[j] as Vec2, poly[i] as Vec2));
  }
  return Math.sqrt(best);
}

export function circleIntersectsSegment(centre: Vec2, radius: number, a: Vec2, b: Vec2): boolean {
  return distanceToSegmentSq(centre, a, b) <= radius * radius;
}

/** Proper or touching intersection of segments ab and cd. */
export function segmentsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const orient = (p: Vec2, q: Vec2, r: Vec2) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const onSeg = (p: Vec2, q: Vec2, r: Vec2) =>
    Math.min(p[0], r[0]) <= q[0] && q[0] <= Math.max(p[0], r[0]) && Math.min(p[1], r[1]) <= q[1] && q[1] <= Math.max(p[1], r[1]);
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  if (o1 === 0 && onSeg(a, c, b)) return true;
  if (o2 === 0 && onSeg(a, d, b)) return true;
  if (o3 === 0 && onSeg(c, a, d)) return true;
  if (o4 === 0 && onSeg(c, b, d)) return true;
  return false;
}

/** Circle vs AABB footprint on XZ. */
export function circleIntersectsAABBXZ(centre: Vec2, radius: number, box: AABBLike): boolean {
  const dx = Math.max(box.min[0] - centre[0], 0, centre[0] - box.max[0]);
  const dz = Math.max(box.min[2] - centre[1], 0, centre[1] - box.max[2]);
  return dx * dx + dz * dz <= radius * radius;
}

