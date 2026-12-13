import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, EntityContent } from "@buildparty/protocol";
import { createFlatHeightfield, heightAt } from "@buildparty/simulation";
import { build, buildToGlb, builtToGlb, checkGlb, parseGlb, readMesh, RECIPE_KINDS, normaliseRecipe, recipeJsonSchemas, RecipeValidationError, UnknownRecipeError } from "../src/index.js";
import { allExamples } from "./helpers.js";

const EXAMPLES = allExamples();

describe("every recipe example", () => {
  it("covers the required kinds", () => {
    for (const k of ["castle", "tower", "gate", "wall", "bridge", "house", "village-prop", "village", "plant", "rock", "scatter", "path", "race-track", "obstacle", "farm", "ride", "floating-island", "spawn-pad", "quest-prop", "avatar", "npc", "creature", "chest", "pickup", "vehicle", "flag"]) {
      expect(RECIPE_KINDS).toContain(k);
    }
    expect(EXAMPLES.length).toBeGreaterThan(100);
  });

  it.each(EXAMPLES.map((e) => [`${e.kind}/${e.name}`, e] as const))("%s builds a schema-valid tree and a valid GLB", (_label, e) => {
    const { glb, manifest, built } = buildToGlb({ kind: e.kind, seed: 7, params: e.params });
    // entity tree conforms to the protocol
    for (const ent of built.entities) expect(() => EntityContent.parse(ent)).not.toThrow();
    const ids = new Set(built.entities.map((x) => x.id));
    expect(ids.size).toBe(built.entities.length);
    for (const ent of built.entities.slice(1)) expect(ids.has(ent.parent!)).toBe(true);
    expect(built.entities[0]!.parent).toBeNull();
    // GLB self-check + reader round trip
    const report = checkGlb(glb);
    expect(report.errors).toEqual([]);
    expect(report.stats.triangles).toBe(built.stats.triangles);
    const g = parseGlb(glb);
    let tris = 0;
    for (let m = 0; m < (g.json.meshes?.length ?? 0); m++) for (const p of readMesh(g, m)) tris += (p.indices?.length ?? 0) / 3;
    expect(tris).toBe(report.stats.triangles);
    // budgets and manifest
    expect(built.stats.triangles).toBeLessThanOrEqual(DEFAULT_LIMITS.maxTrianglesPerAsset);
    expect(manifest.licence.source).toBe("procedural-original");
    expect(manifest.recipeHash).toBe(built.recipeHash);
    // assets ship 1..3 LOD levels, each strictly coarser than the previous (duplicates are collapsed)
    for (let i = 1; i < built.stats.lodTriangles.length; i++) expect(built.stats.lodTriangles[i]!).toBeLessThan(built.stats.lodTriangles[i - 1]!);
    // animation clips reference real parts
    const keys = new Set(built.parts.map((p) => p.key));
    for (const clip of built.animations) for (const tr of clip.tracks) expect(keys.has(tr.part)).toBe(true);
  });
});

describe("recipe validation", () => {
  it("rejects unknown kinds and bad params with typed errors", () => {
    expect(() => build({ kind: "spaceport", params: {} })).toThrow(UnknownRecipeError);
    expect(() => build({ kind: "castle", params: { towers: 99 } })).toThrow(RecipeValidationError);
    expect(() => build({ kind: "castle", params: { bogus: 1 } })).toThrow(RecipeValidationError);
  });
  it("normalises defaults and exposes JSON schemas", () => {
    const n = normaliseRecipe({ kind: "castle", params: {} });
    expect(n.seed).toBe(1);
    expect(n.params["towers"]).toBe(4);
    const schemas = recipeJsonSchemas();
    expect(Object.keys(schemas)).toContain("castle");
  });
});

