/**
 * "Castle on the hill" + "walk over the bridge": generateStructure must propose a usable site
 * (foundation flatten + graded approach ramp) and the castle's gate must be passable, checked with
 * the game's own character controller (simulate). Every walker result carries diagnostics.
 */
import { buildTerrain } from "@buildparty/simulation";
import { describe, expect, it } from "vitest";
import { flatTerrain, islandTerrain, result, runTool } from "./helpers.js";

const STYLES = ["classic", "gothic", "japanese", "floating-fantasy"] as const;
const ISLAND = { descriptor: islandTerrain() };
const FLAT = { descriptor: flatTerrain(320, 161) };
const LM = buildTerrain(ISLAND.descriptor, []).landmarks;
const HILLTOP: [number, number] = [LM.hilltop[0], LM.hilltop[2]];
const VILLAGE: [number, number] = [LM.villageSite[0], LM.villageSite[2]];

type Site = "hilltop" | "flat";
const recipeOf = (style: string, scale: number, extra: Record<string, unknown> = {}) => ({ kind: "castle", seed: 3, params: { style, scale, ...extra } });

async function place(site: Site, style: string, scale: number) {
  const terrain = site === "hilltop" ? ISLAND : FLAT;
  const placement = site === "hilltop" ? { position: HILLTOP, faceToward: VILLAGE } : { position: [0, 0], yawDeg: 0 };
  const c = result(await runTool("generateStructure", { recipe: recipeOf(style, scale), rootId: "castle_main", placement, terrain, lods: false, preview: false }));
  const scene = (opts: { edits?: unknown[]; extra?: Record<string, unknown>; poses?: Record<string, string>; instanceFiles?: unknown[] } = {}) => ({
    terrain,
    terrainEdits: opts.edits ?? c.placement.terrainEdits,
    recipes: [{ recipe: recipeOf(style, scale, opts.extra), rootId: "castle_main", position: c.transform.position, yawDeg: c.placement.yawDeg, poses: opts.poses ?? {} }],
    ...(opts.instanceFiles ? { instanceFiles: opts.instanceFiles } : {}),
  });
  return { c, scene };
}

describe("hilltop castle approach (diagnosis)", () => {
  it("without the proposed site works the walker is stopped by the slope / the levelling cliff, and says so", async () => {
    const { c, scene } = await place("hilltop", "classic", 1);
    const f = c.placement.foundation;
    expect(f.needsLevelling).toBe(true);
    expect(f.step).toBeGreaterThan(15); // the footprint spans ~19 m of hillside
    // 1. terrain as generated: the castle (levelled to the mean height) floats above the hillside
    const raw = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", through: "none", scene: scene({ edits: [] }) }));
    expect(raw.pass).toBe(false);
    expect(raw.metrics.heightGap).toBeGreaterThan(3); // the entrance is metres above the walker
    expect(raw.metrics.endSlopeDeg).toBeGreaterThan(25);
    expect(raw.reason).toMatch(/slope \d+ deg/);
    // 2. only the foundation flatten: a cliff at the pad edge blocks the walker
    const pad = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", through: "none", scene: scene({ edits: [f.flatten] }) }));
    expect(pad.pass).toBe(false);
    expect(pad.metrics.blockedBy).toBe("terrain");
    expect(pad.metrics.endSlopeDeg).toBeGreaterThan(40);
    expect((pad.details as any).walk.outcome).toBe("stuck");
    // 3. with the proposed approach ramp it works
    const a = c.placement.approach;
    expect(a.direction).toBe("down");
    expect(a.landed).toBe(true);
    expect(a.gradeDeg).toBeLessThanOrEqual(16.01);
    expect(a.maxSlopeDeg).toBeLessThan(20);
    expect(c.placement.terrainEdits.map((e: any) => e.edit.kind)).toEqual(["flatten", "ramp", "paint"]);
  });
});

describe("castle entrance matrix: 4 styles x {hilltop island, flat} x scale {1, 2}", () => {
  for (const site of ["hilltop", "flat"] as const) {
    for (const style of STYLES) {
      for (const scale of [1, 2]) {
        it(`${style} x${scale} on ${site}: entrance usable into the courtyard and the bridge crossable`, async () => {
          const { c, scene } = await place(site, style, scale);
          const a = c.placement.approach;
          if (a) {
            expect(a.landed).toBe(true);
            expect(a.maxSlopeDeg).toBeLessThan(20);
          } else expect(site === "flat" && style !== "floating-fantasy").toBe(true);
          const ent = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", scene: scene() }));
          expect(ent.reason).toMatch(/walked through to the courtyard/);
          expect(ent.pass).toBe(true);
          expect(ent.metrics.entered).toBe(true);
          const e = c.anchors.entrance.position, gi = c.anchors.gateInside.position;
          const br = result(await runTool("simulate", { test: "bridgeClearance", from: [e[0], e[1] + 0.05, e[2]], to: gi, scene: scene(), maxSeconds: 40 }));
          expect(br.reason).toMatch(/crossed/);
          expect(br.pass).toBe(true);
          expect(br.metrics.maxDrop).toBeLessThan(0.5);
        });
      }
    }
  }
});

describe("still fails when genuinely blocked", () => {
  it("raised drawbridge, closed portcullis and trees in the corridor each fail with the culprit named", async () => {
    const { c, scene } = await place("hilltop", "classic", 1);
    const raised = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", scene: scene({ poses: { drawbridge: "closed" } }) }));
    expect(raised.pass).toBe(false);
    expect(raised.reason).toMatch(/could not get through/);
    expect(raised.metrics.blockedBy).toBe("castle_main-drawbridge");
    const e = c.anchors.entrance.position, gi = c.anchors.gateInside.position;
    const br = result(await runTool("simulate", { test: "bridgeClearance", from: [e[0], e[1] + 0.05, e[2]], to: gi, scene: scene({ poses: { drawbridge: "closed" } }), maxSeconds: 20 }));
    expect(br.pass).toBe(false);
    expect(br.metrics.blockedBy).toBe("castle_main-drawbridge");

    const portcullis = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", scene: scene({ poses: { portcullis: "closed" } }) }));
    expect(portcullis.pass).toBe(false);
    expect(portcullis.metrics.blockedBy).toBe("castle_main-portcullis");
    // the recipe param does the same
    const pc2 = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", scene: scene({ extra: { portcullis: "closed" } }) }));
    expect(pc2.pass).toBe(false);
    expect(pc2.metrics.blockedBy).toBe("castle_main-portcullis");

    // trees planted on the approach ramp
    const dir = c.placement.entranceFacing as [number, number];
    const items = [4, 8, 12, 16].flatMap((d) => [-1.2, 1.2].map((w) => {
      const x = e[0] + dir[0] * d + dir[1] * w, z = e[2] + dir[1] * d - dir[0] * w;
      return [x, e[1] - d * 0.28, z, 0, 1];
    }));
    const files = { "in/trees.json": JSON.stringify({ items }) };
    const trees = result(await runTool("simulate", { test: "entranceUsable", structureId: "castle_main", scene: scene({ instanceFiles: [{ path: "in/trees.json", radius: 0.6, height: 6 }] }) }, {}, files));
    expect(trees.pass).toBe(false);
    expect(trees.metrics.blockers).toBeGreaterThan(0);
    expect((trees.details as any).blockers[0].type).toBe("vegetation");
  });
});
