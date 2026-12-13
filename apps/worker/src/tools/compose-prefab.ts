/**
 * composePrefab: combine library prefabs / recipes with relative transforms into one grouped entity
 * tree (group root -> part roots -> part children), verify required gaps between parts with bounds
 * maths and optionally place the group on the terrain.
 *
 * Steps: layout -> parts -> preview.
 */
import { type BuiltAsset, type PreviewItem, fromTRS, getPrefabEntry, mul, prefabRecipe } from "@buildparty/procgen";
import { DEFAULT_MATERIAL, type EntityContent, quatFromYawDeg } from "@buildparty/protocol";
import type { z } from "zod";
import { ComposePrefabArgs, ComposePrefabResult } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { type EntitiesDoc, type FileRef, emitBuilt, entitiesBytes, entityTree, ref } from "./emit.js";
import { safeBuild, transformBounds } from "./generate-structure.js";
import { type PlacementOutcome, r4, r4v, resolvePlacement } from "./placement.js";
import { placedItems, standardViews, withTerrain, writeViews } from "./preview.js";
import { slug } from "./scatter-instances.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof ComposePrefabArgs>;
type Result = z.output<typeof ComposePrefabResult>;
type V3 = [number, number, number];
type Q = [number, number, number, number];
type Box = { min: V3; max: V3 };

export interface GapOutcome {
  a: string;
  b: string;
  axis: "x" | "z";
  gap: number;
  minGap: number;
  overlapOnOtherAxis: boolean;
  ok: boolean;
}

