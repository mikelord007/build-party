import { describe, expect, it } from "vitest";
import { type TerrainDescriptor, type TerrainEditRecord, DEFAULT_TERRAIN, rampRegion, sha256Hex } from "@buildparty/protocol";
import {
  type Heightfield,
  BUILDABLE_SLOPE_TAN,
  HeightfieldFormatError,
  applyTerrainEdit,
  applyTerrainEdits,
  buildTerrain,
  cellSize,
  createFlatHeightfield,
  decodeHeightfield,
  encodeHeightfield,
  generateTerrain,
  heightAt,
  normalAt,
  planApproachRamp,
  rampHeightAt,
  raycastTerrain,
  samplePosition,
  slopeAt,
  slopeTanAt,
  surfaceAt,
} from "../src/index.js";

const SMALL: TerrainDescriptor = { schemaVersion: 1, sizeMetres: 128, resolution: 65, seed: 7, generator: { kind: "island", version: 1, params: {} }, baked: null, seaLevel: 0 };
const island = generateTerrain(DEFAULT_TERRAIN);

function ramp(slope = 0.5): Heightfield {
  const hf = createFlatHeightfield(64, 65);
  for (let j = 0; j < 65; j++) for (let i = 0; i < 65; i++) hf.heights[j * 65 + i] = samplePosition(hf, i, j)[0] * slope;
  return hf;
}