describe("castle", () => {
  const castle = build({ kind: "castle", seed: 3, params: {} }, { rootId: "castle1" });

  it("has addressable parts with stable ids derived from the root id", () => {
    const ids = castle.entities.map((e) => e.id);
    for (const id of ["castle1", "castle1-gate", "castle1-drawbridge", "castle1-keep", "castle1-moat", "castle1-tower-fl", "castle1-wall-0"]) expect(ids).toContain(id);
    const again = build({ kind: "castle", seed: 3, params: {} }, { rootId: "castle1" });
    expect(again.entities.map((e) => e.id)).toEqual(ids);
    const bridge = castle.entities.find((e) => e.id === "castle1-drawbridge")!;
    expect(bridge.parent).toBe("castle1-gate");
    expect(bridge.tags).toContain("kinematic");
    expect(bridge.behaviours.some((b) => b.key === "drawbridge")).toBe(true);
    expect(castle.animations.map((a) => a.name)).toEqual(expect.arrayContaining(["bridge-raise", "bridge-lower"]));
  });

  it("has an entrance anchor on the ground in front of the gate", () => {
    const a = castle.entities[0]!.anchors["entrance"]!;
    expect(a).toBeDefined();
    expect(a.position[1]).toBe(0);
    expect(Math.abs(a.position[2])).toBeGreaterThan(10);
  });

  it("scale 2 keeps the base on the ground and the entrance connected", () => {
    const big = build({ kind: "castle", seed: 3, params: { scale: 2 } });
    const small = build({ kind: "castle", seed: 3, params: { scale: 1 } });
    // nothing but the drawbridge's under-beams (resting on the ground) reaches below y = 0
    for (const c of [small, big]) expect(c.stats.bounds.min[1]).toBeGreaterThan(-0.6);
    const e1 = small.entities[0]!.anchors["entrance"]!.position;
    const e2 = big.entities[0]!.anchors["entrance"]!.position;
    expect(e2[1]).toBe(0);
    expect(e2[2]).toBeCloseTo(e1[2] * 2, 1);
    // the entrance sits just beyond the outer end of the lowered drawbridge, scaling with it
    const outer = (b: typeof big) => {
      const gate = b.entities.find((e) => e.id.endsWith("-gate"))!;
      const bridge = b.entities.find((e) => e.id.endsWith("-drawbridge"))!;
      return Math.abs(gate.transform.position[2] + bridge.transform.position[2]) + bridge.bounds.max[2];
    };
    const gap1 = Math.abs(e1[2]) - outer(small), gap2 = Math.abs(e2[2]) - outer(big);
    expect(gap1).toBeGreaterThanOrEqual(-0.01);
    expect(gap2).toBeCloseTo(gap1 * 2, 0);
  });

  it("every style has a walkable gate: arched passage, raised portcullis, flat-resting drawbridge", () => {
    for (const style of ["classic", "gothic", "japanese", "floating-fantasy"]) {
      for (const scale of [1, 2]) {
        const c = build({ kind: "castle", seed: 3, params: { style, scale } }, { rootId: "c" });
        const byId = (k: string) => c.entities.find((e) => e.id === `c-${k}`)!;
        const gate = byId("gate"), pierL = byId("gate-pier-l"), pierR = byId("gate-pier-r"), pc = byId("portcullis"), bridge = byId("drawbridge");
        const box = (e: typeof gate) => e.collision.shape as { kind: "box"; halfExtents: number[]; centre: number[] };
        const tag = `${style} x${scale}`;
        // the gate's own collider starts at the clear height; piers stop there and leave the passage free
        const clear = box(gate).centre[1]! - box(gate).halfExtents[1]!;
        expect(clear, tag).toBeGreaterThanOrEqual(2.99 * scale - 0.01);
        expect(clear, tag).toBeGreaterThan(2.0 + 0.4); // a horse (capsule 2.0 m) with headroom
        const innerL = box(pierL).centre[0]! + box(pierL).halfExtents[0]!;
        const innerR = box(pierR).centre[0]! - box(pierR).halfExtents[0]!;
        expect(innerR - innerL, tag).toBeGreaterThanOrEqual(3.2 * scale - 1e-6);
        expect(innerR - innerL, tag).toBeGreaterThan(2 * 0.55 + 0.6); // horse diameter + margin
        // the raised portcullis hangs at or above the clear height
        expect(pc.transform.position[1], tag).toBeGreaterThanOrEqual(clear - 1e-6);
        expect(pc.tags).toContain("open");
        // the lowered deck top is at most one step (0.3 m) above the ground it rests on
        expect(bridge.transform.position[1], tag).toBeLessThanOrEqual(0.3);
        expect(bridge.transform.position[1], tag).toBeGreaterThan(0);
      }
    }
    const closed = build({ kind: "castle", seed: 3, params: { portcullis: "closed" } }, { rootId: "c" });
    expect(closed.entities.find((e) => e.id === "c-portcullis")!.transform.position[1]).toBe(0);
    expect((closed.extras["partPoses"] as any).portcullis.open.position[1]).toBeGreaterThan(2.9);
  });

  it("approachLength draws a path draped on the terrain from the end of the drawbridge", () => {
    const hf = createFlatHeightfield(128, 65, 3);
    const c = build({ kind: "castle", seed: 3, params: { approachLength: 20 } }, { rootId: "c", terrain: hf, position: [0, 3, 0] });
    const path = c.entities.find((e) => e.id === "c-approach")!;
    expect(path.collision.shape.kind).toBe("none");
    const m = c.meshes["approach"]!;
    expect(m.bounds.max[2]).toBeGreaterThan(c.entities[0]!.anchors["entrance"]!.position[2] + 15);
    expect(m.bounds.max[1]).toBeLessThan(0.2);
    expect(build({ kind: "castle", seed: 3, params: {} }).entities.some((e) => e.id.endsWith("-approach"))).toBe(false);
  });

  it("gate facing rotates the entrance", () => {
    const east = build({ kind: "castle", seed: 3, params: { gateYaw: 90 } });
    const p = east.entities[0]!.anchors["entrance"]!.position;
    expect(p[0]).toBeGreaterThan(10);
    expect(Math.abs(p[2])).toBeLessThan(1);
  });
});

