import { describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import { DEFAULT_LIMITS, sha256Hex } from "@buildparty/protocol";
import {
  BudgetExceededError,
  build,
  buildToGlb,
  checkGlb,
  dmath,
  encodePng,
  MeshBuilder,
  meshStats,
  parseGlb,
  previewItemsFromBuilt,
  renderPreview,
  sha256HexSync,
  sphere,
  validateMesh,
  writeGlb,
  box,
  cylinder,
  mergeMeshes,
  transformMesh,
  translation,
} from "../src/index.js";

describe("dmath", () => {
  it("matches Math within tight tolerances", () => {
    for (let x = -20; x <= 20; x += 0.37) {
      expect(dmath.sin(x)).toBeCloseTo(Math.sin(x), 12);
      expect(dmath.cos(x)).toBeCloseTo(Math.cos(x), 12);
      expect(dmath.atan(x)).toBeCloseTo(Math.atan(x), 12);
    }
    for (const [y, x] of [[1, 1], [-1, 2], [0.3, -4], [-2, -2], [0, -1], [5, 0]] as [number, number][]) expect(dmath.atan2(y, x)).toBeCloseTo(Math.atan2(y, x), 12);
    for (let v = -1; v <= 1; v += 0.125) expect(dmath.acos(v)).toBeCloseTo(Math.acos(v), 10);
  });
});

describe("sha256", () => {
  it("sync implementation matches the protocol's WebCrypto hash", async () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 1000, 100000]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 255);
      expect(sha256HexSync(bytes)).toBe(await sha256Hex(bytes));
    }
  });
});

describe("mesh toolkit", () => {
  it("builds valid, outward-facing closed shapes", () => {
    const b = new MeshBuilder(1);
    b.mat("a", { slot: "wallColour", colour: "#C8A0A0", roughness: 0.9, metalness: 0 });
    box(b, [-1, 0, -1], [1, 2, 1]);
    cylinder(b, 1, 1, 2, 8, { y0: 3 });
    sphere(b, 1, 8, 5);
    const m = b.build();
    expect(validateMesh(m)).toEqual([]);
    // outward: for a convex box the normals point away from the centre
    const s = meshStats(m);
    expect(s.triangles).toBeGreaterThan(12);
    for (let i = 0; i < 12 * 3; i += 3) {
      const t = [m.indices[i]!, m.indices[i + 1]!, m.indices[i + 2]!];
      const c = [0, 1, 2].map((k) => t.reduce((acc, v) => acc + m.positions[v * 3 + k]!, 0) / 3);
      const n = [0, 1, 2].map((k) => m.normals[t[0]! * 3 + k]!);
      if (c[1]! < 2.01) expect(n[0]! * c[0]! + n[1]! * (c[1]! - 1) + n[2]! * c[2]!).toBeGreaterThan(0);
    }
  });
  it("merges and transforms", () => {
    const b = new MeshBuilder(1);
    b.mat("a", { slot: null, colour: "#FFFFFF", roughness: 1, metalness: 0 });
    box(b, [0, 0, 0], [1, 1, 1]);
    const m = b.build();
    const moved = transformMesh(m, translation(5, 0, 0));
    expect(moved.bounds.min[0]).toBeCloseTo(5);
    const merged = mergeMeshes([m, moved]);
    expect(merged.indices.length).toBe(m.indices.length * 2);
    expect(validateMesh(merged)).toEqual([]);
  });
});

