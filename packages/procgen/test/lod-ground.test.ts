import { describe, expect, it } from "vitest";
import { quatFromYawDeg, quatRotate } from "@buildparty/protocol";
import { createFlatHeightfield, heightAt, samplePosition, type Heightfield } from "@buildparty/simulation";
import { build, builtToGlb, contentHashSync, groundSampler, LOD_DETAILS } from "../src/index.js";
import type { Q } from "../src/mesh/matrix.js";
import { allExamples } from "./helpers.js";

describe("LOD levels", () => {
  const EXAMPLES = allExamples();

  it.each(EXAMPLES.map((e) => [`${e.kind}/${e.name}`, e] as const))("%s: every claimed LOD is strictly coarser and byte-distinct", (_label, e) => {
    const built = build({ kind: e.kind, seed: 1, params: e.params });
    const k = built.stats.lodTriangles.length;
    expect(k).toBeGreaterThanOrEqual(1);
    expect(k).toBeLessThanOrEqual(LOD_DETAILS.length);
    // every mesh ships exactly the asset's level count
    for (const [key, levels] of Object.entries(built.lods)) expect(levels.length, key).toBe(k);
    // strictly decreasing triangle counts LOD0 > LOD1 > LOD2 ...
    for (let i = 1; i < k; i++) expect(built.stats.lodTriangles[i]!).toBeLessThan(built.stats.lodTriangles[i - 1]!);
    // no two LOD GLBs are byte-identical
    const hashes = Array.from({ length: k }, (_, i) => contentHashSync(builtToGlb(built, { lod: i as 0 | 1 | 2 })));
    expect(new Set(hashes).size).toBe(k);
    // asking for a level the asset does not have clamps to its coarsest level (no LOD0 fallback)
    for (let i = k; i < LOD_DETAILS.length; i++) expect(contentHashSync(builtToGlb(built, { lod: i as 0 | 1 | 2 }))).toBe(hashes[k - 1]);
  });

  it("castles (and the main structures / characters) ship three genuinely distinct levels", () => {
    const three = EXAMPLES.filter((e) => e.kind === "castle" || ["tower/round", "gate/classic", "house/cottage", "avatar/bean", "creature/dragon", "vehicle/kart"].includes(`${e.kind}/${e.name}`));
    expect(three.length).toBeGreaterThanOrEqual(13);
    for (const e of three) {
      const t = build({ kind: e.kind, seed: 1, params: e.params }).stats.lodTriangles;
      expect(t.length, `${e.kind}/${e.name}`).toBe(3);
      expect(t[0]! > t[1]! && t[1]! > t[2]!, `${e.kind}/${e.name}: ${t.join("/")}`).toBe(true);
    }
  });

  it("castle LOD2 drops crenellations: the wall parts lose their merlons", () => {
    const c = build({ kind: "castle", seed: 1, params: {} });
    const wall = c.lods["wall-0"]!;
    expect(wall.length).toBe(3);
    expect(wall[2]!.indices.length).toBeLessThan(wall[1]!.indices.length);
  });

  it("lods: false keeps a single level and the legacy [LOD0, 0, 0] stats shape", () => {
    const b = build({ kind: "castle", seed: 1, params: {} }, { lods: false });
    for (const levels of Object.values(b.lods)) expect(levels.length).toBe(1);
    expect(b.stats.lodTriangles).toEqual([b.stats.triangles, 0, 0]);
  });
});

describe("groundSampler", () => {
  // Asymmetric plane (bilinear interpolation reproduces it exactly): a wrong rotation samples wrong heights.
  const f = (x: number, z: number) => 0.25 * x + 0.6 * z + 5;
  const hf: Heightfield = (() => {
    const h = createFlatHeightfield(256, 129, 0, -50);
    for (let j = 0; j < h.resolution; j++) {
      for (let i = 0; i < h.resolution; i++) {
        const [x, z] = samplePosition(h, i, j);
        h.heights[j * h.resolution + i] = f(x, z);
      }
    }
    return h;
  })();
  const position: [number, number, number] = [10, 2, -6];
  const local: [number, number][] = [[3, 4], [-7.5, 2], [0, -11], [12, 9.25]];

  it("without rotation samples at position + local (unchanged behaviour)", () => {
    const g = groundSampler({ terrain: hf, position })!;
    for (const [x, z] of local) expect(g(x, z)).toBeCloseTo(f(x + 10, z - 6) - 2, 3);
  });

  it("yaw 90: local +Z maps to world +X and local +X to world -Z", () => {
    const g = groundSampler({ terrain: hf, position, rotation: quatFromYawDeg(90) as Q })!;
    // local (3, 4) -> world (10 + 4, -6 - 3)
    expect(g(3, 4)).toBeCloseTo(f(14, -9) - 2, 3);
    // the unrotated answer would be clearly different
    expect(Math.abs(g(3, 4) - (f(13, -2) - 2))).toBeGreaterThan(1);
  });

  it.each([90, 37.5, -120, 180])("yaw %s matches the protocol/worker placement convention (quatFromYawDeg + quatRotate)", (yaw) => {
    const q = quatFromYawDeg(yaw);
    const g = groundSampler({ terrain: hf, position, rotation: q as Q })!;
    for (const [x, z] of local) {
      const w = quatRotate(q, [x, 0, z]);
      expect(g(x, z)).toBeCloseTo(f(w[0] + position[0], w[2] + position[2]) - position[1], 3);
    }
  });

  it("a path built under a rotated root drapes on the real world ground", () => {
    const yaw = 37.5;
    const q = quatFromYawDeg(yaw) as Q;
    const b = build({ kind: "path", seed: 1, params: { points: [[-20, -10], [0, 5], [25, 12]], width: 3 } }, { terrain: hf, position, rotation: q, lods: false });
    const m = b.meshes["root"]!;
    let onTop = 0;
    for (let i = 0; i < m.positions.length; i += 3) {
      const w = quatRotate(q, [m.positions[i]!, m.positions[i + 1]!, m.positions[i + 2]!]);
      const wx = w[0] + position[0], wy = w[1] + position[1], wz = w[2] + position[2];
      const ground = heightAt(hf, wx, wz);
      expect(wy).toBeLessThanOrEqual(ground + 0.15);
      if (Math.abs(wy - ground) < 0.15) onTop++;
    }
    expect(onTop).toBeGreaterThan(20);
  });
});
