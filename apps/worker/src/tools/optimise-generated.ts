/**
 * optimiseModel with `pipeline: "generated"`: the path for AI-generated models (see
 * ../glb/generated.ts). Same contract, steps and outputs as the legacy path (validate -> optimise
 * -> preview; model.glb + entities.json), so the server's validate -> preview -> commit pipeline is
 * unchanged. Collision is a box (a convex hull of a 12k-triangle organic mesh adds little).
 */
import { DEFAULT_MATERIAL, type EntityContent } from "@buildparty/protocol";
import { glbBudgetsFromLimits, renderPreview } from "@buildparty/procgen";
import type { z } from "zod";
import type { OptimiseModelArgs, OptimiseModelResult } from "../contracts.js";
import { optimiseGenerated } from "../glb/generated.js";
import { type GlbValidation, primaryGlbError, validateGlbStrict } from "../glb/validate.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError, type WorkerErrorCode } from "../runtime/errors.js";
import { WORKER_VERSION } from "../version.js";
import { type FileRef, entitiesBytes, ref } from "./emit.js";
import { soupToMeshData } from "./optimise-model.js";
import { r4, r4v } from "./placement.js";
import { toPng } from "./preview.js";
import { slug } from "./scatter-instances.js";

type Args = z.output<typeof OptimiseModelArgs>;
type Result = z.output<typeof OptimiseModelResult>;
type V3 = [number, number, number];

