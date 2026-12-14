import { describe, expect, it } from "vitest";
import { avatarsInBox, avatarsWithin, clearOfAvatars } from "../src/placement.js";

describe("avatar clearance for new builds", () => {
  it("leaves a clear centre alone", () => {
    expect(clearOfAvatars({ centre: [0, 0], radius: 5, avatars: [[20, 0]] })).toEqual([0, 0]);
  });

  it("pushes a footprint off an avatar along the preferred direction, keeping the clearance", () => {
    const p = clearOfAvatars({ centre: [0, 0], radius: 8, avatars: [[0, 0]], direction: [0, 1], clearance: 2 })!;
    expect(p[0]).toBeCloseTo(0, 5);
    expect(p[1]).toBeGreaterThanOrEqual(10);
    expect(p[1]).toBeLessThan(12.5);
    expect(avatarsWithin(p, 8, [[0, 0]], 2)).toHaveLength(0);
  });

  it("clears several avatars at once and defaults to pushing away from the nearest", () => {
    const avatars: Array<[number, number]> = [[1, 0], [6, 0], [-3, 2]];
    const p = clearOfAvatars({ centre: [0, 0], radius: 4, avatars })!;
    expect(avatarsWithin(p, 4, avatars)).toHaveLength(0);
  });

  it("turns away from rejected ground and returns null when nothing works", () => {
    const p = clearOfAvatars({ centre: [0, 0], radius: 4, avatars: [[0, 0]], direction: [1, 0], accept: (q) => q[0] <= 0 })!;
    expect(p[0]).toBeLessThanOrEqual(0);
    expect(avatarsWithin(p, 4, [[0, 0]])).toHaveLength(0);
    expect(clearOfAvatars({ centre: [0, 0], radius: 4, avatars: [[0, 0]], accept: () => false })).toBeNull();
  });

  it("finds avatars inside a box grown by the clearance", () => {
    const box = { min: [0, 0, 0] as [number, number, number], max: [10, 5, 10] as [number, number, number] };
    expect(avatarsInBox(box, [[5, 5], [11, 5], [13, 5]], 2)).toEqual([[5, 5], [11, 5]]);
  });
});
