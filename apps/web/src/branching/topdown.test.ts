import { describe, expect, it } from "vitest";
import { type MapColours, coastAlpha, terrainColour } from "./topdown";

const C: MapColours = {
  deep: [0, 0, 100],
  shallow: [0, 100, 100],
  sand: [240, 210, 140],
  grass: [130, 190, 90],
  grassShade: [80, 150, 70],
  rock: [150, 140, 160],
  snow: [250, 250, 255],
};

describe("map shoreline", () => {
  it("ramps smoothly from water to land around sea level", () => {
    expect(coastAlpha(-1)).toBe(0);
    expect(coastAlpha(1)).toBe(1);
    expect(coastAlpha(0)).toBeCloseTo(0.5, 9);
    let prev = -1;
    for (let h = -0.5; h <= 0.5; h += 0.05) {
      const a = coastAlpha(h);
      expect(a).toBeGreaterThanOrEqual(prev);
      prev = a;
    }
  });

  it("blends water and sand at the coast instead of a hard step", () => {
    const water = terrainColour(-0.6, C);
    const land = terrainColour(0.6, C);
    const coast = terrainColour(0, C);
    expect(water).toEqual(C.shallow);
    expect(land).toEqual(C.sand);
    for (let i = 0; i < 3; i++) {
      expect(coast[i]!).toBeGreaterThanOrEqual(Math.min(water[i]!, land[i]!));
      expect(coast[i]!).toBeLessThanOrEqual(Math.max(water[i]!, land[i]!));
    }
    expect(coast).not.toEqual(water);
    expect(coast).not.toEqual(land);
  });

  it("darkens deep water and climbs to snow", () => {
    expect(terrainColour(-20, C)).toEqual(C.deep);
    expect(terrainColour(60, C)).toEqual(C.snow);
  });
});
