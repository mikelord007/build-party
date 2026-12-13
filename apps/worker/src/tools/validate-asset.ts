/**
 * validateAsset: strict GLB checks + entity-tree checks (schema, ids, parents, cycles, depth,
 * budgets, references to content in this job) as typed findings. Writes no files.
 */
import { glbBudgetsFromLimits } from "@buildparty/procgen";
import { EntityContent } from "@buildparty/protocol";
import type { z } from "zod";
import { type Finding, ValidateAssetArgs, ValidateAssetResult } from "../contracts.js";
import { validateGlbStrict } from "../glb/validate.js";
import type { ToolContext } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { listFiles, readConfined, sha256 } from "../runtime/fs.js";
import { decodeCollisionMesh } from "../world/collision.js";
import { r4v } from "./placement.js";
import type { ToolImpl } from "./types.js";

type Args = z.output<typeof ValidateAssetArgs>;
type Result = z.output<typeof ValidateAssetResult>;

/** Entities from an entity-tree document (`{ entities: [...] }`) or a bare array. */
export function entitiesFromJson(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray((value as { entities?: unknown }).entities)) return (value as { entities: unknown[] }).entities;
  throw new WorkerError("entityTreeInvalid", "entity file must be an array or an object with an `entities` array");
}

export function parseJsonFile(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new WorkerError("entityTreeInvalid", `${what} is not UTF-8 JSON`);
  }
}

async function run(ctx: ToolContext, a: Args): Promise<Result> {
  return ctx.step("validate", "Validating asset", async () => {
    const findings: Finding[] = [];
    const add = (severity: Finding["severity"], code: string, message: string, where?: string) => {
      if (findings.length < 200) findings.push({ severity, code, message: message.slice(0, 300), ...(where ? { where: where.slice(0, 120) } : {}) });
    };
    const base = glbBudgetsFromLimits(ctx.limits);
    let glbStats: Result["stats"]["glb"] = null;
    if (a.glb) {
      const budgets = { ...base, maxTriangles: a.budgets.maxTriangles ?? base.maxTriangles, maxVertices: (a.budgets.maxTriangles ?? base.maxTriangles) * 3, maxBytes: a.budgets.maxBytes ?? base.maxBytes, maxTextureDimension: a.budgets.maxTextureSize ?? base.maxTextureDimension };
      let bytes: Uint8Array | null = null;
      try {
        bytes = await ctx.readJobFile(a.glb, Math.max(budgets.maxBytes, 1) + 1);
      } catch (e) {
        if (e instanceof WorkerError && e.code === "budgetInputBytes") add("error", "glbTooLarge", `${a.glb} is larger than ${budgets.maxBytes} bytes`, a.glb);
        else throw e;
      }
      if (bytes) {
        const v = validateGlbStrict(bytes, budgets);
        for (const f of v.findings) add(f.severity, f.code, f.message, f.where ? `${a.glb}: ${f.where}` : a.glb);
        glbStats = { bytes: v.stats.bytes, triangles: v.stats.triangles, vertices: v.stats.vertices, meshes: v.stats.meshes, nodes: v.stats.nodes, textures: v.stats.textures.length, bounds: v.stats.bounds ? { min: r4v(v.stats.bounds.min), max: r4v(v.stats.bounds.max) } : null };
      }
    }

    let entStats: Result["stats"]["entities"] = null;
    if (a.entities) {
      const raw = entitiesFromJson(parseJsonFile(await ctx.readJobFile(a.entities), a.entities));
      const ents: EntityContent[] = [];
      raw.forEach((r, i) => {
        const p = EntityContent.safeParse(r);
        if (p.success) ents.push(p.data);
        else add("error", "entityInvalid", `entities[${i}]: ${p.error.issues.slice(0, 2).map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}`, `entities[${i}]`);
      });
      const byId = new Map<string, EntityContent>();
      for (const e of ents) {
        if (byId.has(e.id)) add("error", "entityDuplicateId", `duplicate entity id ${e.id}`, e.id);
        byId.set(e.id, e);
      }
      let roots = 0;
      let maxDepth = 0;
      for (const e of ents) {
        if (e.parent === null) roots++;
        else if (!byId.has(e.parent)) add("warning", "entityParentOutside", `parent ${e.parent} is not in this tree (must exist in the world)`, e.id);
        let d = 0;
        let cur: EntityContent | undefined = e;
        const seen = new Set<string>();
        while (cur && cur.parent !== null) {
          if (seen.has(cur.id)) {
            add("error", "entityCycle", `parent cycle through ${cur.id}`, e.id);
            break;
          }
          seen.add(cur.id);
          d++;
          cur = byId.get(cur.parent);
        }
        maxDepth = Math.max(maxDepth, d + 1);
        if (e.bounds.min.some((v, k) => v > e.bounds.max[k]!)) add("error", "entityBounds", "bounds.min > bounds.max", e.id);
      }
      if (maxDepth > ctx.limits.maxHierarchyDepth) add("error", "budgetHierarchy", `hierarchy depth ${maxDepth} > ${ctx.limits.maxHierarchyDepth}`);
      if (ents.length > ctx.limits.maxEntitiesPerWorld) add("error", "budgetEntities", `${ents.length} entities > ${ctx.limits.maxEntitiesPerWorld}`);
      entStats = { count: ents.length, roots, maxDepth };

      if (a.checkReferences) {
        const have = new Map<string, string>();
        for (const dir of ["in", "out"]) {
          for (const f of await listFiles(ctx.jobDir, dir, 2000)) {
            const b = await readConfined(ctx.jobDir, f, ctx.input.limits.maxInputBytes).catch(() => null);
            if (b) have.set(sha256(b), f);
          }
        }
        for (const e of ents) {
          const refs: [string, string][] = [];
          if (e.assets.model) refs.push(["model", e.assets.model]);
          if (e.assets.recipe) refs.push(["recipe", e.assets.recipe]);
          for (const b of e.behaviours) refs.push([`behaviour ${b.key}`, b.ref]);
          if (e.collision.shape.kind === "meshProxy") refs.push(["collision mesh", e.collision.shape.mesh]);
          for (const [what, h] of refs) {
            const path = have.get(h);
            if (!path) {
              add("warning", "referenceMissing", `${what} ${h.slice(0, 19)}... is not in this job (must already be on the world disk)`, e.id);
              continue;
            }
            if (what === "collision mesh") {
              try {
                decodeCollisionMesh(await readConfined(ctx.jobDir, path, ctx.input.limits.maxInputBytes));
              } catch (err) {
                add("error", "collisionMeshInvalid", `${path}: ${(err as Error).message}`, e.id);
              }
            }
          }
        }
      }
    }
    const errors = findings.filter((f) => f.severity === "error").length;
    return { ok: errors === 0, errors, warnings: findings.length - errors, findings, stats: { glb: glbStats, entities: entStats } };
  });
}

export const validateAssetTool: ToolImpl<Args, Result> = {
  name: "validateAsset",
  version: 1,
  args: ValidateAssetArgs as unknown as z.ZodType<Args>,
  result: ValidateAssetResult as unknown as z.ZodType<Result>,
  run,
};