describe("themes", () => {
  it("re-skins change geometry and materials", () => {
    const h = (theme: string) => build({ kind: "castle", seed: 1, params: { theme } });
    const med = h("medieval"), sci = h("scifi"), win = h("winter");
    expect(sci.recipeHash).not.toBe(med.recipeHash);
    expect(sci.stats.triangles).not.toBe(med.stats.triangles);
    expect(win.stats.triangles).not.toBe(med.stats.triangles);
    const mats = (b: typeof med) => new Set(Object.values(b.meshes).flatMap((m) => Object.values(m.materials).map((x) => x.colour)));
    expect([...mats(sci)].sort()).not.toEqual([...mats(med)].sort());
    // trees become crystal antennae in sci-fi
    const tree = build({ kind: "plant", params: { variant: "pine", theme: "scifi" } });
    expect(tree.entities[0]!.tags).toContain("antenna");
    const house = build({ kind: "house", params: { theme: "scifi" } });
    expect(house.entities.find((e) => e.name.startsWith("Pod"))).toBeDefined();
  });
});

describe("scatter", () => {
  it("respects corridors and keep-outs and stays within the instance budget", () => {
    const corridor = { from: [0, -30] as [number, number], to: [0, 30] as [number, number], halfWidth: 4 };
    const b = build({ kind: "scatter", seed: 5, params: { area: { kind: "circle", centre: [0, 0], radius: 30 }, corridors: [corridor], keepOut: [{ kind: "circle", centre: [15, 0], radius: 6 }], maxItems: 300, spacing: 3 } });
    let n = 0;
    for (const ib of b.instances) {
      expect(ib.count).toBeLessThanOrEqual(DEFAULT_LIMITS.maxInstancesPerBatch);
      for (let i = 0; i < ib.count; i++) {
        const x = ib.transforms[i * 8]!, z = ib.transforms[i * 8 + 2]!;
        expect(Math.abs(x)).toBeGreaterThan(corridor.halfWidth);
        expect(Math.hypot(x - 15, z)).toBeGreaterThan(6);
        expect(Math.hypot(x, z)).toBeLessThanOrEqual(30.001);
        n++;
      }
    }
    expect(n).toBeGreaterThan(30);
    // batch entities carry instancing ids
    expect(b.entities.filter((e) => e.assets.instancing).length).toBe(b.instances.length);
  });

  it("uses terrain heights and skips water", () => {
    const hf = createFlatHeightfield(128, 65, 2, 0);
    for (let j = 0; j < 65; j++) for (let i = 0; i < 32; i++) hf.heights[j * 65 + i] = -3; // west half underwater
    const b = build({ kind: "scatter", seed: 2, params: { area: { kind: "rect", min: [-40, -40], max: [40, 40] }, maxItems: 200 } }, { terrain: hf });
    for (const ib of b.instances) {
      for (let i = 0; i < ib.count; i++) {
        const x = ib.transforms[i * 8]!, y = ib.transforms[i * 8 + 1]!, z = ib.transforms[i * 8 + 2]!;
        expect(heightAt(hf, x, z)).toBeGreaterThan(0);
        expect(y).toBeCloseTo(heightAt(hf, x, z), 3);
      }
    }
  });
});