describe("terrain generation", () => {
  it("is deterministic: grid hash is stable for a seed (golden)", async () => {
    const a = await sha256Hex(encodeHeightfield(generateTerrain(SMALL).heightfield));
    const b = await sha256Hex(encodeHeightfield(generateTerrain(SMALL).heightfield));
    expect(a).toBe(b);
    expect(a).toBe("3f0b3a250ebbd6d0880fc50c422ab67688fb280a8eea8ed79687b2d707246c70");
    expect(await sha256Hex(encodeHeightfield(island.heightfield))).toBe("68818b4cfc84a4c8b16c4509450c9102f1cb5eed79f8f1949c9790ecff23c74a");
    const other = await sha256Hex(encodeHeightfield(generateTerrain({ ...SMALL, seed: 8 }).heightfield));
    expect(other).not.toBe(a);
  });

  it("produces an island: sea at the edges, land in the middle, a prominent hill", () => {
    const hf = island.heightfield;
    const half = hf.size / 2;
    for (const [x, z] of [[-half, -half], [half, 0], [0, -half], [half, half]] as const) expect(heightAt(hf, x, z)).toBeLessThan(hf.seaLevel - 5);
    expect(heightAt(hf, 0, 0)).toBeGreaterThan(hf.seaLevel + 1);
    const max = Math.max(...hf.heights);
    expect(max).toBeGreaterThan(hf.seaLevel + 25);
    const lt = island.landmarks;
    expect(lt.hilltop[1]).toBe(max);
  });

  it("hilltop is the highest buildable point", () => {
    const hf = island.heightfield;
    const n = hf.resolution;
    const { hilltop, lakeCentre } = island.landmarks;
    for (let j = 1; j < n - 1; j += 2) {
      for (let i = 1; i < n - 1; i += 2) {
        const [x, z] = samplePosition(hf, i, j);
        if (slopeTanAt(hf, x, z) <= BUILDABLE_SLOPE_TAN * 0.9) expect(hf.heights[j * n + i]!).toBeLessThanOrEqual(hilltop[1]);
      }
    }
    expect(slopeTanAt(hf, hilltop[0], hilltop[2])).toBeLessThan(BUILDABLE_SLOPE_TAN);
    expect(lakeCentre).not.toBeNull();
  });

  it("lake sits below its surroundings, with a surface level between bed and rim", () => {
    const { lakeCentre, lakeSurface, lakeRadius } = island.landmarks;
    expect(lakeCentre && lakeSurface !== null && lakeRadius).toBeTruthy();
    const hf = island.heightfield;
    const c = lakeCentre!;
    expect(c[1]).toBeLessThan(lakeSurface!);
    expect(lakeSurface!).toBeGreaterThan(hf.seaLevel);
    // Every point on a ring just outside the basin is above the lake surface.
    for (let k = 0; k < 32; k++) {
      const a = (k / 32) * Math.PI * 2;
      const r = lakeRadius! * 1.3;
      expect(heightAt(hf, c[0] + Math.cos(a) * r, c[2] + Math.sin(a) * r)).toBeGreaterThan(lakeSurface!);
    }
    expect(surfaceAt(hf, c[0], c[2], { waterBodies: [{ centre: [c[0], c[2]], radius: lakeRadius!, level: lakeSurface! }] })).toBe("water");
  });

  it("spawn, village, beach and forest landmarks are sane", () => {
    const hf = island.heightfield;
    const { spawn, villageSite, beach, forestSites, lakeCentre, lakeRadius } = island.landmarks;
    expect(spawn[1]).toBeGreaterThan(hf.seaLevel + 1);
    expect(slopeAt(hf, spawn[0], spawn[2])).toBeLessThan(15);
    expect(spawn[1]).toBeCloseTo(heightAt(hf, spawn[0], spawn[2]), 4);
    const dl = Math.hypot(spawn[0] - lakeCentre![0], spawn[2] - lakeCentre![2]);
    expect(dl).toBeGreaterThan(lakeRadius!);
    expect(Math.hypot(spawn[0] - villageSite[0], spawn[2] - villageSite[2])).toBeLessThan(hf.size * 0.15);
    expect(villageSite[1]).toBeGreaterThan(hf.seaLevel + 1.5);
    expect(slopeAt(hf, villageSite[0], villageSite[2])).toBeLessThan(15);
    expect(beach.length).toBeGreaterThanOrEqual(4);
    for (const b of beach) {
      expect(b[1]).toBeGreaterThan(hf.seaLevel);
      expect(b[1]).toBeLessThan(hf.seaLevel + 1.6);
      expect(surfaceAt(hf, b[0], b[2])).toBe("sand");
    }
    expect(forestSites.length).toBeGreaterThanOrEqual(3);
    for (const f of forestSites) expect(f[1]).toBeGreaterThan(hf.seaLevel + 2);
  });

  it("supports flat and floating-island variants", () => {
    const flat = generateTerrain({ ...SMALL, generator: { kind: "flat", version: 1, params: { plainsHeight: 3 } } });
    expect(heightAt(flat.heightfield, 0, 0)).toBe(3);
    expect(flat.landmarks.lakeCentre).toBeNull();
    expect(flat.landmarks.hilltop[0]).toBe(0);
    expect(slopeAt(flat.heightfield, flat.landmarks.spawn[0], flat.landmarks.spawn[2])).toBe(0);
    const floating = generateTerrain({ ...SMALL, generator: { kind: "floatingIsland", version: 1, params: { floatAltitude: 50 } } });
    expect(heightAt(floating.heightfield, 0, 0)).toBeGreaterThan(50);
    expect(floating.landmarks.beach).toEqual([]);
    expect(floating.landmarks.spawn[1]).toBeGreaterThan(50);
  });
});

