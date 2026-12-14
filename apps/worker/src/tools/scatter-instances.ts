/**
 * scatterInstances: seeded Poisson-disc scatter of prototype meshes over the real terrain, honouring
 * keep-outs, corridors (explicit or from world entity anchors), world entity bounds, extra obstacles
 * and ground rules. Outputs one instance batch per prototype (model GLB + instances JSON), a grouped
 * entity tree and, optionally, previews. Reports placed vs requested and why candidates were rejected.
 *
 * Steps: prototypes -> layout -> entities -> preview.
 */
import { type BuiltAsset, type PreviewItem, fromTRS, mul, previewItemsFromBuilt } from "@buildparty/procgen";
import { DEFAULT_MATERIAL, type EntityContent, canonicalHashInput, quatFromYawDeg } from "@buildparty/protocol";
import { type Corridor, type KeepOut, approachCorridor, createRng, derive, heightAt, isBlocked, isInsideTerrain, obstaclesFromWorld, scatterPoints, slopeTanAt } from "@buildparty/simulation";
import type { z } from "zod";
import { ScatterInstancesArgs, ScatterInstancesResult } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { type FileRef, entitiesBytes, glbFor, ref } from "./emit.js";
import { safeBuild } from "./generate-structure.js";
import { r4 } from "./placement.js";
import { standardViews, withTerrain, writeViews } from "./preview.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof ScatterInstancesArgs>;
type Result = z.output<typeof ScatterInstancesResult>;
type V3 = [number, number, number];
type Box = { min: V3; max: V3 };

export interface InstanceBatchDoc {
  schemaVersion: 1;
  kind: "instance-batch";
  batch: string;
  prototype: { kind: string; recipeHash: string };
  model: string;
  /** Footprint radius at scale 1 (m). */
  radius: number;
  /** Height of the prototype at scale 1 (m). */
  height: number;
  count: number;
  /** `[x, y, z, yawDeg, scale]` per instance, world space. */
  items: [number, number, number, number, number][];
}

const tanDeg = (d: number) => Math.tan((d * Math.PI) / 180);

function protoRadius(b: BuiltAsset): number {
  const { min, max } = b.stats.bounds;
  // Trunk / core footprint: canopies may overlap neighbours and corridors' edges a little.
  return Math.max(0.15, r4(Math.max(max[0] - min[0], max[2] - min[2]) * 0.3));
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "item";
}

