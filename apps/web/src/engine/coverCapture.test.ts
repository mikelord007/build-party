import { describe, expect, it } from "vitest";
import { boxRadius, coverPose, framingDistance, landBounds, liftAboveGround, unionBoxes, viewDirection } from "./coverCapture";

describe("cover framing", () => {
  it("looks at the box centre from the requested elevation and azimuth", () => {
    const p = coverPose({ min: [-5, 0, -5], max: [5, 10, 5] }, { fovDeg: 55, aspect: 1.6, elevationDeg: 30, azimuthDeg: 45 });
    expect(p.target).toEqual([0, 5, 0]);
    const d = [p.position[0] - p.target[0], p.position[1] - p.target[1], p.position[2] - p.target[2]];
    const len = Math.hypot(d[0]!, d[1]!, d[2]!);
    expect(len).toBeCloseTo(p.distance, 6);
    expect(Math.asin(d[1]! / len) * (180 / Math.PI)).toBeCloseTo(30, 6);
    // 45 degrees azimuth: equal +X and +Z offsets.
    expect(d[0]!).toBeCloseTo(d[2]!, 6);
    expect(d[0]!).toBeGreaterThan(0);
  });

  it("shows fit x radius as the half-size of the tighter axis", () => {
    const r = 10;
    // Wide picture: the vertical axis is the tighter one.
    const d = framingDistance(r, 60, 1.6, 1.6);
    expect(Math.tan((30 * Math.PI) / 180) * d).toBeCloseTo(1.6 * r, 6);
    // Tall picture: the horizontal axis is tighter, so the camera pulls further back.
    expect(framingDistance(r, 60, 0.5, 1.6)).toBeGreaterThan(d);
  });

  it("never puts the camera inside the thing", () => {
    expect(framingDistance(10, 55, 1.6, 0.1)).toBeGreaterThan(10);
  });

  it("clamps the framed radius", () => {
    expect(coverPose({ min: [0, 0, 0], max: [1, 1, 1] }, { fovDeg: 55, aspect: 1.6, minRadius: 12 }).radius).toBe(12);
    expect(coverPose({ min: [-500, 0, -500], max: [500, 1, 500] }, { fovDeg: 55, aspect: 1.6, maxRadius: 90 }).radius).toBe(90);
  });

  it("unions boxes and skips non-finite ones", () => {
    expect(unionBoxes([{ min: [0, 0, 0], max: [1, 1, 1] }, { min: [-2, 0.5, 3], max: [0, 4, 5] }, { min: [NaN, 0, 0], max: [1, 1, 1] }])).toEqual({ min: [-2, 0, 0], max: [1, 4, 5] });
    expect(unionBoxes([])).toBeNull();
    expect(boxRadius({ min: [0, 0, 0], max: [2, 0, 0] })).toBe(1);
  });

  it("finds the land above sea level", () => {
    const n = 9;
    const heights = new Float32Array(n * n).fill(-5);
    // A 3x3 bump in the middle (samples 3..5 on both axes).
    for (let j = 3; j <= 5; j++) for (let i = 3; i <= 5; i++) heights[j * n + i] = j === 4 && i === 4 ? 12 : 2;
    const b = landBounds({ size: 80, resolution: n, heights, seaLevel: 0 }, 1)!;
    expect(b.min[0]).toBeCloseTo(-10);
    expect(b.max[0]).toBeCloseTo(10);
    expect(b.max[1]).toBe(12);
    expect(landBounds({ size: 80, resolution: n, heights: new Float32Array(n * n).fill(-1), seaLevel: 0 })).toBeNull();
  });

  it("lifts a pose that would sit under a hill", () => {
    const p = { position: [0, 3, 0] as [number, number, number], target: [0, 0, 10] as [number, number, number], distance: 10, radius: 4 };
    expect(liftAboveGround(p, 20).position[1]).toBe(24);
    expect(liftAboveGround(p, -10)).toBe(p);
  });

  it("view direction is a unit vector", () => {
    const v = viewDirection(33, 210);
    expect(Math.hypot(...v)).toBeCloseTo(1, 9);
  });
});
