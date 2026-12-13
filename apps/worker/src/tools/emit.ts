/**
 * Emitting procgen assets as job outputs: GLB (+ LODs, self-checked against budgets), collision
 * meshes (BPCM), built-in behaviour descriptors, the canonical recipe document and the entity tree.
 * File bytes are deterministic functions of (recipe, seed, context) so reruns are byte-identical,
 * and every content hash an entity references is emitted in the same job (or a declared dependency).
 */
import {
  BUILTIN_BEHAVIOURS,
  BudgetExceededError,
  type BuiltAsset,
  ProcgenError,
  builtToGlb,
  builtinBehaviourDoc,
  builtinBehaviourRef,
  checkGlb,
  glbBudgetsFromLimits,
} from "@buildparty/procgen";
import { type EntityContent, type Limits, canonicalHashInput } from "@buildparty/protocol";
import type { StepWriter } from "../runtime/context.js";
import { WorkerError } from "../runtime/errors.js";
import { sha256 } from "../runtime/fs.js";
import type { JobOutputFile } from "../runtime/job.js";

export interface FileRef {
  path: string;
  sha256: string;
  bytes: number;
}
export const ref = (f: JobOutputFile): FileRef => ({ path: f.path, sha256: f.sha256, bytes: f.bytes });

const BEHAVIOUR_BY_REF = new Map<string, (typeof BUILTIN_BEHAVIOURS)[number]>(BUILTIN_BEHAVIOURS.map((n) => [builtinBehaviourRef(n), n]));

/** Map procgen errors to typed worker errors. */
export function mapProcgenError(e: unknown): unknown {
  if (e instanceof WorkerError) return e;
  if (e instanceof BudgetExceededError || (e instanceof ProcgenError && e.code === "budgetExceeded")) {
    const b = e as BudgetExceededError;
    const code =
      b.budget === "trianglesPerAsset" ? "budgetTriangles" : b.budget === "instancesPerBatch" ? "budgetInstances" : b.budget === "entities" ? "budgetEntities" : b.budget === "hierarchyDepth" ? "budgetHierarchy" : b.budget === "glbBytes" ? "budgetOutputBytes" : "budgetExceeded";
    return new WorkerError(code, b.message, { details: { budget: b.budget, actual: b.actual, limit: b.limit }, hint: "lower size/detail params (towers, size, count) or raise the budget" });
  }
  if (e instanceof ProcgenError) {
    const code = e.code === "invalidRecipe" ? "recipeInvalid" : e.code === "unknownRecipe" ? "recipeUnknown" : "toolFailed";
    const issues = (e as { issues?: unknown }).issues;
    return new WorkerError(code, e.message, { details: { procgenCode: e.code, ...(Array.isArray(issues) ? { issues: issues.slice(0, 10) } : {}) }, hint: code === "recipeUnknown" ? "use a recipe kind from listRecipes()" : "fix the params named in details.issues" });
  }
  return e;
}

/** GLB bytes for a built asset at a LOD, self-checked against the protocol budgets. */
export function glbFor(built: BuiltAsset, lod: 0 | 1 | 2, limits: Limits): Uint8Array {
  const glb = builtToGlb(built, { lod });
  const budgets = glbBudgetsFromLimits(limits);
  const r = checkGlb(glb, budgets);
  if (!r.ok) {
    if (r.errors.some((x) => x.includes("triangles >"))) throw new WorkerError("budgetTriangles", `${built.recipe.kind}: ${r.stats.triangles} triangles > ${budgets.maxTriangles}`, { details: { actual: r.stats.triangles, limit: budgets.maxTriangles } });
    if (r.errors.some((x) => x.includes("bytes > budget"))) throw new WorkerError("budgetOutputBytes", `${built.recipe.kind}: GLB is ${r.stats.bytes} bytes > ${budgets.maxBytes}`, { details: { actual: r.stats.bytes, limit: budgets.maxBytes } });
    throw new WorkerError("internal", `generated GLB failed its self-check: ${r.errors.slice(0, 3).join("; ")}`);
  }
  return glb;
}

