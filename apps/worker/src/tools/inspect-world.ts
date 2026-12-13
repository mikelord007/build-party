/**
 * inspectWorld: read-only queries over the pinned world revision (or an inline terrain). Entity
 * names/tags are returned as data, never interpreted.
 */
import { worldBounds, worldTransform } from "@buildparty/protocol";
import { computeLandmarks, heightAt, isInsideTerrain, slopeTanAt } from "@buildparty/simulation";
import type { z } from "zod";
import { InspectWorldArgs, InspectWorldResult } from "../contracts.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { r4, r4v } from "./placement.js";
import type { ToolEnv, ToolImpl } from "./types.js";

type Args = z.output<typeof InspectWorldArgs>;
type Result = z.output<typeof InspectWorldResult>;
const r2 = (v: number) => Math.round(v * 100) / 100;

async function run(ctx: ToolContext, a: Args, env: ToolEnv): Promise<Result> {
  const world = await env.world();
  if (world.source === "none") throw new WorkerError("worldUnavailable", "inspectWorld needs a world mount (worldRef)");
  const hf = world.heightfield;
  const st = world.state;
  return ctx.step("query", `World query ${a.query}`, async () => {
    const ids = Object.keys(st.entities).sort();
    let data: unknown;
    switch (a.query) {
      case "summary": {
        const byType: Record<string, number> = {};
        let roots = 0;
        for (const id of ids) {
          const e = st.entities[id]!;
          byType[e.type] = (byType[e.type] ?? 0) + 1;
          if (e.parent === null) roots++;
        }
        let hmin = Infinity, hmax = -Infinity;
        if (hf) for (const h of hf.heights) {
          if (h < hmin) hmin = h;
          if (h > hmax) hmax = h;
        }
        const d = st.terrain.descriptor;
        data = {
          worldId: st.worldId,
          revision: st.revision,
          entities: ids.length,
          roots,
          byType,
          terrain: { sizeMetres: d.sizeMetres, resolution: d.resolution, seaLevel: d.seaLevel, generator: d.generator.kind, edits: st.terrain.edits.length, heightRange: hf ? [r2(hmin), r2(hmax)] : null },
        };
        break;
      }
      case "entitiesInRegion": {
        const out: unknown[] = [];
        for (const id of ids) {
          await ctx.checkpoint();
          const e = st.entities[id]!;
          if (a.types && !a.types.includes(e.type)) continue;
          if (a.tags && !a.tags.some((t) => e.tags.includes(t))) continue;
          const p = worldTransform(st, id).position;
          const inside = "centre" in a.region ? Math.hypot(p[0] - a.region.centre[0], p[2] - a.region.centre[1]) <= a.region.radius : p[0] >= a.region.min[0] && p[0] <= a.region.max[0] && p[2] >= a.region.min[1] && p[2] <= a.region.max[1];
          if (!inside) continue;
          const b = worldBounds(st, id);
          out.push({ id, name: e.name, type: e.type, parent: e.parent, tags: e.tags, position: r4v([...p]), bounds: { min: r4v(b.min), max: r4v(b.max) }, anchors: Object.keys(e.anchors) });
          if (out.length >= a.limit) break;
        }
        data = { count: out.length, truncated: out.length >= a.limit, entities: out };
        break;
      }
      case "terrainSamples": {
        if (!hf) throw new WorkerError("worldUnavailable", "the world has no terrain");
        data = a.points.map(([x, z]) => {
          const inside = isInsideTerrain(hf, x, z);
          const h = inside ? heightAt(hf, x, z) : null;
          return { x, z, inside, height: h === null ? null : r2(h), slopeDeg: inside ? r2((Math.atan(slopeTanAt(hf, x, z)) * 180) / Math.PI) : null, underwater: h === null ? null : h < hf.seaLevel };
        });
        break;
      }
      case "terrainGrid": {
        if (!hf) throw new WorkerError("worldUnavailable", "the world has no terrain");
        const nx = Math.floor((a.max[0] - a.min[0]) / a.step) + 1;
        const nz = Math.floor((a.max[1] - a.min[1]) / a.step) + 1;
        if (nx < 1 || nz < 1) throw new WorkerError("invalidInput", "terrainGrid: max must be >= min");
        if (nx * nz > 16384) throw new WorkerError("budgetExceeded", `terrainGrid would return ${nx * nz} samples > 16384`, { hint: "use a larger step or a smaller region" });
        const heights: (number | null)[] = [];
        for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
          const x = a.min[0] + i * a.step, z = a.min[1] + j * a.step;
          heights.push(isInsideTerrain(hf, x, z) ? r2(heightAt(hf, x, z)) : null);
        }
        data = { min: a.min, step: a.step, nx, nz, seaLevel: hf.seaLevel, heights };
        break;
      }
      case "landmarks": {
        if (!hf || !world.features) throw new WorkerError("worldUnavailable", "the world has no generated terrain features");
        const lm = computeLandmarks(hf, world.features);
        const v = (p: readonly number[] | null) => (p ? p.map(r4) : null);
        data = { hilltop: v(lm.hilltop), lakeCentre: v(lm.lakeCentre), lakeSurface: lm.lakeSurface, villageSite: v(lm.villageSite), forestSites: lm.forestSites.map(v), beach: lm.beach.map(v), spawn: v(lm.spawn) };
        break;
      }
    }
    return { query: a.query, revisionId: world.revisionId, data };
  });
}

export const inspectWorldTool: ToolImpl<Args, Result> = {
  name: "inspectWorld",
  version: 1,
  args: InspectWorldArgs as unknown as z.ZodType<Args>,
  result: InspectWorldResult as unknown as z.ZodType<Result>,
  run,
};