describe("sampling", () => {
  it("bilinear heightAt, normals and slopes", () => {
    const hf = ramp(0.5);
    expect(heightAt(hf, 10, 3)).toBeCloseTo(5);
    expect(heightAt(hf, 10.25, -7.3)).toBeCloseTo(5.125);
    expect(heightAt(hf, 1000, 0)).toBeCloseTo(16); // clamped to the edge
    const n = normalAt(hf, 0, 0);
    expect(n[0]).toBeCloseTo(-0.5 / Math.sqrt(1.25));
    expect(n[1]).toBeCloseTo(1 / Math.sqrt(1.25));
    expect(slopeAt(hf, 0, 0)).toBeCloseTo((Math.atan(0.5) * 180) / Math.PI);
    const flat = createFlatHeightfield(32, 33, 2);
    expect(normalAt(flat, 1, 1)).toEqual([-0, 1, -0]);
    expect(slopeAt(flat, 1, 1)).toBe(0);
  });

  it("raycasts against the heightfield", () => {
    const flat = createFlatHeightfield(64, 65, 2);
    const down = raycastTerrain(flat, [3, 10, -4], [0, -1, 0], 100)!;
    expect(down.point[0]).toBeCloseTo(3);
    expect(down.point[1]).toBeCloseTo(2);
    expect(down.distance).toBeCloseTo(8);
    expect(down.normal[1]).toBeCloseTo(1);
    expect(raycastTerrain(flat, [3, 10, -4], [0, 1, 0], 100)).toBeNull();
    expect(raycastTerrain(flat, [3, 10, -4], [0, -1, 0], 5)).toBeNull();
    expect(raycastTerrain(flat, [0, 1, 0], [1, 0, 0], 100)?.distance).toBe(0);
    expect(raycastTerrain(flat, [0, 5, 0], [1, 0, 0], 1000)).toBeNull();
    // Oblique ray onto the ramp y = 0.5x: from (-10, 20, 0) along (1,-1,0) hits x = 20/3.
    const r = ramp(0.5);
    const hit = raycastTerrain(r, [-10, 20, 0], [1, -1, 0], 100)!;
    expect(hit.point[0]).toBeCloseTo(20 / 3, 3);
    expect(hit.point[1]).toBeCloseTo(10 / 3, 3);
    expect(hit.distance).toBeCloseTo(Math.SQRT2 * (20 / 3 + 10), 3);
    // Entering the square from outside.
    const outside = raycastTerrain(flat, [-100, 10, 0], [1, -0.1, 0], 400)!;
    expect(outside.point[1]).toBeCloseTo(2);
    expect(outside.point[0]).toBeCloseTo(-20, 3);
    // ...but a ray that would only reach the ground beyond the far edge misses.
    expect(raycastTerrain(flat, [-100, 10, 0], [1, -0.05, 0], 400)).toBeNull();
    // Hits the generated island's hill from above.
    const top = island.landmarks.hilltop;
    const ih = raycastTerrain(island.heightfield, [top[0], top[1] + 50, top[2]], [0, -1, 0], 200)!;
    expect(ih.point[1]).toBeCloseTo(top[1], 3);
  });
});

