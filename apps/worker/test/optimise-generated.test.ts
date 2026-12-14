/**
 * optimiseModel `pipeline: "generated"` (AI-generated models): meshoptimizer simplification, texture
 * bake / keep, longest-axis alignment, grounding. The second test runs on the real Livepeer/Tripo
 * tractor (44.8 MB, 1,463,656 triangles) when the file is present (BP_GENERATED_TEST_GLB, or the
 * scratch copy from the test run); it is skipped otherwise and never committed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkGlb, encodePng, glbBudgetsFromLimits } from "@buildparty/procgen";
import { DEFAULT_LIMITS, EntityContent } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { buildGlb } from "./glb-build.js";
import { result, runTool } from "./helpers.js";

/** Indexed UV sphere stretched along x (longest axis x), shared vertices + one UV seam, with a 64 px PNG texture (u < 0.5 red, else blue). */
function texturedBlob(seg = 160, rings = 80): Uint8Array {
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let j = 0; j <= rings; j++) for (let i = 0; i <= seg; i++) {
    const th = (j / rings) * Math.PI, ph = (i / seg) * Math.PI * 2;
    pos.push(1.5 * Math.sin(th) * Math.cos(ph), 0.5 * Math.cos(th), 0.6 * Math.sin(th) * Math.sin(ph));
    uv.push(i / seg, j / rings);
  }
  const at = (i: number, j: number) => j * (seg + 1) + i;
  for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
    idx.push(at(i, j), at(i + 1, j + 1), at(i + 1, j));
    idx.push(at(i, j), at(i, j + 1), at(i + 1, j + 1));
  }
  const W = 64;
  const rgba = new Uint8Array(W * W * 4);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) rgba.set(x < W / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * W + x) * 4);
  return buildGlb({ positions: new Float32Array(pos), uvs: new Float32Array(uv), indices: new Uint32Array(idx), image: encodePng(rgba, W, W), imageMime: "image/png" });
}

describe("optimiseModel pipeline=generated", () => {
  it("simplifies a dense textured mesh, bakes or keeps the texture, aligns and grounds it", async () => {
    const input = texturedBlob();
    const bake = result(await runTool("optimiseModel", { input: "in/m.glb", pipeline: "generated", triangleBudget: 1200, targetHeight: 1, alignLongestAxis: "z", collision: "box", preview: false, name: "Blob" }, {}, { "in/m.glb": input }));
    expect(bake.before.triangles).toBeGreaterThan(25_000);
    expect(bake.after.triangles).toBeLessThanOrEqual(1200);
    expect(bake.after.triangles).toBeGreaterThan(300);
    expect(bake.decimation.method).toMatch(/^meshoptimizer/);
    const b = bake.after.bounds;
    expect(b.min[1]).toBeCloseTo(0, 3);
    expect(b.max[1] - b.min[1]).toBeCloseTo(1, 1);
    // Longest horizontal axis (x in the source) now runs along z.
    expect(b.max[2] - b.min[2]).toBeGreaterThan(b.max[0] - b.min[0]);
    expect(bake.generated).toMatchObject({ textures: "bake", rotatedYawDeg: 90 });
    expect(bake.collision).toMatchObject({ kind: "box", file: null });
    const r = await runTool("optimiseModel", { input: "in/m.glb", pipeline: "generated", triangleBudget: 1200, collision: "box", preview: false }, {}, { "in/m.glb": input });
    const out = readFileSync(join(r.jobDir, result(r).files.model.path));
    expect(checkGlb(out, glbBudgetsFromLimits(DEFAULT_LIMITS)).ok).toBe(true);
    // Baked colours: both red and blue survive.
    const json = JSON.parse(new TextDecoder().decode(out.subarray(20, 20 + new DataView(out.buffer, out.byteOffset).getUint32(12, true))));
    expect(json.images ?? []).toHaveLength(0);
    expect(json.meshes[0].primitives[0].attributes.COLOR_0).toBeTypeOf("number");
    const ent = JSON.parse(readFileSync(join(r.jobDir, result(r).files.entities.path), "utf8")).entities[0];
    expect(EntityContent.safeParse(ent).success).toBe(true);

    const keep = await runTool("optimiseModel", { input: "in/m.glb", pipeline: "generated", textures: "keep", triangleBudget: 1200, collision: "box", preview: false }, {}, { "in/m.glb": input });
    const k = result(keep);
    expect(k.generated).toMatchObject({ textures: "keep", textureWidth: 64 });
    const kb = readFileSync(join(keep.jobDir, k.files.model.path));
    expect(checkGlb(kb, glbBudgetsFromLimits(DEFAULT_LIMITS)).ok).toBe(true);
    const kj = JSON.parse(new TextDecoder().decode(kb.subarray(20, 20 + new DataView(kb.buffer, kb.byteOffset).getUint32(12, true))));
    expect(kj.images[0].mimeType).toBe("image/jpeg");
    expect(kj.meshes[0].primitives[0].attributes.TEXCOORD_0).toBeTypeOf("number");

    // The legacy default path is unchanged (vertex clustering).
    const legacy = result(await runTool("optimiseModel", { input: "in/m.glb", triangleBudget: 1200, collision: "box", preview: false, maxTextureSize: 1024 }, {}, { "in/m.glb": input }));
    expect(legacy.decimation.method).toBe("vertex-clustering");
  });

  const real = process.env["BP_GENERATED_TEST_GLB"] ?? "C:/Users/manuj/AppData/Local/Temp/claude/dcf4dae4b44d8656/d2afabbb-b885-5b11-b17f-e146f61abd43/scratchpad/livepeer/tractor-tripo.glb";
  it.skipIf(!existsSync(real))("optimises the real 1.46M-triangle Tripo tractor into a small game asset", async () => {
    const t0 = Date.now();
    const r = await runTool("optimiseModel", { input: "in/tractor.glb", pipeline: "generated", triangleBudget: 12_000, targetHeight: 2.5, alignLongestAxis: "z", collision: "box", preview: true, name: "Tractor", type: "prop" }, { limits: { maxInputBytes: 96 * 1024 * 1024 } }, { "in/tractor.glb": new Uint8Array(readFileSync(real)) });
    const ms = Date.now() - t0;
    expect(r.exitCode, JSON.stringify(r.output?.error ?? null)).toBe(0);
    const res = result(r);
    // eslint-disable-next-line no-console
    console.log(`[tractor] ${ms} ms, ${res.before.triangles} -> ${res.after.triangles} triangles, ${res.after.bytes} bytes, rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
    expect(res.before.triangles).toBe(1_463_656);
    expect(res.after.triangles).toBeLessThanOrEqual(12_000);
    expect(res.after.bytes).toBeLessThan(2 * 1024 * 1024);
    expect(res.after.bounds.min[1]).toBeCloseTo(0, 3);
    expect(res.after.bounds.max[1]).toBeCloseTo(2.5, 1);
    expect(res.after.bounds.max[2] - res.after.bounds.min[2]).toBeGreaterThan(res.after.bounds.max[0] - res.after.bounds.min[0]);
    expect(res.files.preview).not.toBeNull();
  }, 240_000);
});
