import { describe, expect, it } from "vitest";
import { DEFAULT_TERRAIN } from "@buildparty/protocol";
import { buildTerrain } from "@buildparty/simulation";
import { BIOME_KITS, biomeFor, decorBlocked, planDecoration, type DecorItem } from "../src/decor/index.js";

const terrain = buildTerrain(DEFAULT_TERRAIN);
const base = { seed: "w1", heightfield: terrain.heightfield, landmarks: terrain.landmarks } as const;
const all = (items: Partial<Record<string, DecorItem[]>>) => Object.values(items).flatMap((v) => v ?? []);

describe("decoration planner", () => {
  it("is deterministic and biome specific", () => {
    const a = planDecoration({ ...base, biome: "temperate" });
    const b = planDecoration({ ...base, biome: "temperate" });
    expect(a.items).toEqual(b.items);
    expect(a.stats.total).toBeGreaterThan(2000);
    expect(a.stats.total).toBeLessThanOrEqual(4500);
    const snow = planDecoration({ ...base, biome: "snow" });
    expect(snow.items).not.toEqual(a.items);
    expect(snow.items.palm).toBeUndefined();
    expect(Object.keys(snow.items).length).toBeGreaterThan(4);
    expect(BIOME_KITS.snow.label.length).toBeGreaterThan(0);
  });

  it("keeps out of the sea, spawn, build keep-outs, and stays in its area", () => {
    const keep = [{ kind: "circle", x: 40, z: 40, r: 25 } as const];
    const spawn = [[0, 0]] as const;
    const p = planDecoration({ ...base, biome: "temperate", keepOuts: keep, spawnPoints: spawn });
    const items = all(p.items);
    for (const [x, y, z] of items) {
      expect(decorBlocked(x, z, 0, keep)).toBe(false);
      expect(y).toBeGreaterThan(terrain.heightfield.seaLevel - 0.6);
    }
    expect(items.filter(([x, , z]) => Math.hypot(x, z) < 4).length).toBe(0);

    const area = planDecoration({ ...base, biome: "tropical", area: { x: 30, z: -20, radius: 40 } });
    expect(area.stats.total).toBeGreaterThan(0);
    for (const [x, , z] of all(area.items)) expect(Math.hypot(x - 30, z + 20)).toBeLessThanOrEqual(40.5);
  });

  it("honours caps and species overrides", () => {
    const p = planDecoration({ ...base, biome: "temperate", maxInstances: 500 });
    expect(p.stats.total).toBeLessThanOrEqual(500);
    const only = planDecoration({ ...base, biome: "temperate", species: ["pine"], area: { x: 0, z: 0, radius: 80 } });
    expect(Object.keys(only.items)).toEqual(["pine"]);
  });

  it("maps prompts to biomes", () => {
    expect(biomeFor("a snowy mountain village")).toBe("snow");
    expect(biomeFor("tropical beach resort")).toBe("tropical");
    expect(biomeFor("a quiet park")).toBe("temperate");
    expect(biomeFor("a floating island with a waterfall")).toBe("temperate");
  });
});