/** Clear gap between two boxes along x or z (negative = they overlap along that axis). */
export function gapBetween(A: Box, B: Box, axis: "auto" | "x" | "z", minGap: number, a: string, b: string): GapOutcome {
  const along = (k: 0 | 2) => Math.max(B.min[k] - A.max[k], A.min[k] - B.max[k]);
  const ax: "x" | "z" = axis === "auto" ? (along(0) >= along(2) ? "x" : "z") : axis;
  const k = ax === "x" ? 0 : 2;
  const o = ax === "x" ? 2 : 0;
  const gap = r4(along(k as 0 | 2));
  const overlapOnOtherAxis = A.max[o] > B.min[o] && B.max[o] > A.min[o];
  return { a, b, axis: ax, gap, minGap, overlapOnOtherAxis, ok: gap + 1e-6 >= minGap };
}

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const world = await env.world(a.terrain);
  const rootId = a.rootId ?? `${slug(a.name).replace(/-/g, "_")}_${(ctx.seed >>> 0).toString(16).padStart(8, "0")}`.slice(0, 64);
  const keys = new Set<string>();
  for (const p of a.parts) {
    if (keys.has(p.key)) throw new WorkerError("invalidInput", `duplicate part key '${p.key}'`);
    keys.add(p.key);
  }
  for (const g of a.gaps) if (!keys.has(g.a) || !keys.has(g.b)) throw new WorkerError("invalidInput", `gap check refers to unknown part '${keys.has(g.a) ? g.b : g.a}'`);

  const recipes = a.parts.map((p) => {
    if (p.recipe) return p.recipe;
    const e = getPrefabEntry(p.prefab!);
    if (!e) throw new WorkerError("prefabUnknown", `unknown prefab '${p.prefab!.slice(0, 64)}'`, { hint: "search the library for a prefab id" });
    return prefabRecipe(e, p.overrides);
  });
  const partCtx = (i: number) => {
    const p = a.parts[i]!;
    return { rootId: `${rootId}-${p.key}`.slice(0, 64), parent: rootId, position: [...p.position] as V3, rotation: r4v(quatFromYawDeg(p.yawDeg)) as Q, limits: ctx.limits, lods: true };
  };
  const cache = new Map<number, BuiltAsset>();
  const getPart = (i: number) => {
    let b = cache.get(i);
    if (!b) {
      b = safeBuild(recipes[i]!, partCtx(i));
      cache.set(i, b);
    }
    return b;
  };

  // --- layout: bounds, gaps, placement ---
  const layout = await ctx.step("layout", `Composing ${a.parts.length} parts`, async () => {
    const boxes: Box[] = [];
    for (let i = 0; i < a.parts.length; i++) {
      const pc = partCtx(i);
      boxes.push(transformBounds(getPart(i).stats.bounds, pc.position, pc.rotation));
      ctx.progress(`Composing ${a.parts.length} parts`, i + 1, a.parts.length * 2);
      await ctx.checkpoint();
    }
    const byKey = new Map(a.parts.map((p, i) => [p.key, boxes[i]!]));
    const gaps = a.gaps.map((g) => gapBetween(byKey.get(g.a)!, byKey.get(g.b)!, g.axis, g.minGap, g.a, g.b));
    const groupBounds: Box = { min: [0, 1, 2].map((k) => Math.min(...boxes.map((b) => b.min[k]!))) as V3, max: [0, 1, 2].map((k) => Math.max(...boxes.map((b) => b.max[k]!))) as V3 };
    const anchors: Record<string, { position: V3; rotation?: Q }> = {};
    for (let i = 0; i < a.parts.length; i++) {
      const pc = partCtx(i);
      const root = getPart(i).entities[0]!;
      for (const [name, an] of Object.entries(root.anchors).sort(([x], [y]) => (x < y ? -1 : 1))) {
        if (anchors[name] || Object.keys(anchors).length >= 32) continue;
        const m = fromTRS(pc.position, pc.rotation, [1, 1, 1]);
        const p = an.position;
        const pos = r4v([m[0]! * p[0] + m[1]! * p[1] + m[2]! * p[2] + m[3]!, m[4]! * p[0] + m[5]! * p[1] + m[6]! * p[2] + m[7]!, m[8]! * p[0] + m[9]! * p[1] + m[10]! * p[2] + m[11]!] as V3);
        const q = an.rotation;
        anchors[name] = q ? { position: pos, rotation: r4v(qmul(pc.rotation, q as Q)) } : { position: pos };
      }
    }
    let placement: { position: V3; rotation: Q; report: PlacementOutcome["report"] | null } = { position: [0, 0, 0], rotation: [0, 0, 0, 1], report: null };
    if (a.placement) {
      const out = resolvePlacement(a.placement, groupBounds, anchors, world);
      placement = { position: out.position, rotation: out.rotation, report: out.report };
    }
    return { boxes: boxes.map((b) => ({ min: r4v(b.min), max: r4v(b.max) })), gaps, groupBounds: { min: r4v(groupBounds.min), max: r4v(groupBounds.max) }, anchors, placement };
  });
  const failed = layout.gaps.filter((g) => !g.ok);
  if (failed.length && a.enforceGaps) {
    throw new WorkerError("gapViolation", failed.map((g) => `${g.a}-${g.b}: ${g.axis} gap ${g.gap} m < ${g.minGap} m`).join("; ").slice(0, 400), {
      details: { gaps: layout.gaps },
      hint: "move the parts apart along the reported axis by at least the shortfall",
    });
  }

  // --- parts: models + entity tree ---
  const parts = await ctx.step("parts", `Building ${a.parts.length} part models`, async (w) => {
    const shared = new Set<string>();
    const out: { key: string; kind: string; rootEntityId: string; model: FileRef; bounds: Box; triangles: number; lods: string[]; deps: string[] }[] = [];
    const entities: EntityContent[] = [];
    for (let i = 0; i < a.parts.length; i++) {
      const b = getPart(i);
      const p = a.parts[i]!;
      const em = await emitBuilt(w, b, { prefix: `parts/${p.key}/`, lods: true, limits: ctx.limits, shared });
      entities.push(...entityTree(b, em.model.sha256));
      out.push({ key: p.key, kind: b.recipe.kind, rootEntityId: b.rootId, model: em.model, bounds: layout.boxes[i]!, triangles: b.stats.triangles, lods: em.lods.map((l) => l.sha256), deps: [em.model.sha256, em.recipe.sha256, ...em.lods.map((l) => l.sha256), ...em.dependencies] });
      ctx.progress(`Composing ${a.parts.length} parts`, a.parts.length + i + 1, a.parts.length * 2);
      await ctx.checkpoint();
    }
    if (entities.length + 1 > ctx.limits.maxEntitiesPerWorld) throw new WorkerError("budgetEntities", `composition has ${entities.length + 1} entities > ${ctx.limits.maxEntitiesPerWorld}`);
    const group: EntityContent = {
      id: rootId,
      parent: null,
      group: null,
      type: "group",
      name: a.name,
      transform: { position: layout.placement.position, rotation: layout.placement.rotation, scale: [1, 1, 1] },
      bounds: layout.groupBounds,
      tags: ["composed"],
      material: DEFAULT_MATERIAL,
      assets: {},
      collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 },
      behaviours: [],
      anchors: layout.anchors,
    };
    const doc: EntitiesDoc = { schemaVersion: 1, kind: "entity-tree", rootId, entities: [group, ...entities], models: Object.fromEntries(out.map((o) => [o.rootEntityId, { lod0: o.model.sha256, lods: o.lods }])) };
    const f = await w.write("entities.json", entitiesBytes(doc), { kind: "object", mime: "application/json", dependsOn: out.flatMap((o) => o.deps) });
    return { parts: out.map(({ lods: _l, deps: _d, ...rest }) => rest), entities: ref(f), entityCount: entities.length + 1 };
  });

  // --- preview ---
  let preview: FileRef | null = null;
  let plan: FileRef | null = null;
  if (a.preview) {
    const pv = a.preview;
    const views = await ctx.step("preview", `Rendering ${a.name} preview`, async (w) => {
      const gm = fromTRS(layout.placement.position, layout.placement.rotation, [1, 1, 1]);
      const items: PreviewItem[] = [];
      for (let i = 0; i < a.parts.length; i++) {
        const pc = partCtx(i);
        for (const it of placedItems(getPart(i), pc.position, pc.rotation)) items.push({ ...it, matrix: mul(gm, it.matrix) });
      }
      return writeViews(w, withTerrain(items, world.heightfield), standardViews(pv), pv.size, "", () => ctx.checkpoint());
    });
    preview = views.find((v) => v.kind === "iso")?.file ?? null;
    plan = views.find((v) => v.kind === "plan")?.file ?? null;
  }

  return {
    rootId,
    ok: failed.length === 0,
    parts: parts.parts,
    gaps: layout.gaps,
    bounds: layout.groupBounds,
    transform: { position: layout.placement.position, rotation: layout.placement.rotation, scale: [1, 1, 1] },
    placement: layout.placement.report,
    entityCount: parts.entityCount,
    files: { entities: parts.entities, preview, plan },
  };
}

function qmul(a: Q, b: Q): Q {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export const composePrefabTool: ToolImpl<Args, Result> = {
  name: "composePrefab",
  version: 1,
  args: ComposePrefabArgs as unknown as z.ZodType<Args>,
  result: ComposePrefabResult as unknown as z.ZodType<Result>,
  run,
};
