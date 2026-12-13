/**
 * renderPreview: CPU-only PNG views (iso / plan) of GLBs, recipes and instance batches placed over
 * the pinned (or inline) terrain.
 */
import { type PreviewItem, fromTRS, mul, previewItemsFromBuilt } from "@buildparty/procgen";
import { quatFromYawDeg } from "@buildparty/protocol";
import type { z } from "zod";
import { RenderPreviewArgs, RenderPreviewResult } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { safeBuild } from "./generate-structure.js";
import { soupToMeshData } from "./optimise-model.js";
import { withTerrain, writeViews } from "./preview.js";
import { parseJsonFile } from "./validate-asset.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof RenderPreviewArgs>;
type Result = z.output<typeof RenderPreviewResult>;

const MAX_PREVIEW_TRIANGLES = 2_000_000;

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const world = await env.world(a.inlineTerrain);
  if (a.items.length === 0 && !(a.terrain.include && world.heightfield)) throw new WorkerError("invalidInput", "nothing to render: give items or a terrain");
  const names = new Set<string>();
  for (const v of a.views) {
    if (names.has(v.name)) throw new WorkerError("invalidInput", `duplicate view name '${v.name}'`);
    names.add(v.name);
  }
  return ctx.step("render", `Rendering ${a.views.length} view(s)`, async (w) => {
    const items: PreviewItem[] = [];
    let triangles = 0;
    for (let i = 0; i < a.items.length; i++) {
      const it = a.items[i]!;
      ctx.progress("Loading preview items", i, a.items.length);
      await ctx.checkpoint();
      const base: PreviewItem[] = it.glb
        ? [{ mesh: soupToMeshData(await ctx.readJobFile(it.glb), ctx.limits.maxTextureSize), matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] }]
        : previewItemsFromBuilt(safeBuild(it.recipe!, { limits: ctx.limits }));
      const m = fromTRS(it.position, quatFromYawDeg(it.yawDeg), [it.scale, it.scale, it.scale]);
      const placements: number[][] = [];
      if (it.instances) {
        const doc = parseJsonFile(await ctx.readJobFile(it.instances), it.instances) as { items?: unknown };
        if (!Array.isArray(doc.items)) throw new WorkerError("invalidInput", `${it.instances} is not an instance batch`);
        for (const r of doc.items as unknown[]) {
          if (!Array.isArray(r) || r.length !== 5 || !r.every((v) => typeof v === "number" && Number.isFinite(v))) throw new WorkerError("invalidInput", `${it.instances} holds a malformed instance`);
          placements.push(r as number[]);
        }
      }
      const add = (mat: number[]) => {
        for (const b of base) {
          triangles += b.mesh.indices.length / 3;
          if (triangles > MAX_PREVIEW_TRIANGLES) throw new WorkerError("budgetTriangles", `preview scene exceeds ${MAX_PREVIEW_TRIANGLES} triangles`);
          items.push({ ...b, matrix: mul(mat, b.matrix) });
        }
      };
      if (placements.length) for (const p of placements) add(mul(m, fromTRS([p[0]!, p[1]!, p[2]!], quatFromYawDeg(p[3]!), [p[4]!, p[4]!, p[4]!])));
      else add(m);
    }
    ctx.progress("Loading preview items", a.items.length, a.items.length);
    const withT = a.terrain.include ? withTerrain(items, world.heightfield, { ...(a.terrain.region ? { centre: a.terrain.region.centre, radius: a.terrain.region.radius } : {}), resolution: a.terrain.resolution }) : items;
    const images = await writeViews(w, withT, a.views, a.size, "", () => ctx.checkpoint());
    return { images, triangles, items: a.items.length, terrainIncluded: withT.length > items.length };
  });
}

export const renderPreviewTool: ToolImpl<Args, Result> = {
  name: "renderPreview",
  version: 1,
  args: RenderPreviewArgs as unknown as z.ZodType<Args>,
  result: RenderPreviewResult as unknown as z.ZodType<Result>,
  run,
};
