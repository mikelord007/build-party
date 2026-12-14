import type { CoverLook } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { ART_H, ART_W, coverArt, phaseOf } from "./coverArtModel";

const look = (o: Partial<CoverLook> = {}): CoverLook => ({
  v: 1,
  zenith: "#5FA8E8",
  horizon: "#CFE8F7",
  timeOfDay: 10,
  weather: "clear",
  theme: "medieval",
  terrain: "island",
  water: "#38C0C8",
  mode: "sandbox",
  motif: "castle",
  extras: ["trees", "dragon"],
  ...o,
});

describe("designed cover art", () => {
  it("is deterministic per seed and differs between seeds", () => {
    expect(coverArt(look(), "rel_a")).toEqual(coverArt(look(), "rel_a"));
    expect(coverArt(look(), "rel_a").land.path).not.toBe(coverArt(look(), "rel_b").land.path);
  });

  it("puts the landmark on the land's high point, inside the picture", () => {
    for (const seed of ["rel_1", "rel_2", "rel_3", "dragon-keep"]) {
      const m = coverArt(look(), seed);
      expect(m.landmark.motif).toBe("castle");
      expect(m.landmark.x).toBeGreaterThan(40);
      expect(m.landmark.x).toBeLessThan(ART_W - 40);
      expect(m.landmark.y).toBeGreaterThan(40);
      expect(m.landmark.y).toBeLessThan(ART_H);
      expect(m.dragon).not.toBeNull();
      expect(m.trees.every((t) => Math.abs(t.x - m.landmark.x) >= 30)).toBe(true);
    }
  });

  it("follows time of day, weather, theme and terrain", () => {
    const night = coverArt(look({ timeOfDay: 23 }), "s");
    expect(night.phase).toBe("night");
    expect(night.moon).not.toBeNull();
    expect(night.stars.length).toBeGreaterThan(10);
    expect(night.sun).toBeNull();
    const day = coverArt(look(), "s");
    expect(day.sun).not.toBeNull();
    expect(day.tint.opacity).toBe(0);
    expect(coverArt(look({ theme: "winter" }), "s").treeKind).toBe("snowPine");
    expect(coverArt(look({ terrain: "floatingIsland", water: null }), "s").water).toBeNull();
    expect(coverArt(look({ terrain: "floatingIsland", water: null }), "s").land.under).not.toBeNull();
    expect(coverArt(look({ weather: "rain" }), "s").sun).toBeNull();
    // A custom sky wins over the time-of-day rig.
    expect(coverArt(look({ zenith: "#112233", horizon: "#445566" }), "s").sky.top).toBe("#112233");
    expect(phaseOf(6)).toBe("dawn");
    expect(phaseOf(18)).toBe("dusk");
  });

  it("draws a calm island when nothing is known about the world", () => {
    const m = coverArt(null, "rel_x");
    expect(m.landmark.motif).toBe("none");
    expect(m.trees.length).toBeGreaterThan(4);
    expect(m.water).not.toBeNull();
  });
});
