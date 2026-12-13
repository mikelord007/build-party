import { describe, expect, it } from "vitest";
import { buildGlb, validateGlb, DEFAULT_GLB_BUDGETS } from "../src/glb.ts";

/** One triangle (3 VEC3 float positions = 36 bytes) + 3 uint16 indices (6 bytes, padded to 8) + optional PNG. */
function triangleGlb(opts: { nodeExtra?: Record<string, unknown>; json?: (j: any) => void; png?: { w: number; h: number } } = {}) {
  const pos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]);
  const idx = new Uint16Array([0, 1, 2]);
  const parts: Uint8Array[] = [new Uint8Array(pos.buffer), new Uint8Array(8)];
  new Uint8Array(parts[1]!.buffer).set(new Uint8Array(idx.buffer));
  let png: Uint8Array | undefined;
  if (opts.png) {
    png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, opts.png.w);
    new DataView(png.buffer).setUint32(20, opts.png.h);
    parts.push(png);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const bin = new Uint8Array(total);
  let o = 0;
  for (const p of parts) bin.set(p, o), (o += p.length);
  const json: any = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, ...opts.nodeExtra }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: total }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
      ...(png ? [{ buffer: 0, byteOffset: 44, byteLength: 24 }] : []),
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [2, 3, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    ...(png ? { images: [{ bufferView: 2, mimeType: "image/png" }], textures: [{ source: 0 }] } : {}),
  };
  opts.json?.(json);
  return buildGlb(json, bin);
}

describe("validateGlb", () => {
  it("accepts a minimal valid GLB and reports stats, bbox and units", () => {
    const r = validateGlb(triangleGlb({ png: { w: 512, h: 256 } }));
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.stats).toMatchObject({ version: 2, triangles: 1, vertices: 3, meshes: 1, skins: 0, animations: 0, unitsGuess: "meters (plausible)" });
    expect(r.stats.boundingBox?.size).toEqual([2, 3, 0]);
    expect(r.stats.textures).toEqual([{ index: 0, mimeType: "image/png", width: 512, height: 256 }]);
  });

  it("applies node transforms to the bounding box and flags centimetre-scale assets", () => {
    const r = validateGlb(triangleGlb({ nodeExtra: { scale: [1000, 1000, 1000], translation: [5, 0, 0] } }));
    expect(r.stats.boundingBox?.min[0]).toBe(5);
    expect(r.stats.boundingBox?.size[1]).toBe(3000);
    expect(r.stats.unitsGuess).toMatch(/centimeters/);
  });

  it("rejects a truncated file", () => {
    const good = triangleGlb();
    const r = validateGlb(good.subarray(0, good.length - 10));
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/truncated/);
    expect(validateGlb(good.subarray(0, 10)).errors.join()).toMatch(/truncated/);
  });

  it("rejects bad magic / wrong version", () => {
    const g = triangleGlb();
    const bad = g.slice();
    bad[0] = 0;
    expect(validateGlb(bad).errors.join()).toMatch(/magic/);
    const v1 = g.slice();
    new DataView(v1.buffer).setUint32(4, 1, true);
    expect(validateGlb(v1).errors.join()).toMatch(/version 1/);
  });

  it("rejects external buffer and image URIs", () => {
    const r = validateGlb(
      triangleGlb({
        json: (j) => {
          j.buffers.push({ byteLength: 10, uri: "https://evil.example/data.bin" });
          j.images = [{ uri: "textures/wood.png" }];
        },
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/buffers\[1\]\.uri is an external reference/);
    expect(r.errors.join("\n")).toMatch(/images\[0\]\.uri is an external reference/);
  });

  it("rejects out-of-bounds accessors and bufferViews", () => {
    const r = validateGlb(
      triangleGlb({
        json: (j) => {
          j.accessors[0].count = 300; // needs 3600 bytes in a 36-byte view
          j.bufferViews[1].byteLength = 4096; // beyond the buffer
        },
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/accessors\[0\] needs 3600 bytes/);
    expect(r.errors.join("\n")).toMatch(/bufferViews\[1\].*exceeds buffer/);
  });

  it("rejects over-budget files, triangle counts and textures", () => {
    const g = triangleGlb({ png: { w: 8192, h: 8192 } });
    const r = validateGlb(g, { ...DEFAULT_GLB_BUDGETS, maxBytes: 100, maxTriangles: 0, maxTextureDimension: 4096 });
    const all = r.errors.join("\n");
    expect(all).toMatch(/bytes > budget 100/);
    expect(all).toMatch(/1 triangles > budget 0/);
    expect(all).toMatch(/8192x8192 > budget 4096/);
  });

  it("reports skins/animations and rejects unsupported required extensions (e.g. Draco)", () => {
    const r = validateGlb(
      triangleGlb({
        json: (j) => {
          j.skins = [{ joints: [0] }];
          j.animations = [{ channels: [], samplers: [] }];
          j.extensionsUsed = ["KHR_draco_mesh_compression"];
          j.extensionsRequired = ["KHR_draco_mesh_compression"];
        },
      }),
    );
    expect(r.stats).toMatchObject({ skins: 1, joints: 1, animations: 1 });
    expect(r.errors.join()).toMatch(/KHR_draco_mesh_compression/);
  });

  it("never throws on garbage JSON", () => {
    const g = triangleGlb().slice();
    g.set([0x7d, 0x7d, 0x7d, 0x7d], 20); // corrupt the start of the JSON chunk
    expect(() => validateGlb(g)).not.toThrow();
    expect(validateGlb(g).errors.join()).toMatch(/JSON chunk does not parse/);
    expect(validateGlb(buildGlb({})).errors.join()).toMatch(/asset.version/);
  });
});