function discHitsBox(x: number, z: number, r: number, b: Box): boolean {
  const cx = Math.max(b.min[0], Math.min(x, b.max[0]));
  const cz = Math.max(b.min[2], Math.min(z, b.max[2]));
  return (x - cx) ** 2 + (z - cz) ** 2 < r * r;
}

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const world = await env.world(a.terrain);
  const hf = world.heightfield;
  const limit = ctx.limits.maxInstancesPerBatch;
  if (a.count > limit * a.prototypes.length) {
    throw new WorkerError("budgetInstances", `count ${a.count} exceeds ${limit} instances per batch x ${a.prototypes.length} prototype(s)`, {
      details: { requested: a.count, limit, prototypes: a.prototypes.length },
      hint: "lower count or add prototypes (one batch per prototype)",
    });
  }
  const batchBase = a.batchId ?? `scatter_${(ctx.seed >>> 0).toString(16).padStart(8, "0")}`;

  // --- prototypes ---
  ctx.progress("Building prototypes", 0, a.prototypes.length);
  const builtCache = new Map<number, BuiltAsset>();
  const getProto = (i: number) => {
    let b = builtCache.get(i);
    if (!b) {
      b = safeBuild(a.prototypes[i]!.recipe, { limits: ctx.limits, lods: true, rootId: `${batchBase}-p${i}`.slice(0, 64) });
      builtCache.set(i, b);
    }
    return b;
  };
  const protos = await ctx.step("prototypes", "Building prototype meshes", async (w) => {
    const out: { kind: string; recipeHash: string; radius: number; height: number; model: FileRef; batch: string }[] = [];
    for (let i = 0; i < a.prototypes.length; i++) {
      const b = getProto(i);
      const f = await w.write(`prototypes/${i}-${slug(b.recipe.kind)}.glb`, glbFor(b, 1, ctx.limits), { kind: "model", mime: "model/gltf-binary" });
      // The prototype's recipe document, referenced by the batch entity (`assets.recipe`) so the
      // server can rebuild a themed variant in place (retheme).
      const rf = await w.write(`prototypes/${i}-${slug(b.recipe.kind)}.recipe.json`, canonicalHashInput(b.recipe), { kind: "recipe", mime: "application/json" });
      if (rf.sha256 !== b.recipeHash) throw new WorkerError("internal", "prototype recipe document hash differs from recipeHash");
      out.push({
        kind: b.recipe.kind,
        recipeHash: b.recipeHash,
        radius: a.prototypes[i]!.radius ?? protoRadius(b),
        height: r4(b.stats.bounds.max[1] - Math.min(0, b.stats.bounds.min[1])),
        model: ref(f),
        batch: `${batchBase}-${i}-${slug(b.recipe.kind)}`.slice(0, 64),
      });
      ctx.progress("Building prototypes", i + 1, a.prototypes.length);
      await ctx.checkpoint();
    }
    return out;
  });

  // --- constraints ---
  const corridors: Corridor[] = a.corridors.map((c) => ({ from: c.from, to: c.to, halfWidth: c.halfWidth }));
  for (const ac of a.anchorCorridors) {
    if (!world.state.entities[ac.entityId]) throw new WorkerError("placementFailed", `anchorCorridors: entity ${ac.entityId} is not in the world`, { hint: "use inspectWorld to list entity ids" });
    const c = approachCorridor(world.state, ac.entityId, ac.anchor, ac.length, ac.halfWidth);
    if (!c) throw new WorkerError("placementFailed", `anchorCorridors: ${ac.entityId} has no usable anchor '${ac.anchor}'`);
    corridors.push({ from: [r4(c.from[0]), r4(c.from[1])], to: [r4(c.to[0]), r4(c.to[1])], halfWidth: c.halfWidth });
  }
  const keepOut = a.keepOut as KeepOut[];
  const obstacles: Box[] = [...a.obstacles.map((b) => ({ min: [...b.min] as V3, max: [...b.max] as V3 }))];
  if (a.avoidEntities) for (const o of obstaclesFromWorld(world.state)) obstacles.push({ min: [...o.bounds.min] as V3, max: [...o.bounds.max] as V3 });
  const maxScale = Math.max(...a.prototypes.map((p) => p.scale[1]));
  const itemRadius = Math.max(...protos.map((p) => p.radius)) * maxScale;
  const ground = hf ? { terrain: hf, maxSlopeDeg: a.ground.maxSlopeDeg, minHeightAboveWater: a.ground.allowUnderwater ? -1e6 : a.ground.minHeightAboveWater } : undefined;

  // --- layout ---
  const layout = await ctx.step("layout", `Placing ${a.count} instances`, async (w) => {
    ctx.progress(`Placing ${a.count} instances`, 0, a.count);
    const pts = scatterPoints({ seed: derive(ctx.seed, "scatter"), area: a.area, minSpacing: a.minSpacing, maxPoints: a.count, itemRadius, keepOut, corridors, obstacles, ...(ground ? { ground } : {}) });
    await ctx.checkpoint();
    // Unconstrained layout (spacing only) to explain the rejections rule by rule.
    const free = scatterPoints({ seed: derive(ctx.seed, "scatter"), area: a.area, minSpacing: a.minSpacing, maxPoints: a.count });
    const reasons = { outsideArea: 0, outsideTerrain: 0, slope: 0, water: 0, keepOut: 0, corridor: 0, obstacle: 0 };
    const maxTan = tanDeg(a.ground.maxSlopeDeg);
    let rejectedTotal = 0;
    for (const p of free) {
      const x = p[0], z = p[2];
      let why: keyof typeof reasons | null = null;
      if (hf && !isInsideTerrain(hf, x, z)) why = "outsideTerrain";
      else if (hf && !a.ground.allowUnderwater && heightAt(hf, x, z) < hf.seaLevel + a.ground.minHeightAboveWater) why = "water";
      else if (hf && slopeTanAt(hf, x, z) > maxTan) why = "slope";
      else if (isBlocked([x, z], itemRadius, keepOut, [])) why = "keepOut";
      else if (isBlocked([x, z], itemRadius, [], corridors)) why = "corridor";
      else if (obstacles.some((b) => discHitsBox(x, z, itemRadius, b))) why = "obstacle";
      if (why) {
        reasons[why]++;
        rejectedTotal++;
      }
    }
    // Assign prototypes, yaw and scale (seeded).
    const rng = createRng(derive(ctx.seed, "scatter-assign"));
    const weights = a.prototypes.map((p) => p.weight);
    const wsum = weights.reduce((s, v) => s + v, 0);
    const per: [number, number, number, number, number][][] = a.prototypes.map(() => []);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      let u = rng.float() * wsum;
      let k = 0;
      while (k < weights.length - 1 && u >= weights[k]!) u -= weights[k++]!;
      const yaw = r4(rng.range(-180, 180));
      const [s0, s1] = a.prototypes[k]!.scale;
      const s = r4(s0 + (s1 - s0) * rng.float());
      const y = hf && isInsideTerrain(hf, p[0], p[2]) ? heightAt(hf, p[0], p[2]) : p[1];
      per[k]!.push([r4(p[0]), r4(y), r4(p[2]), yaw, s]);
      if (i % 64 === 0) {
        ctx.progress(`Placing ${a.count} instances`, i, a.count);
        await ctx.checkpoint();
      }
    }
    ctx.progress(`Placing ${a.count} instances`, a.count, a.count);
    const over = per.findIndex((l) => l.length > limit);
    if (over >= 0) throw new WorkerError("budgetInstances", `batch ${protos[over]!.batch} would hold ${per[over]!.length} instances > ${limit}`, { details: { limit } });
    const batches: { batch: string; prototype: string; count: number; model: FileRef; instances: FileRef; bounds: Box | null }[] = [];
    for (let k = 0; k < protos.length; k++) {
      const pr = protos[k]!;
      const items = per[k]!;
      if (items.length === 0) continue;
      const doc: InstanceBatchDoc = { schemaVersion: 1, kind: "instance-batch", batch: pr.batch, prototype: { kind: pr.kind, recipeHash: pr.recipeHash }, model: pr.model.sha256, radius: pr.radius, height: pr.height, count: items.length, items };
      const f = await w.write(`instances/${k}-${slug(pr.kind)}.json`, `${JSON.stringify(doc)}\n`, { kind: "object", mime: "application/json", dependsOn: [pr.model.sha256] });
      const b = getProto(k).stats.bounds;
      let bounds: Box | null = null;
      for (const it of items) {
        const r = Math.max(Math.abs(b.min[0]), Math.abs(b.max[0]), Math.abs(b.min[2]), Math.abs(b.max[2])) * it[4];
        const lo: V3 = [it[0] - r, it[1] + b.min[1] * it[4], it[2] - r], hi: V3 = [it[0] + r, it[1] + b.max[1] * it[4], it[2] + r];
        bounds = bounds ? { min: [Math.min(bounds.min[0], lo[0]), Math.min(bounds.min[1], lo[1]), Math.min(bounds.min[2], lo[2])], max: [Math.max(bounds.max[0], hi[0]), Math.max(bounds.max[1], hi[1]), Math.max(bounds.max[2], hi[2])] } : { min: lo, max: hi };
      }
      batches.push({ batch: pr.batch, prototype: pr.kind, count: items.length, model: pr.model, instances: ref(f), bounds: bounds && { min: bounds.min.map(r4) as V3, max: bounds.max.map(r4) as V3 } });
    }
    return { placed: pts.length, candidates: free.length, rejectedTotal, reasons, capacityLimited: free.length < a.count, batches, items: per };
  });

  // --- entities ---
  const entities = await ctx.step("entities", "Writing entity tree", async (w) => {
    const rootId = batchBase;
    const all = layout.batches.map((b) => b.bounds).filter((b): b is Box => !!b);
    const rootBounds: Box = all.length
      ? { min: [0, 1, 2].map((k) => Math.min(...all.map((b) => b.min[k]!))) as V3, max: [0, 1, 2].map((k) => Math.max(...all.map((b) => b.max[k]!))) as V3 }
      : { min: [0, 0, 0], max: [0, 0, 0] };
    const recipeOf = (batch: string) => protos.find((p) => p.batch === batch)!.recipeHash as `sha256:${string}`;
    const base = { group: null, material: DEFAULT_MATERIAL, behaviours: [], anchors: {}, transform: { position: [0, 0, 0] as V3, rotation: [0, 0, 0, 1] as [number, number, number, number], scale: [1, 1, 1] as V3 } };
    const list: EntityContent[] = [
      { ...base, id: rootId, parent: null, type: "group", name: a.groupName, bounds: rootBounds, tags: ["scatter"], assets: {}, collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 } },
      ...layout.batches.map((b, i) => ({
        ...base,
        id: `${rootId}-b${i}`.slice(0, 64),
        parent: rootId,
        type: "vegetation" as const,
        name: `${b.prototype} (${b.count})`.slice(0, 80),
        bounds: b.bounds ?? rootBounds,
        tags: ["instanced", slug(b.prototype)],
        assets: { model: b.model.sha256 as `sha256:${string}`, recipe: recipeOf(b.batch), instancing: { batch: b.batch } },
        collision: { shape: { kind: "none" as const }, mode: "solid" as const, friction: 0.6 },
      })),
    ];
    const doc = { schemaVersion: 1 as const, kind: "entity-tree" as const, rootId, entities: list, models: {}, instances: Object.fromEntries(layout.batches.map((b) => [b.batch, b.instances.sha256])) };
    const deps = layout.batches.flatMap((b) => [b.model.sha256, b.instances.sha256, recipeOf(b.batch)]);
    const f = await w.write("entities.json", entitiesBytes(doc as never), { kind: "object", mime: "application/json", dependsOn: deps });
    return { file: ref(f), bounds: all.length ? { min: rootBounds.min.map(r4) as V3, max: rootBounds.max.map(r4) as V3 } : null };
  });

  // --- preview ---
  let preview: FileRef | null = null;
  let plan: FileRef | null = null;
  if (a.preview) {
    const p = a.preview;
    const views = await ctx.step("preview", "Rendering scatter preview", async (w) => {
      const items: PreviewItem[] = [];
      layout.items.forEach((list, k) => {
        if (list.length === 0) return;
        const base = previewItemsFromBuilt(getProto(k), { lod: 2 });
        for (const it of list) {
          const m = fromTRS([it[0], it[1], it[2]], quatFromYawDeg(it[3]), [it[4], it[4], it[4]]);
          for (const b of base) items.push({ ...b, matrix: mul(m, b.matrix) });
        }
      });
      const area = a.area;
      const centre: [number, number] = area.kind === "rect" ? [(area.min[0] + area.max[0]) / 2, (area.min[1] + area.max[1]) / 2] : area.kind === "polygon" ? [area.points.reduce((s, q) => s + q[0], 0) / area.points.length, area.points.reduce((s, q) => s + q[1], 0) / area.points.length] : area.centre;
      const radius = area.kind === "rect" ? Math.max(area.max[0] - area.min[0], area.max[1] - area.min[1]) / 2 : area.kind === "polygon" ? Math.max(...area.points.map((q) => Math.hypot(q[0] - centre[0], q[1] - centre[1]))) : area.kind === "ring" ? area.outer : area.radius;
      return writeViews(w, withTerrain(items, hf, { centre, radius: radius * 1.15 + 2 }), standardViews(p), p.size, "", () => ctx.checkpoint());
    });
    preview = views.find((v) => v.kind === "iso")?.file ?? null;
    plan = views.find((v) => v.kind === "plan")?.file ?? null;
  }

  const r = layout.reasons;
  const top = (Object.entries(r) as [string, number][]).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]);
  const explanation =
    layout.placed >= a.count
      ? `placed all ${a.count} requested instances`
      : `placed ${layout.placed} of ${a.count}` +
        (layout.capacityLimited ? `; the area holds only ~${layout.candidates} items at ${a.minSpacing} m spacing` : "") +
        (top.length ? `; of ${layout.candidates} spacing-only candidates, rejected by ${top.map(([k, n]) => `${k} ${n}`).join(", ")}` : "");
  return {
    requested: a.count,
    placed: layout.placed,
    rejected: { candidates: layout.candidates, total: layout.rejectedTotal, reasons: r },
    capacityLimited: layout.capacityLimited,
    explanation: explanation.slice(0, 500),
    corridors: corridors.map((c) => ({ from: [c.from[0], c.from[1]] as [number, number], to: [c.to[0], c.to[1]] as [number, number], halfWidth: c.halfWidth })),
    batches: layout.batches.map(({ bounds: _b, ...rest }) => rest),
    entities: entities.file,
    bounds: entities.bounds,
    preview,
    plan,
  };
}

export const scatterInstancesTool: ToolImpl<Args, Result> = {
  name: "scatterInstances",
  version: 1,
  args: ScatterInstancesArgs as unknown as z.ZodType<Args>,
  result: ScatterInstancesResult as unknown as z.ZodType<Result>,
  run,
};
