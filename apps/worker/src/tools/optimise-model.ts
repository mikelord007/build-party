/**
 * optimiseModel: strict validation of an input GLB (`in/...`), then normalisation (up axis, units,
 * target size, base-centre pivot), weld, flat normals, decimation to a triangle budget
 * (vertex clustering, or headless Blender when available and allowed), a convex-hull / box
 * collision proxy and re-export as a clean, extension-free GLB. Textures are baked into vertex
 * colours (PNG; per-face average) and dropped; over-limit textures are rejected.
 *
 * Steps: validate -> optimise -> preview.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_MATERIAL, type EntityContent } from "@buildparty/protocol";
import { type MeshData, glbBudgetsFromLimits, makeCollisionMesh, renderPreview, writeGlb } from "@buildparty/procgen";
import type { z } from "zod";
import { OptimiseModelArgs, OptimiseModelResult } from "../contracts.js";
import { type IndexedMesh, boundsOf, convexHull, decimateToBudget, toMeshData, weld } from "../glb/mesh-ops.js";
import { readGlbScene } from "../glb/read.js";
import { type GlbValidation, primaryGlbError, validateGlbStrict } from "../glb/validate.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError, type WorkerErrorCode } from "../runtime/errors.js";
import { WORKER_VERSION } from "../version.js";
import { blenderDecimate, blenderScript, detectBlender } from "./blender.js";
import { runGenerated } from "./optimise-generated.js";
import { type FileRef, entitiesBytes, ref } from "./emit.js";
import { r4, r4v } from "./placement.js";
import { toPng } from "./preview.js";
import { slug } from "./scatter-instances.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof OptimiseModelArgs>;
type Result = z.output<typeof OptimiseModelResult>;
type V3 = [number, number, number];

const INPUT_MAX_TRIANGLES = 2_000_000;

export function soupToMeshData(bytes: Uint8Array, maxTex: number): MeshData {
  const s = readGlbScene(bytes, { maxTriangles: INPUT_MAX_TRIANGLES, maxTextureDimension: maxTex, bakeTextures: false });
  const w = weld(s.positions, s.colours, s.material, 0);
  return toMeshData(w.mesh, s.materials);
}

function boxMesh(b: { min: V3; max: V3 }): { positions: number[]; indices: number[] } {
  const positions: number[] = [];
  for (let c = 0; c < 8; c++) positions.push(c & 1 ? b.max[0] : b.min[0], c & 2 ? b.max[1] : b.min[1], c & 4 ? b.max[2] : b.min[2]);
  // Outward-facing (CCW) quads as triangles.
  const q = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  const indices: number[] = [];
  for (const [a, b2, c, d] of q) indices.push(a!, b2!, c!, a!, c!, d!);
  return { positions, indices };
}

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  if (a.pipeline === "generated") return runGenerated(ctx, a);
  const maxTex = a.maxTextureSize ?? ctx.limits.maxTextureSize;
  const inBudget = { maxBytes: Math.min(ctx.input.limits.maxInputBytes, 64 * 1024 * 1024), maxTriangles: INPUT_MAX_TRIANGLES, maxVertices: INPUT_MAX_TRIANGLES * 3, maxTextureDimension: maxTex, maxTextures: 64 };
  const budget = Math.min(a.triangleBudget, ctx.limits.maxTrianglesPerAsset);
  const readInput = async () => {
    try {
      return await ctx.readJobFile(a.input, inBudget.maxBytes);
    } catch (e) {
      if (e instanceof WorkerError && e.code === "budgetInputBytes") throw new WorkerError("glbTooLarge", `${a.input} is larger than ${inBudget.maxBytes} bytes`, { details: { limit: inBudget.maxBytes } });
      throw e;
    }
  };
  ctx.progress("Optimising model", 0, 4);

  // --- validate ---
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
  ctx.progress("Optimising model", 1, 4);

  const blender = a.useBlender === "never" ? null : await detectBlender();
  if (a.useBlender === "require" && !blender) throw new WorkerError("blenderFailed", "useBlender=require but blender is not on PATH", { hint: "use useBlender=auto (vertex clustering) or run in the worker image" });
  env.noteBlender(blender?.version ?? null);

  // --- optimise ---
  const opt = await ctx.step("optimise", `Optimising to ${budget} triangles`, async (w) => {
    const bytes = await readInput();
    const soup = readGlbScene(bytes, { maxTriangles: INPUT_MAX_TRIANGLES, maxTextureDimension: maxTex, bakeTextures: true });
    if (soup.triangles === 0) throw new WorkerError("glbEmpty", "input GLB has no triangles");
    await ctx.checkpoint();
    const pos = new Float32Array(soup.positions);
    const upConverted = a.upAxis === "z";
    if (upConverted) for (let i = 0; i < pos.length; i += 3) {
      const y = pos[i + 1]!, z = pos[i + 2]!;
      pos[i + 1] = z;
      pos[i + 2] = -y;
    }
    const b0 = boundsOf(pos)!;
    const ext = Math.max(b0.max[0] - b0.min[0], b0.max[1] - b0.min[1], b0.max[2] - b0.min[2]);
    let units = a.sourceUnits;
    if (units === "auto") units = ext > 2000 ? "mm" : ext > 200 ? "cm" : "m";
    let scale = units === "mm" ? 0.001 : units === "cm" ? 0.01 : 1;
    const h = (b0.max[1] - b0.min[1]) * scale;
    if (a.targetHeight !== undefined && h > 0) scale *= a.targetHeight / h;
    else if (a.targetMaxExtent !== undefined && ext > 0) scale = a.targetMaxExtent / ext;
    const pivot: V3 = [-((b0.min[0] + b0.max[0]) / 2) * scale, -b0.min[1] * scale, -((b0.min[2] + b0.max[2]) / 2) * scale];
    for (let i = 0; i < pos.length; i += 3) {
      pos[i] = pos[i]! * scale + pivot[0];
      pos[i + 1] = pos[i + 1]! * scale + pivot[1];
      pos[i + 2] = pos[i + 2]! * scale + pivot[2];
    }
    const welded = weld(pos, soup.colours, soup.material, a.weldTolerance);
    const weldStats = { verticesBefore: welded.verticesBefore, verticesAfter: welded.mesh.positions.length / 3, degenerateRemoved: welded.degenerate, duplicateRemoved: welded.duplicates };
    await ctx.checkpoint();
    ctx.progress("Optimising model", 2, 4);

    let mesh: IndexedMesh = welded.mesh;
    let method: "none" | "vertex-clustering" | "blender" = "none";
    let gridCells: number | null = null;
    const trisBefore = mesh.tris.length / 3;
    if (trisBefore > budget) {
      if (blender) {
        const dir = join(ctx.jobDir, "work-blender");
        await mkdir(dir, { recursive: true });
        try {
          const md = toMeshData(mesh, soup.materials);
          const tmpIn = join(dir, "in.glb"), tmpOut = join(dir, "out.glb"), script = join(dir, "decimate.py");
          await writeFile(tmpIn, writeGlb({ roots: [{ name: "mesh", mesh: md }] }));
          await writeFile(script, blenderScript());
          await blenderDecimate(blender, script, tmpIn, tmpOut, Math.max(0.001, (budget * 0.95) / trisBefore), Math.max(10_000, ctx.input.limits.maxWallMs - 5_000));
          const s2 = readGlbScene(new Uint8Array(await readFile(tmpOut)), { maxTriangles: INPUT_MAX_TRIANGLES, maxTextureDimension: maxTex, bakeTextures: false });
          mesh = weld(s2.positions, s2.colours, s2.material, a.weldTolerance).mesh;
          method = "blender";
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      if (mesh.tris.length / 3 > budget) {
        const d = decimateToBudget(mesh, budget, () => ctx.checkpointSync());
        if (!d) throw new WorkerError("decimationFailed", `cannot reduce ${trisBefore} triangles to ${budget}`, { hint: "raise triangleBudget" });
        mesh = d.mesh;
        gridCells = d.gridCells;
        method = method === "blender" ? "blender" : "vertex-clustering";
      }
    }
    // Decimation moves vertices: re-establish the base-centre pivot on the final mesh.
    const fb = boundsOf(mesh.positions);
    if (fb) {
      const d: V3 = [-(fb.min[0] + fb.max[0]) / 2, -fb.min[1], -(fb.min[2] + fb.max[2]) / 2];
      const p2 = new Float64Array(mesh.positions);
      for (let i = 0; i < p2.length; i += 3) {
        p2[i] = p2[i]! + d[0];
        p2[i + 1] = p2[i + 1]! + d[1];
        p2[i + 2] = p2[i + 2]! + d[2];
      }
      mesh = { ...mesh, positions: p2 };
      pivot[0] += d[0];
      pivot[1] += d[1];
      pivot[2] += d[2];
    }
    const md = toMeshData(mesh, method === "blender" ? [] : soup.materials);
    if (md.indices.length === 0) throw new WorkerError("decimationFailed", "no triangles left after optimisation");
    await ctx.checkpoint();
    ctx.progress("Optimising model", 3, 4);

    // Collision proxy.
    const bnd = { min: r4v([...md.bounds.min] as V3), max: r4v([...md.bounds.max] as V3) };
    let kind: "convex" | "box" = a.collision;
    let hull = kind === "convex" ? convexHull(md.positions) : null;
    if (kind === "convex" && (!hull || hull.indices.length / 3 > 2048)) {
      kind = "box";
      hull = null;
    }
    const cm = hull ? makeCollisionMesh(hull.positions, hull.indices) : makeCollisionMesh(...(Object.values(boxMesh(bnd)) as [number[], number[]]));
    let collisionFile: FileRef | null = null;
    if (kind === "convex") collisionFile = ref(await w.write("collision.bpcm", cm.bytes, { kind: "collision", mime: "application/octet-stream" }));

    const name = a.name;
    const glb = writeGlb({
      roots: [{ name: slug(name), mesh: md }],
      extras: { name, source: { units, scale: r4(scale), upAxis: a.upAxis }, collision: kind === "convex" ? { kind: "meshProxy", mesh: cm.hash } : { kind: "box" } },
      generator: `@buildparty/worker ${WORKER_VERSION} optimiseModel`,
    });
    const outBudget = glbBudgetsFromLimits(ctx.limits);
    const self = validateGlbStrict(glb, { ...outBudget, maxTriangles: budget });
    if (!self.ok) throw new WorkerError("internal", `optimised GLB failed its self-check: ${primaryGlbError(self).message}`);
    const model = ref(await w.write("model.glb", glb, { kind: "model", mime: "model/gltf-binary", dependsOn: collisionFile ? [collisionFile.sha256] : [] }));

    const id = `${slug(name).replace(/-/g, "_")}_${(ctx.seed >>> 0).toString(16).padStart(8, "0")}`.slice(0, 64);
    const half = [0, 1, 2].map((k) => r4((bnd.max[k]! - bnd.min[k]!) / 2)) as V3;
    const centre = [0, 1, 2].map((k) => r4((bnd.max[k]! + bnd.min[k]!) / 2)) as V3;
    const entity: EntityContent = {
      id,
      parent: null,
      group: null,
      type: a.type,
      name,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      bounds: bnd,
      tags: ["imported"],
      material: DEFAULT_MATERIAL,
      assets: { model: model.sha256 as `sha256:${string}` },
      collision: { shape: kind === "convex" ? { kind: "meshProxy", mesh: cm.hash } : { kind: "box", halfExtents: half.map((v) => Math.max(v, 0.01)) as V3, centre }, mode: "solid", friction: 0.6 },
      behaviours: [],
      anchors: { base: { position: [0, 0, 0] } },
    };
    const doc = { schemaVersion: 1 as const, kind: "entity-tree" as const, rootId: id, entities: [entity], models: { [id]: { lod0: model.sha256, lods: [] } } };
    const entities = ref(await w.write("entities.json", entitiesBytes(doc), { kind: "object", mime: "application/json", dependsOn: [model.sha256, ...(collisionFile ? [collisionFile.sha256] : [])] }));
    return {
      after: { bytes: model.bytes, triangles: self.stats.triangles, vertices: self.stats.vertices, meshes: self.stats.meshes, materials: self.stats.materials, bounds: bnd },
      transform: { scale: r4(scale), unitsGuess: units, upAxisConverted: upConverted, pivotOffset: r4v(pivot) },
      weld: weldStats,
      decimation: { method, gridCells, trianglesBefore: trisBefore, trianglesAfter: self.stats.triangles },
      collision: { kind, triangles: kind === "convex" ? cm.indices.length / 3 : 12, file: collisionFile },
      warnings: soup.warnings.slice(0, 16),
      files: { model, entities },
    };
  });

  let preview: FileRef | null = null;
  if (a.preview) {
    const pv = await ctx.step("preview", "Rendering model preview", async (w) => {
      const md = soupToMeshData(await ctx.readJobFile(opt.files.model.path), maxTex);
      const img = renderPreview([{ mesh: md, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] }], { yawDeg: 35, pitchDeg: 25 }, 256);
      return ref(await w.write("preview.png", toPng(img), { kind: "preview", mime: "image/png" }));
    });
    preview = pv;
  }
  ctx.progress("Optimising model", 4, 4);

  const supported = new Set<string>();
  return {
    before: {
      bytes: before.bytes,
      triangles: before.triangles,
      vertices: before.vertices,
      meshes: before.meshes,
      materials: before.materials,
      bounds: before.bounds,
      textures: before.textures,
      extensionsUsed: before.extensionsUsed,
      extensionsRequired: before.extensionsRequired,
    },
    after: opt.after,
    transform: opt.transform,
    weld: opt.weld,
    decimation: opt.decimation,
    droppedExtensions: before.extensionsUsed.filter((e) => !supported.has(e)),
    droppedTextures: before.textures.length,
    collision: opt.collision,
    warnings: [...before.warnings, ...opt.warnings].slice(0, 32).map((s) => s.slice(0, 300)),
    files: { model: opt.files.model, entities: opt.files.entities, preview },
  };
}

export const optimiseModelTool: ToolImpl<Args, Result> = {
  name: "optimiseModel",
  version: 1,
  args: OptimiseModelArgs as unknown as z.ZodType<Args>,
  result: OptimiseModelResult as unknown as z.ZodType<Result>,
  run,
};
