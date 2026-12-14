/**
 * composeShapes: an arbitrary object modelled from validated primitive parts (procgen recipe
 * `shapes`) -> GLB (+ LODs), box-compound collision mesh, recipe JSON and entity tree, placed on the
 * pinned terrain. It runs the generateStructure pipeline on a `shapes` recipe (same resumable steps,
 * same files and result), so the recipe is stored and the object can be rebuilt, re-themed or
 * simulated like any other procedural structure. No approach ramp (it is a prop, not a building).
 */
import type { z } from "zod";
import { ComposeShapesArgs, ComposeShapesResult, GenerateStructureArgs } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { generateStructureTool } from "./generate-structure.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof ComposeShapesArgs>;
type Result = z.output<typeof ComposeShapesResult>;

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const g = GenerateStructureArgs.parse({
    recipe: { kind: "shapes", params: { name: a.name, parts: a.parts, scale: a.scale } },
    ...(a.rootId ? { rootId: a.rootId } : {}),
    ...(a.placement ? { placement: { ...a.placement, approach: false } } : {}),
    ...(a.terrain ? { terrain: a.terrain } : {}),
    lods: a.lods,
    preview: a.preview,
  });
  return (await generateStructureTool.run(ctx, g, env)) as Result;
}

export const composeShapesTool: ToolImpl<Args, Result> = {
  name: "composeShapes",
  version: 1,
  args: ComposeShapesArgs as unknown as z.ZodType<Args>,
  result: ComposeShapesResult as unknown as z.ZodType<Result>,
  run,
};