describe("region edits", () => {
  const circle = { shape: "circle" as const, centre: [0, 0] as [number, number], radius: 10 };

  it("raise / lower with falloff, leaving the input untouched", () => {
    const hf = createFlatHeightfield(64, 65, 1);
    const raised = applyTerrainEdit(hf, { kind: "raise", region: circle, strength: 3, falloff: 4 });
    expect(heightAt(hf, 0, 0)).toBe(1);
    expect(heightAt(raised, 0, 0)).toBeCloseTo(4);
    expect(heightAt(raised, 5, 0)).toBeCloseTo(4);
    expect(heightAt(raised, 12, 0)).toBe(1);
    const h8 = heightAt(raised, 8, 0);
    expect(h8).toBeGreaterThan(1);
    expect(h8).toBeLessThan(4);
    expect(heightAt(raised, 7, 0)).toBeGreaterThan(h8);
    const lowered = applyTerrainEdit(raised, { kind: "lower", region: circle, strength: 3, falloff: 4 });
    expect(heightAt(lowered, 0, 0)).toBeCloseTo(1);
    expect(heightAt(lowered, 8, 0)).toBeCloseTo(1);
  });

  it("flatten, smooth and paint", () => {
    const r = ramp(0.5);
    const flat = applyTerrainEdit(r, { kind: "flatten", region: circle, strength: 1, falloff: 0, targetHeight: 7 });
    expect(heightAt(flat, 3, 3)).toBeCloseTo(7);
    expect(heightAt(flat, 20, 0)).toBeCloseTo(10);
    const auto = applyTerrainEdit(r, { kind: "flatten", region: circle, strength: 1, falloff: 2 });
    expect(heightAt(auto, 0, 0)).toBeCloseTo(0, 5);
    expect(heightAt(auto, 4, 0)).toBeCloseTo(0, 5);
    const spiky = createFlatHeightfield(64, 65, 0);
    spiky.heights[32 * 65 + 32] = 9;
    const smooth = applyTerrainEdit(spiky, { kind: "smooth", region: circle, strength: 1, falloff: 0 });
    expect(smooth.heights[32 * 65 + 32]).toBeCloseTo(1);
    const poly = { shape: "polygon" as const, points: [[-5, -5], [5, -5], [5, 5], [-5, 5]] as [number, number][] };
    const painted = applyTerrainEdit(createFlatHeightfield(64, 65, 5), { kind: "paint", region: poly, surface: "dirt", falloff: 0 });
    expect(surfaceAt(painted, 0, 0)).toBe("dirt");
    expect(surfaceAt(painted, 20, 20)).toBe("grass");
  });

  it("replays records deterministically in seq order", async () => {
    const author = { userId: "usr_a", via: "manual" as const };
    const recs: TerrainEditRecord[] = [
      { editId: "e2", seq: 2, revision: 3, operationId: "op_2", author, edit: { kind: "flatten", region: circle, strength: 1, falloff: 0, targetHeight: 0 } },
      { editId: "e1", seq: 1, revision: 2, operationId: "op_1", author, edit: { kind: "raise", region: circle, strength: 5, falloff: 0 } },
    ];
    const out = applyTerrainEdits(createFlatHeightfield(64, 65, 1), recs);
    expect(heightAt(out, 0, 0)).toBeCloseTo(0);
    const a = buildTerrain(SMALL, recs);
    const b = buildTerrain(SMALL, [...recs].reverse());
    expect(await sha256Hex(encodeHeightfield(a.heightfield))).toBe(await sha256Hex(encodeHeightfield(b.heightfield)));
  });

  it("ramp: grades along from->to, clamps past the ends, keeps the input, replays bit-exactly (golden)", async () => {
    const base = createFlatHeightfield(64, 65, 2);
    const from: [number, number, number] = [0, 10, -20], to: [number, number, number] = [0, 2, 10];
    const edit = { kind: "ramp" as const, region: rampRegion(from, to, 6, 2, 2), from, to, strength: 1, falloff: 2 };
    const out = applyTerrainEdit(base, edit);
    expect(heightAt(base, 0, 0)).toBe(2);
    expect(rampHeightAt(from, to, 0, -5)).toBeCloseTo(6);
    expect(rampHeightAt(from, to, 0, -30)).toBe(10);
    expect(rampHeightAt(from, to, 0, 30)).toBe(2);
    expect(heightAt(out, 0, -5)).toBeCloseTo(6, 4);
    expect(heightAt(out, 2, -5)).toBeCloseTo(6, 4); // flat across the core
    expect(heightAt(out, 0, -21)).toBeCloseTo(10, 4); // clamped before `from`
    expect(heightAt(out, 12, -5)).toBe(2); // outside the region
    // running grade along the centre line is 8 / 30 everywhere in the core (~15 degrees)
    let maxSlope = 0;
    for (let z = -19; z <= 9; z += 0.5) maxSlope = Math.max(maxSlope, slopeTanAt(out, 0, z));
    expect(maxSlope).toBeLessThan(8 / 30 + 0.02);
    expect(maxSlope).toBeGreaterThan(8 / 30 - 0.02);
    const rec = (seq: number): TerrainEditRecord => ({ editId: `r${seq}`, seq, revision: 1, operationId: "op_r", author: { userId: "usr_a", via: "agent" }, edit });
    const h1 = await sha256Hex(encodeHeightfield(applyTerrainEdits(generateTerrain(SMALL).heightfield, [rec(1)])));
    const h2 = await sha256Hex(encodeHeightfield(buildTerrain(SMALL, [rec(1)]).heightfield));
    expect(h1).toBe(h2);
    expect(h1).toBe(RAMP_GOLDEN);
  });

  it("planApproachRamp lands a graded ramp from a raised pad onto the ground below", () => {
    const hf = createFlatHeightfield(128, 129, 2);
    // a 10 m pad around the origin
    const pad = applyTerrainEdit(hf, { kind: "raise", region: { shape: "circle", centre: [0, 0], radius: 12 }, strength: 10, falloff: 1 });
    const plan = planApproachRamp(pad, [0, 12, 11], [0, 1], { maxGradeDeg: 16, width: 5, falloff: 3 })!;
    expect(plan.direction).toBe("down");
    expect(plan.landed).toBe(true);
    expect(plan.gradeTan).toBeLessThanOrEqual(Math.tan((16 * Math.PI) / 180) + 1e-6);
    expect(plan.to[1]).toBeCloseTo(2, 1);
    const out = applyTerrainEdit(pad, plan.edit);
    let maxDeg = 0;
    for (let z = 11; z <= plan.to[2] + 2; z += 0.5) maxDeg = Math.max(maxDeg, slopeAt(out, 0, z));
    expect(maxDeg).toBeLessThan(20);
    // already flush: no ramp
    expect(planApproachRamp(hf, [0, 2, 0], [1, 0])).toBeNull();
  });
});

