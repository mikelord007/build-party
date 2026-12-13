import { describe, expect, it } from "vitest";
import {
  createRng,
  derive,
  distanceToPolygonEdge,
  fbm2,
  gradientNoise2,
  hashString,
  mix32,
  obbContainsPoint,
  obbFromTransform,
  pointInPolygon,
  quatFromYawDeg,
  rayAABB,
  rayOBB,
  segmentsIntersect,
  smoothstep,
  valueNoise2,
  circleIntersectsAABBXZ,
  circleIntersectsSegment,
} from "../src/index.js";

describe("rng", () => {
  it("matches the xoshiro128** reference vector", () => {
    const r = createRng(0, [1, 2, 3, 4]);
    expect(Array.from({ length: 6 }, () => r.nextU32())).toEqual([11520, 0, 5927040, 70819200, 2031721883, 1637235492]);
  });

  it("produces golden values (bit-for-bit across engines)", () => {
    const r = createRng(12345);
    expect([r.nextU32(), r.nextU32(), r.nextU32(), r.nextU32(), r.nextU32()]).toEqual([518667457, 440444462, 4232892992, 3757857622, 3939018813]);
    const s = createRng("build-party");
    expect([s.float(), s.float(), s.int(1, 6), s.range(-5, 5)]).toEqual([0.1989198310766369, 0.35283265938051045, 1, -1.50965885957703]);
    expect([hashString("castle"), hashString(""), derive(1, "forest"), mix32(1)]).toEqual([3676405627, 2872998923, 1652146726, 1364076727]);
    expect([valueNoise2(7, 1.25, -3.5), gradientNoise2(7, 1.25, -3.5), fbm2(gradientNoise2, 7, 10.3, 4.7, { octaves: 5 })]).toEqual([
      0.10462798939079221, 0.15940494532836313, -0.2234129147873833,
    ]);
  });

  it("is reproducible, resumable and forkable", () => {
    const a = createRng(99);
    const b = createRng(99);
    for (let i = 0; i < 100; i++) expect(a.nextU32()).toBe(b.nextU32());
    const state = a.getState();
    const next = a.nextU32();
    expect(createRng(0, state).nextU32()).toBe(next);
    const c = createRng(5);
    const before = c.getState();
    const f1 = c.fork("trees");
    expect(c.getState()).toEqual(before);
    expect(createRng(5).fork("trees").nextU32()).toBe(f1.nextU32());
    expect(createRng(5).fork("rocks").nextU32()).not.toBe(createRng(5).fork("trees").nextU32());
    expect(derive(1, "a")).not.toBe(derive(1, "b"));
    expect(derive(1, "a")).not.toBe(derive(2, "a"));
  });

  it("int / range / pick / shuffle behave", () => {
    const r = createRng(1);
    const counts = new Array(6).fill(0) as number[];
    for (let i = 0; i < 6000; i++) {
      const v = r.int(1, 6);
      expect(Number.isInteger(v) && v >= 1 && v <= 6).toBe(true);
      counts[v - 1]! += 1;
    }
    for (const c of counts) expect(c).toBeGreaterThan(850);
    for (let i = 0; i < 1000; i++) {
      const f = r.float();
      expect(f >= 0 && f < 1).toBe(true);
      const x = r.range(-2, 3);
      expect(x >= -2 && x < 3).toBe(true);
    }
    expect(() => r.int(3, 1)).toThrow(RangeError);
    expect(() => r.pick([])).toThrow(RangeError);
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const sh = r.shuffle(items);
    expect([...sh].sort()).toEqual(items);
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(items).toContain(r.pick(items));
    expect(createRng(3).shuffle(items)).toEqual(createRng(3).shuffle(items));
  });

  it("noise is bounded, continuous and seed-dependent", () => {
    let maxStep = 0;
    let prev = gradientNoise2(3, 0, 0.37);
    for (let i = 1; i <= 2000; i++) {
      const x = i * 0.01;
      for (const n of [valueNoise2(3, x, 0.37), gradientNoise2(3, x, 0.37), fbm2(valueNoise2, 3, x, 0.37)]) {
        expect(n).toBeGreaterThanOrEqual(-1);
        expect(n).toBeLessThanOrEqual(1);
      }
      const g = gradientNoise2(3, x, 0.37);
      maxStep = Math.max(maxStep, Math.abs(g - prev));
      prev = g;
    }
    expect(maxStep).toBeLessThan(0.05);
    expect(gradientNoise2(3, 5, 5)).toBe(0); // zero at lattice points
    expect(valueNoise2(3, 1.5, 2.5)).not.toBe(valueNoise2(4, 1.5, 2.5));
  });
});

