/**
 * generateStructure: recipe -> GLB (+ LOD1/LOD2), collision meshes, behaviour descriptors, recipe
 * JSON, entity tree and preview PNGs, optionally placed on the pinned terrain.
 *
 * Steps (resumable): placement -> model -> preview.
 */
import { type BuiltAsset, build, normaliseRecipe } from "@buildparty/procgen";
import { type AABBLike, quatRotate, yawDegFromDirection } from "@buildparty/protocol";
import type { z } from "zod";
import { GenerateStructureArgs, GenerateStructureResult } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { type EmittedAsset, type EntitiesDoc, type FileRef, emitBuilt, entitiesBytes, entityTree, mapProcgenError, ref } from "./emit.js";
import { type PlacementOutcome, applyProposals, r4, r4v, resolvePlacement } from "./placement.js";
import { placedItems, standardViews, withTerrain, writeViews } from "./preview.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof GenerateStructureArgs>;
type Result = z.output<typeof GenerateStructureResult>;
type V3 = [number, number, number];
type Q = [number, number, number, number];

export function transformBounds(b: AABBLike, position: readonly number[], rotation: readonly number[]): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const p = quatRotate(rotation as Q, [c & 1 ? b.max[0] : b.min[0], c & 2 ? b.max[1] : b.min[1], c & 4 ? b.max[2] : b.min[2]]);
    for (let k = 0; k < 3; k++) {
      const v = p[k]! + position[k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  return { min: r4v(min), max: r4v(max) };
}

export function worldAnchors(anchors: Record<string, { position: readonly number[]; rotation?: readonly number[] | undefined }>, position: readonly number[], rotation: readonly number[]): Record<string, { position: V3; yawDeg: number | null }> {
  const out: Record<string, { position: V3; yawDeg: number | null }> = {};
  for (const name of Object.keys(anchors).sort()) {
    const a = anchors[name]!;
    const p = quatRotate(rotation as Q, a.position as V3);
    const pos = r4v([p[0] + position[0]!, p[1] + position[1]!, p[2] + position[2]!] as V3);
    let yaw: number | null = null;
    if (a.rotation) {
      const f = quatRotate(rotation as Q, quatRotate(a.rotation as Q, [0, 0, 1]));
      if (Math.hypot(f[0], f[2]) > 1e-6) yaw = r4(yawDegFromDirection(f));
    }
    out[name] = { position: pos, yawDeg: yaw };
  }
  return out;
}

/**
 * Castles draw their approach path when placement proposed a ramp: `approachLength` covers the
 * gap from the drawbridge to the entrance anchor (1.5 m x scale), the ramp and 2 m of run-out.
 * Other recipes and explicit `approachLength` values are left as given.
 */
export function withApproachPath(recipe: Args["recipe"], report: PlacementOutcome["report"] | null): Args["recipe"] {
  if (recipe.kind !== "castle" || !report?.approach || recipe.params?.["approachLength"] !== undefined) return recipe;
  const n = normaliseRecipe(recipe);
  const s = typeof n.params["scale"] === "number" ? (n.params["scale"] as number) : 1;
  const len = Math.min(300, Math.round((1.5 * s + report.approach.lengthM + 2) * 100) / 100);
  return { ...recipe, params: { ...(recipe.params ?? {}), approachLength: len } };
}

export function safeBuild(recipe: Args["recipe"], ctx: Parameters<typeof build>[1]): BuiltAsset {
  try {
    return build(recipe, ctx);
  } catch (e) {
    throw mapProcgenError(e);
  }
}

interface PlacementData {
  position: V3;
  rotation: Q;
  report: PlacementOutcome["report"] | null;
  localBounds: { min: V3; max: V3 };
}

interface ModelData {
  kind: string;
  recipeHash: string;
  rootId: string;
  entityCount: number;
  anchors: Result["anchors"];
  localBounds: { min: V3; max: V3 };
  stats: Result["stats"];
  emitted: EmittedAsset;
  entities: FileRef;
}

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const world = await env.world(a.terrain);
  const kind = a.recipe.kind;
  const totalSteps = a.preview ? 3 : 2;
  const baseCtx = { ...(a.rootId ? { rootId: a.rootId } : {}), limits: ctx.limits, lods: true };

  ctx.progress(`Generating ${kind}`, 0, totalSteps);
  const placement = await ctx.step<PlacementData>("placement", `Placing ${kind}`, () => {
    const probe = safeBuild(a.recipe, baseCtx);
    const lb = probe.stats.bounds;
    const localBounds = { min: r4v([...lb.min] as V3), max: r4v([...lb.max] as V3) };
    if (!a.placement) return { position: [0, 0, 0], rotation: [0, 0, 0, 1], report: null, localBounds };
    const hint = probe.extras["approachWidth"];
    const out = resolvePlacement(a.placement, localBounds, probe.entities[0]?.anchors ?? {}, world, { approachWidth: typeof hint === "number" ? hint : undefined });
    return { position: out.position, rotation: out.rotation, report: out.report, localBounds };
  });
  ctx.progress(`Generating ${kind}`, 1, totalSteps);

  // The structure is built (path draped, previews rendered) on the site as it will be once the
  // proposed terrain edits are applied.
  const edits = placement.report?.terrainEdits ?? [];
  const site = world.heightfield && edits.length ? applyProposals(world.heightfield, edits) : world.heightfield;
  const recipe = withApproachPath(a.recipe, placement.report);
  let built: BuiltAsset | null = null;
  const getBuilt = () => {
    built ??= safeBuild(recipe, { ...baseCtx, position: placement.position, rotation: placement.rotation, ...(site ? { terrain: site } : {}) });
    return built;
  };

  const model = await ctx.step<ModelData>("model", `Building ${kind} model`, async (w) => {
    const b = getBuilt();
    await ctx.checkpoint();
    const emitted = await emitBuilt(w, b, { prefix: "", lods: a.lods, limits: ctx.limits, shared: new Set() });
    const doc: EntitiesDoc = {
      schemaVersion: 1,
      kind: "entity-tree",
      rootId: b.rootId,
      entities: entityTree(b, emitted.model.sha256),
      models: { [b.rootId]: { lod0: emitted.model.sha256, lods: emitted.lods.map((l) => l.sha256) } },
    };
    const deps = [emitted.model.sha256, ...emitted.lods.map((l) => l.sha256), emitted.recipe.sha256, ...emitted.dependencies];
    const ent = await w.write("entities.json", entitiesBytes(doc), { kind: "object", mime: "application/json", dependsOn: deps });
    const root = b.entities[0]!;
    return {
      kind: b.recipe.kind,
      recipeHash: b.recipeHash,
      rootId: b.rootId,
      entityCount: b.entities.length,
      anchors: worldAnchors(root.anchors, placement.position, placement.rotation),
      localBounds: { min: r4v([...b.stats.bounds.min] as V3), max: r4v([...b.stats.bounds.max] as V3) },
      stats: {
        triangles: b.stats.triangles,
        vertices: b.stats.vertices,
        lodTriangles: [...b.stats.lodTriangles],
        budgetClass: b.stats.budgetClass,
        withinDesignBudget: b.stats.withinDesignBudget,
        glbBytes: emitted.model.bytes,
      },
      emitted,
      entities: ref(ent),
    };
  });
  ctx.progress(`Generating ${kind}`, 2, totalSteps);

  let preview: FileRef | null = null;
  let plan: FileRef | null = null;
  if (a.preview) {
    const p = a.preview;
    const views = await ctx.step("preview", `Rendering ${kind} preview`, async (w) => {
      const items = withTerrain(placedItems(getBuilt(), placement.position, placement.rotation), site);
      return writeViews(w, items, standardViews(p), p.size, "", () => ctx.checkpoint());
    });
    preview = views.find((v) => v.kind === "iso")?.file ?? null;
    plan = views.find((v) => v.kind === "plan")?.file ?? null;
    ctx.progress(`Generating ${kind}`, 3, totalSteps);
  }

  return {
    kind: model.kind,
    recipeHash: model.recipeHash as Result["recipeHash"],
    rootId: model.rootId,
    entityCount: model.entityCount,
    transform: { position: placement.position, rotation: placement.rotation, scale: [1, 1, 1] },
    anchors: model.anchors,
    bounds: { local: model.localBounds, world: transformBounds(model.localBounds, placement.position, placement.rotation) },
    stats: model.stats,
    placement: placement.report,
    files: {
      model: model.emitted.model,
      lods: model.emitted.lods,
      entities: model.entities,
      recipe: model.emitted.recipe,
      collision: model.emitted.collision,
      behaviours: model.emitted.behaviours,
      preview,
      plan,
    },
  } as Result;
}

export const generateStructureTool: ToolImpl<Args, Result> = {
  name: "generateStructure",
  version: 1,
  args: GenerateStructureArgs as unknown as z.ZodType<Args>,
  result: GenerateStructureResult as unknown as z.ZodType<Result>,
  run,
};
