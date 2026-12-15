import { describe, expect, it } from "vitest";
import { DEFAULT_TERRAIN } from "@buildparty/protocol";
import { buildTerrain } from "@buildparty/simulation";
import { BIOME_KITS, biomeFor, decorBlocked, planDecoration, type DecorItem } from "../src/decor/index.js";
import { DECOR_INFO } from "../src/recipes/decor.js";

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
    // "forest" must not win over the kelp: a kelp forest is underwater scenery.
    expect(biomeFor("Kelp forest at night with glowing jellyfish")).toBe("underwater");
    expect(biomeFor("a seaweed garden on the sea floor")).toBe("underwater");
  });

  it("every biome has a tall layer: whole-island fills are never ground cover only", () => {
    for (const biome of Object.keys(BIOME_KITS) as (keyof typeof BIOME_KITS)[]) {
      const p = planDecoration({ ...base, biome, maxInstances: 6000 });
      const trees = Object.entries(p.stats.bySpecies).filter(([s]) => DECOR_INFO[s as keyof typeof DECOR_INFO].category === "tree");
      const count = trees.reduce((n, [, c]) => n + (c ?? 0), 0);
      expect(count, biome).toBeGreaterThanOrEqual(200);
      expect(Math.max(...trees.map(([s]) => DECOR_INFO[s as keyof typeof DECOR_INFO].height)), biome).toBeGreaterThanOrEqual(5);
    }
    // A kelp forest reads as one: tall kelp is the most common big thing.
    const kelp = planDecoration({ ...base, biome: "underwater", maxInstances: 6000 });
    expect(kelp.stats.bySpecies.kelp ?? 0).toBeGreaterThan(1200);
    expect(DECOR_INFO.kelp.height).toBeGreaterThanOrEqual(8);
  });
});