/** Generated inputs: one dense mesh (Tripo test file: 1.46M triangles) with up to 4096 px textures. */
export const GENERATED_INPUT = { maxTriangles: 4_000_000, maxTextureDimension: 8192, maxTextures: 16 };
/** Output target (bytes): a 12k-triangle model with a 1024 px JPEG is ~0.6 MB; vertex-colour bake ~0.35 MB. */
export const GENERATED_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export async function runGenerated(ctx: ToolContext, a: Args): Promise<Result> {
  const maxOut = Math.min(a.maxTextureSize ?? ctx.limits.maxTextureSize, 1024);
  const inBudget = { maxBytes: Math.min(ctx.input.limits.maxInputBytes, 96 * 1024 * 1024), maxTriangles: GENERATED_INPUT.maxTriangles, maxVertices: GENERATED_INPUT.maxTriangles * 3, maxTextureDimension: GENERATED_INPUT.maxTextureDimension, maxTextures: GENERATED_INPUT.maxTextures };
  const budget = Math.min(a.triangleBudget, ctx.limits.maxTrianglesPerAsset);
  const readInput = async () => {
    try {
      return await ctx.readJobFile(a.input, inBudget.maxBytes);
    } catch (e) {
      if (e instanceof WorkerError && e.code === "budgetInputBytes") throw new WorkerError("glbTooLarge", `${a.input} is larger than ${inBudget.maxBytes} bytes`, { details: { limit: inBudget.maxBytes } });
      throw e;
    }
  };
  ctx.progress("Optimising generated model", 0, 4);

  const before = await ctx.step("validate", "Validating input GLB", async () => {
    const bytes = await readInput();
    const v: GlbValidation = validateGlbStrict(bytes, inBudget, { repairable: true });
    if (!v.ok) {
      const p = primaryGlbError(v);
      throw new WorkerError(p.code as WorkerErrorCode, `input GLB rejected: ${p.message}`, { details: { findings: v.findings.slice(0, 20) } });
    }
    return {
      bytes: v.stats.bytes,
      triangles: v.stats.triangles,
      vertices: v.stats.vertices,
      meshes: v.stats.meshes,
      materials: v.stats.materials,
      bounds: v.stats.bounds ? { min: r4v(v.stats.bounds.min), max: r4v(v.stats.bounds.max) } : null,
      textures: v.stats.textures,
      extensionsUsed: v.stats.extensionsUsed,
      extensionsRequired: v.stats.extensionsRequired,
      warnings: v.findings.filter((f) => f.severity === "warning").map((f) => f.message),
    };
  });
  ctx.progress("Optimising generated model", 1, 4);

  const opt = await ctx.step("optimise", `Simplifying to ${budget} triangles`, async (w) => {
    const bytes = await readInput();
    const name = a.name;
    const g = await optimiseGenerated(bytes, {
      ...(a.targetHeight !== undefined ? { targetHeight: a.targetHeight } : {}),
      ...(a.targetMaxExtent !== undefined ? { targetMaxExtent: a.targetMaxExtent } : {}),
      upAxis: a.upAxis,
      triangleBudget: budget,
      textures: a.textures,
      maxTextureSize: maxOut,
      maxInputTextureSize: GENERATED_INPUT.maxTextureDimension,
      alignLongestAxis: a.alignLongestAxis,
      name: slug(name),
      generator: `@buildparty/worker ${WORKER_VERSION} optimiseModel(generated)`,
      extras: { name, source: { pipeline: "generated", textures: a.textures }, collision: { kind: "box" } },
      checkpoint: () => ctx.checkpointSync(),
    });
    await ctx.checkpoint();
    ctx.progress("Optimising generated model", 3, 4);
    const outBudget = glbBudgetsFromLimits(ctx.limits);
    const self = validateGlbStrict(g.glb, { ...outBudget, maxTriangles: budget, maxBytes: Math.min(outBudget.maxBytes, GENERATED_MAX_OUTPUT_BYTES), maxTextureDimension: Math.max(maxOut, 16) });
    if (!self.ok) throw new WorkerError("internal", `optimised GLB failed its self-check: ${primaryGlbError(self).message}`);
    const model = ref(await w.write("model.glb", g.glb, { kind: "model", mime: "model/gltf-binary" }));
    const bnd = { min: r4v(g.bounds.min), max: r4v(g.bounds.max) };
    const id = `${slug(name).replace(/-/g, "_")}_${(ctx.seed >>> 0).toString(16).padStart(8, "0")}`.slice(0, 64);
    const half = [0, 1, 2].map((k) => Math.max(0.01, r4((bnd.max[k]! - bnd.min[k]!) / 2))) as V3;
    const centre = [0, 1, 2].map((k) => r4((bnd.max[k]! + bnd.min[k]!) / 2)) as V3;
    const entity: EntityContent = {
      id,
      parent: null,
      group: null,
      type: a.type,
      name,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      bounds: bnd,
      tags: ["imported", "generated"],
      material: DEFAULT_MATERIAL,
      assets: { model: model.sha256 as `sha256:${string}` },
      collision: { shape: { kind: "box", halfExtents: half, centre }, mode: "solid", friction: 0.6 },
      behaviours: [],
      anchors: { base: { position: [0, 0, 0] } },
    };
    const doc = { schemaVersion: 1 as const, kind: "entity-tree" as const, rootId: id, entities: [entity], models: { [id]: { lod0: model.sha256, lods: [] } } };
    const entities = ref(await w.write("entities.json", entitiesBytes(doc), { kind: "object", mime: "application/json", dependsOn: [model.sha256] }));
    return {
      after: { bytes: model.bytes, triangles: self.stats.triangles, vertices: self.stats.vertices, meshes: self.stats.meshes, materials: self.stats.materials, bounds: bnd },
      transform: { scale: r4(g.scale), unitsGuess: "m", upAxisConverted: a.upAxis === "z", pivotOffset: r4v(g.pivot) },
      weld: { verticesBefore: g.verticesBefore, verticesAfter: g.verticesAfter, degenerateRemoved: 0, duplicateRemoved: g.verticesBefore - g.verticesWelded },
      decimation: { method: g.simplifyMethod, gridCells: null, trianglesBefore: g.trianglesBefore, trianglesAfter: self.stats.triangles },
      droppedTextures: g.droppedTextures,
      generated: { textures: g.texture.mode, textureWidth: g.texture.width, textureBytes: g.texture.bytes, rotatedYawDeg: g.rotatedYawDeg, simplifyError: Math.round(g.simplifyError * 1e6) / 1e6 },
      warnings: g.warnings,
      files: { model, entities },
    };
  });

  let preview: FileRef | null = null;
  if (a.preview) {
    preview = await ctx.step("preview", "Rendering model preview", async (w) => {
      const md = soupToMeshData(await ctx.readJobFile(opt.files.model.path), 2048);
      const img = renderPreview([{ mesh: md, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] }], { yawDeg: 35, pitchDeg: 25 }, 256);
      return ref(await w.write("preview.png", toPng(img), { kind: "preview", mime: "image/png" }));
    });
  }
  ctx.progress("Optimising generated model", 4, 4);
  return {
    before: { bytes: before.bytes, triangles: before.triangles, vertices: before.vertices, meshes: before.meshes, materials: before.materials, bounds: before.bounds, textures: before.textures, extensionsUsed: before.extensionsUsed, extensionsRequired: before.extensionsRequired },
    after: opt.after,
    transform: opt.transform,
    weld: opt.weld,
    decimation: opt.decimation,
    droppedExtensions: before.extensionsUsed,
    droppedTextures: opt.droppedTextures,
    collision: { kind: "box", triangles: 12, file: null },
    generated: opt.generated,
    warnings: [...before.warnings, ...opt.warnings].slice(0, 32).map((s) => s.slice(0, 300)),
    files: { model: opt.files.model, entities: opt.files.entities, preview },
  };
}