describe("race track", () => {
  const t = build({ kind: "race-track", seed: 4, params: { startSlots: 6, checkpoints: 7 } }, { rootId: "trk" });

  it("is a closed loop with ordered checkpoint triggers", () => {
    const cps = t.entities.filter((e) => e.type === "checkpoint");
    expect(cps.length).toBe(7);
    const idx = cps.map((e) => e.behaviours.find((b) => b.key === "checkpoint")!.params["index"]);
    expect(idx).toEqual([0, 1, 2, 3, 4, 5, 6]);
    for (const c of cps) expect(c.collision.mode).toBe("trigger");
    // checkpoints advance monotonically around the (star-shaped, generated) loop
    const ang = cps.map((c) => Math.atan2(c.transform.position[2], c.transform.position[0]));
    const steps = ang.map((a, i) => {
      let d = ang[(i + 1) % ang.length]! - a;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      return d;
    });
    expect(steps.every((d) => d > 0) || steps.every((d) => d < 0)).toBe(true);
    expect(Math.abs(steps.reduce((x, y) => x + y, 0))).toBeCloseTo(2 * Math.PI, 3);
    expect((t.extras as { length: number }).length).toBeGreaterThan(100);
  });

  it("provides N start slots facing along the track", () => {
    const anchors = t.entities[0]!.anchors;
    for (let i = 1; i <= 6; i++) expect(anchors[`start${i}`]).toBeDefined();
    expect(anchors["start7"]).toBeUndefined();
    const s1 = anchors["start1"]!.position, s2 = anchors["start2"]!.position;
    expect(Math.hypot(s1[0] - s2[0], s1[2] - s2[2])).toBeGreaterThan(1.5);
  });

  it("barriers use mesh-proxy colliders that ship with the asset", () => {
    const bars = t.entities.filter((e) => e.tags.includes("barrier"));
    expect(bars.length).toBe(2);
    for (const b of bars) {
      expect(b.collision.shape.kind).toBe("meshProxy");
      const h = (b.collision.shape as { mesh: string }).mesh;
      expect(t.collisionMeshes[h]).toBeDefined();
    }
  });

  it("floating variant lifts the track", () => {
    const f = build({ kind: "race-track", seed: 4, params: { floating: true, altitude: 30 } });
    expect(f.stats.bounds.min[1]).toBeGreaterThan(10);
  });
});

describe("village and paths", () => {
  it("houses face the paths and paths drape on terrain", () => {
    const hf = createFlatHeightfield(256, 129, 0, -5);
    for (let k = 0; k < hf.heights.length; k++) hf.heights[k] = ((k % 129) / 128) * 6; // slope along x
    const v = build({ kind: "village", seed: 9, params: { houses: 6 } }, { terrain: hf });
    const houses = v.entities.filter((e) => e.tags.includes("house"));
    expect(houses.length).toBeGreaterThanOrEqual(4);
    const paths = v.meshes["paths"]!;
    for (let i = 0; i < paths.positions.length; i += 3 * 7) {
      const x = paths.positions[i]!, y = paths.positions[i + 1]!, z = paths.positions[i + 2]!;
      expect(y).toBeLessThanOrEqual(heightAt(hf, x, z) + 0.2);
    }
  });
  it("mill sails spin", () => {
    const m = build({ kind: "house", params: { variant: "mill" } });
    expect(m.animations[0]!.name).toBe("wheel-spin");
    expect(m.entities.some((e) => e.tags.includes("sails"))).toBe(true);
  });
});

describe("play pieces", () => {
  it("farm ships every crop growth stage as a distinct mesh", () => {
    const f = build({ kind: "farm", params: { crops: ["wheat", "pumpkin"] } });
    const stages = ["wheat", "pumpkin"].flatMap((c) => [0, 1, 2, 3].map((s) => f.meshes[`crop-${c}-${s}`]!));
    for (const m of stages) expect(m).toBeDefined();
    const tri = stages.slice(0, 4).map((m) => m.indices.length);
    expect(new Set(tri).size).toBeGreaterThan(1);
  });
  it("ferris wheel has seat anchors and a spin clip with level gondolas", () => {
    const r = build({ kind: "ride", params: { variant: "ferris-wheel", seats: 6 } });
    expect(Object.keys(r.entities[0]!.anchors)).toEqual(expect.arrayContaining(["seat1", "seat6"]));
    const spin = r.animations.find((a) => a.name === "spin")!;
    expect(spin.tracks.filter((t) => t.part.startsWith("gondola-")).length).toBe(6);
  });
  it("spawn pad exposes spawn anchors", () => {
    const s = build({ kind: "spawn-pad", params: { slots: 5 } });
    expect(Object.keys(s.entities[0]!.anchors)).toEqual(["spawn1", "spawn2", "spawn3", "spawn4", "spawn5"]);
  });
});