describe("GLB writer", () => {
  it("writes a minimal valid file with correct min/max and alignment", () => {
    const b = new MeshBuilder(1);
    b.mat("a", { slot: "wallColour", colour: "#AABBCC", roughness: 0.8, metalness: 0 });
    box(b, [-1, 0, -2], [1, 3, 2]);
    const glb = writeGlb({ roots: [{ name: "root", mesh: b.build() }] });
    expect(glb.byteLength % 4).toBe(0);
    const r = checkGlb(glb);
    expect(r.errors).toEqual([]);
    const g = parseGlb(glb);
    const acc = g.json.accessors!.find((a) => (a as { type: string }).type === "VEC3") as { min: number[]; max: number[] };
    expect(acc.min).toEqual([-1, 0, -2]);
    expect(acc.max).toEqual([1, 3, 2]);
  });
  it("embeds anchors, collision and provenance in extras", () => {
    const { glb } = buildToGlb({ kind: "creature", params: { variant: "dragon" } });
    const g = parseGlb(glb);
    const nodes = g.json.nodes as { name: string; extras?: Record<string, unknown> }[];
    const body = nodes.find((n) => n.name === "body")!;
    expect(JSON.stringify(body.extras)).toContain("saddle");
    expect(JSON.stringify(g.json.asset)).toContain("procgen");
    expect((g.json.animations as unknown[]).length).toBeGreaterThanOrEqual(3);
  });
});

describe("budgets", () => {
  it("throws typed errors when protocol limits are exceeded", () => {
    const tight = { ...DEFAULT_LIMITS, maxTrianglesPerAsset: 500 };
    expect(() => build({ kind: "castle", params: {} }, { limits: tight })).toThrow(BudgetExceededError);
    try {
      build({ kind: "castle", params: {} }, { limits: tight });
    } catch (e) {
      expect((e as BudgetExceededError).budget).toBe("trianglesPerAsset");
      expect((e as BudgetExceededError).limit).toBe(500);
    }
    const fewInstances = { ...DEFAULT_LIMITS, maxInstancesPerBatch: 5 };
    expect(() => build({ kind: "scatter", params: { maxItems: 200 } }, { limits: fewInstances })).toThrow(BudgetExceededError);
    const shallow = { ...DEFAULT_LIMITS, maxHierarchyDepth: 2 };
    expect(() => build({ kind: "creature", params: { variant: "dragon" } }, { limits: shallow })).toThrow(BudgetExceededError);
  });
  it("reports stats per asset", () => {
    const b = build({ kind: "house", params: {} });
    expect(b.stats.triangles).toBeGreaterThan(50);
    expect(b.stats.bytes).toBeGreaterThan(1000);
    expect(b.stats.lodTriangles.length).toBe(3);
    expect(b.stats.withinDesignBudget).toBe(true);
  });
});

describe("preview rasteriser", () => {
  it("renders a non-empty RGBA image and encodes a valid PNG", () => {
    const built = build({ kind: "chest", params: {} });
    const img = renderPreview(previewItemsFromBuilt(built), { yawDeg: 35, pitchDeg: 24 }, 64);
    expect(img.width).toBe(64);
    expect(img.rgba.length).toBe(64 * 64 * 4);
    const centre = (32 * 64 + 32) * 4;
    const corner = 0;
    expect(Array.from(img.rgba.slice(centre, centre + 3))).not.toEqual(Array.from(img.rgba.slice(corner, corner + 3)));
    const png = encodePng(img.rgba, img.width, img.height);
    expect(Array.from(png.slice(1, 4))).toEqual([80, 78, 71]);
    // IDAT round trip
    const idatAt = Buffer.from(png).indexOf("IDAT");
    const len = new DataView(png.buffer, png.byteOffset + idatAt - 4, 4).getUint32(0);
    const raw = inflateSync(png.slice(idatAt + 4, idatAt + 4 + len));
    expect(raw.length).toBe(64 * (64 * 4 + 1));
  });
});

describe("utf8", () => {
  it("decodes like TextDecoder and rejects malformed input when fatal", async () => {
    const { utf8Decode } = await import("../src/util/utf8.js");
    const { utf8Encode } = await import("@buildparty/protocol");
    for (const s of ["", "plain", "Ünïcødé ✓", "emoji 🐉🏰", "日本の城"]) expect(utf8Decode(utf8Encode(s), true)).toBe(new TextDecoder().decode(utf8Encode(s)));
    expect(() => utf8Decode(new Uint8Array([0xc3]), true)).toThrow();
    expect(() => utf8Decode(new Uint8Array([0xed, 0xa0, 0x80]), true)).toThrow();
    expect(utf8Decode(new Uint8Array([0x41, 0xff, 0x42]))).toBe("A�B");
  });
});