describe("math", () => {
  const box = { min: [-1, -1, -1], max: [1, 1, 1] } as const;

  it("ray vs AABB", () => {
    const hit = rayAABB([-5, 0, 0], [1, 0, 0], box)!;
    expect(hit.t).toBeCloseTo(4);
    expect(hit.point).toEqual([-1, 0, 0]);
    expect(hit.normal).toEqual([-1, 0, 0]);
    expect(rayAABB([-5, 3, 0], [1, 0, 0], box)).toBeNull();
    expect(rayAABB([-5, 0, 0], [-1, 0, 0], box)).toBeNull();
    expect(rayAABB([-5, 0, 0], [1, 0, 0], box, 3)).toBeNull();
    expect(rayAABB([0, 0, 0], [0, 1, 0], box)?.t).toBe(0);
    const diag = rayAABB([3, 3, 0], [-1, -1, 0], box)!;
    expect(diag.t).toBeCloseTo(2);
  });

  it("ray vs OBB and point containment", () => {
    const obb = obbFromTransform({ position: [10, 0, 0], rotation: quatFromYawDeg(45), scale: [2, 1, 1] }, box);
    expect(obb.halfExtents).toEqual([2, 1, 1]);
    expect(obbContainsPoint(obb, [10, 0, 0])).toBe(true);
    // Rotated 45deg about Y, the box's local +X axis points to (cos45, 0, -sin45).
    expect(obbContainsPoint(obb, [10 + 1.9 * Math.SQRT1_2, 0, -1.9 * Math.SQRT1_2])).toBe(true);
    expect(obbContainsPoint(obb, [10 + 1.9, 0, 0])).toBe(false);
    const hit = rayOBB([0, 0, 0], [1, 0, 0], obb)!;
    expect(hit.t).toBeGreaterThan(7);
    expect(hit.t).toBeLessThan(10);
    expect(obbContainsPoint(obb, [hit.point[0] + 0.01, 0, hit.point[2]])).toBe(true);
    expect(rayOBB([0, 5, 0], [1, 0, 0], obb)).toBeNull();
  });

  it("2D tests", () => {
    const square = [[0, 0], [10, 0], [10, 10], [0, 10]] as const;
    expect(pointInPolygon([5, 5], square)).toBe(true);
    expect(pointInPolygon([15, 5], square)).toBe(false);
    const concave = [[0, 0], [10, 0], [10, 10], [5, 3], [0, 10]] as const;
    expect(pointInPolygon([5, 8], concave)).toBe(false);
    expect(pointInPolygon([5, 1], concave)).toBe(true);
    expect(distanceToPolygonEdge([5, 2], square)).toBeCloseTo(2);
    expect(segmentsIntersect([0, 0], [10, 10], [0, 10], [10, 0])).toBe(true);
    expect(segmentsIntersect([0, 0], [1, 1], [2, 2], [3, 3])).toBe(false);
    expect(segmentsIntersect([0, 0], [2, 2], [2, 2], [3, 0])).toBe(true);
    expect(circleIntersectsSegment([0, 1], 1, [-5, 0], [5, 0])).toBe(true);
    expect(circleIntersectsSegment([0, 1.5], 1, [-5, 0], [5, 0])).toBe(false);
    expect(circleIntersectsAABBXZ([3, 0], 2.1, box)).toBe(true);
    expect(circleIntersectsAABBXZ([3, 3], 2.1, box)).toBe(false);
    expect(smoothstep(0, 1, 0.5)).toBe(0.5);
  });
});