export interface EmittedAsset {
  model: FileRef;
  lods: FileRef[];
  recipe: FileRef;
  collision: FileRef[];
  behaviours: FileRef[];
  /** Hashes referenced by entities (behaviour refs, collision meshes). */
  dependencies: string[];
}

/**
 * Write `<prefix>model.glb`, `<prefix>model-lod{1,2}.glb`, `<prefix>recipe.json`,
 * `collision/<hex16>.bpcm` and `behaviours/<name>.json`. Shared files (behaviours, collision) are
 * written once per job: `shared` tracks what was already emitted.
 */
export async function emitBuilt(w: StepWriter, built: BuiltAsset, opts: { prefix: string; lods: boolean; limits: Limits; shared: Set<string> }): Promise<EmittedAsset> {
  const deps = new Set<string>();
  const behaviours: FileRef[] = [];
  const collision: FileRef[] = [];
  for (const e of built.entities) for (const b of e.behaviours) deps.add(b.ref);
  for (const h of Object.keys(built.collisionMeshes)) deps.add(h);
  for (const r of [...deps].sort()) {
    if (opts.shared.has(r)) continue;
    const name = BEHAVIOUR_BY_REF.get(r);
    if (name) {
      const bytes = canonicalHashInput(builtinBehaviourDoc(name));
      const f = await w.write(`behaviours/${name}.json`, bytes, { kind: "behaviour", mime: "application/json" });
      if (f.sha256 !== r) throw new WorkerError("internal", `behaviour descriptor ${name} hash mismatch`);
      behaviours.push(ref(f));
      opts.shared.add(r);
      continue;
    }
    const cm = built.collisionMeshes[r];
    if (cm) {
      // Collision meshes are opaque binary blobs; stored under the world disk's `terrain` (.bin) kind
      // until a dedicated `collision` kind exists (see README: requests).
      const f = await w.write(`collision/${r.slice(7, 23)}.bpcm`, cm.bytes, { kind: "terrain", mime: "application/octet-stream" });
      if (f.sha256 !== r) throw new WorkerError("internal", "collision mesh hash mismatch");
      collision.push(ref(f));
      opts.shared.add(r);
    }
  }
  const glb = glbFor(built, 0, opts.limits);
  const model = await w.write(`${opts.prefix}model.glb`, glb, { kind: "model", mime: "model/gltf-binary", dependsOn: [...deps] });
  const lods: FileRef[] = [];
  if (opts.lods) {
    // LOD levels identical to the previous level are omitted (no duplicate outputs).
    let prev = model.sha256;
    for (const lod of [1, 2] as const) {
      const bytes = glbFor(built, lod, opts.limits);
      if (sha256(bytes) === prev) continue;
      const f = await w.write(`${opts.prefix}model-lod${lod}.glb`, bytes, { kind: "model", mime: "model/gltf-binary", dependsOn: [...deps] });
      lods.push(ref(f));
      prev = f.sha256;
    }
  }
  const recipeBytes = canonicalHashInput(built.recipe);
  const recipe = await w.write(`${opts.prefix}recipe.json`, recipeBytes, { kind: "recipe", mime: "application/json" });
  if (recipe.sha256 !== built.recipeHash) throw new WorkerError("internal", "recipe document hash differs from recipeHash");
  return { model: ref(model), lods, recipe: ref(recipe), collision, behaviours, dependencies: [...deps].sort() };
}

/** Entity tree with the root's model attached (children are nodes of the root GLB, by part key). */
export function entityTree(built: BuiltAsset, modelHash: string): EntityContent[] {
  return built.entities.map((e) => (e.id === built.rootId ? { ...e, assets: { ...e.assets, model: modelHash as `sha256:${string}` } } : e));
}

export interface EntitiesDoc {
  schemaVersion: 1;
  kind: "entity-tree";
  rootId: string;
  entities: EntityContent[];
  /** Model per entity id when not the root (composed prefabs); LOD models of each model. */
  models: Record<string, { lod0: string; lods: string[] }>;
}

/** Canonical bytes of an entity tree document (deterministic). */
export function entitiesBytes(doc: EntitiesDoc): Uint8Array {
  return canonicalHashInput(doc);
}