const RAMP_GOLDEN = "8d8b13b3b6b64cbb9df8cf32829bd871269ed33528cd9232eebfd10fee4dfbff";

describe("encoding", () => {
  it("round-trips heights and paint, little-endian with header", () => {
    const hf = applyTerrainEdit(generateTerrain(SMALL).heightfield, {
      kind: "paint",
      region: { shape: "circle", centre: [0, 0], radius: 8 },
      surface: "rock",
      falloff: 0,
    });
    const bytes = encodeHeightfield(hf);
    expect(bytes.byteLength).toBe(32 + 65 * 65 * 5);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("BPHF");
    expect(bytes[4]).toBe(1);
    const back = decodeHeightfield(bytes);
    expect(back.resolution).toBe(65);
    expect(back.size).toBe(128);
    expect(Array.from(back.heights)).toEqual(Array.from(hf.heights));
    expect(Array.from(back.paint!)).toEqual(Array.from(hf.paint!));
    const plain = decodeHeightfield(encodeHeightfield(createFlatHeightfield(16, 3, 1.5, -2)));
    expect(plain.paint).toBeNull();
    expect(plain.seaLevel).toBe(-2);
    expect(cellSize(plain)).toBe(8);
  });

  it("rejects malformed blobs", () => {
    const good = encodeHeightfield(createFlatHeightfield(16, 3));
    expect(() => decodeHeightfield(good.slice(0, 10))).toThrow(HeightfieldFormatError);
    expect(() => decodeHeightfield(good.slice(0, good.length - 1))).toThrow(HeightfieldFormatError);
    const bad = good.slice();
    bad[0] = 0;
    expect(() => decodeHeightfield(bad)).toThrow(/magic/);
    const v2 = good.slice();
    v2[4] = 2;
    expect(() => decodeHeightfield(v2)).toThrow(/version/);
  });
});

describe("surface types", () => {
  it("classifies by height, slope and weather", () => {
    const r = ramp(0.5);
    expect(surfaceAt(r, -10, 0)).toBe("water");
    expect(surfaceAt(r, -10, 0, { weather: { kind: "snow", intensity: 0.8 } })).toBe("ice");
    expect(surfaceAt(r, 1, 0)).toBe("sand");
    expect(surfaceAt(r, 10, 0)).toBe("grass");
    expect(surfaceAt(r, 10, 0, { snowLine: 4 })).toBe("snow");
    expect(surfaceAt(r, 10, 0, { weather: { kind: "snow", intensity: 0.5 } })).toBe("snow");
    expect(surfaceAt(r, 10, 0, { waterLevel: 6 })).toBe("water");
    expect(surfaceAt(ramp(2), 10, 0)).toBe("rock");
  });
});
