/**
 * GLB export of built assets: one node per part (named by part key, hierarchy and rest TRS as in the
 * entity tree), per-material primitives, baked animation clips, and extras with anchors, collision
 * proxies, material slots, behaviour hooks and recipe provenance. The GLB is root-local and does
 * not depend on the root id, so identical recipes give identical bytes (content addressable).
 */
import { type Anchors, type Collision, canonicalJson, DEFAULT_LIMITS, type Limits } from "@buildparty/protocol";
import { BudgetExceededError, ProcgenError } from "./errors.js";
import { type GlbAnimation, type GlbNode, writeGlb } from "./glb/writer.js";
import { checkGlb, glbBudgetsFromLimits } from "./glb/validate.js";
import { sampleClip } from "./recipes/animation.js";
import { lodMesh } from "./recipes/assemble.js";
import { type RecipeInput, build } from "./recipes/registry.js";
import type { BuildContext, BuiltAsset } from "./recipes/types.js";
import { contentHashSync } from "./util/sha256.js";
import { utf8Encode } from "@buildparty/protocol";

/**
 * Generator id written into every GLB (`asset.generator`) and manifest. Bump it whenever generated
 * bytes change without a recipe params change (recipe `version`s version the params schema).
 * 0.2.0: distinct LOD levels (LOD2 drops crenellations/small props, duplicate levels collapsed).
 */
export const PROCGEN_GENERATOR = "@buildparty/procgen 0.2.0";

/** Licence statement attached to every generated asset and library entry. */
export const PROCGEN_LICENCE = {
  source: "procedural-original",
  licence: "Original work of the Build Party project, generated procedurally from code in @buildparty/procgen. No third-party art, scans, textures or models are used.",
  spdx: "LicenseRef-BuildParty-Original",
  attributionRequired: false,
} as const;

export interface GlbExportOptions {
  /** LOD level to export (0 = full). */
  lod?: 0 | 1 | 2;
  colourSpace?: "linear" | "srgb";
  animations?: boolean;
  limits?: Limits;
}

export interface AssetManifest {
  kind: string;
  /** Canonical JSON of the normalised recipe: hash this (UTF-8) to get `recipeHash`. */
  hashInput: string;
  recipeHash: `sha256:${string}`;
  glbHash: `sha256:${string}`;
  bytes: number;
  lod: number;
  stats: BuiltAsset["stats"];
  anchors: Record<string, Anchors>;
  collision: Record<string, Collision>;
  /** Content hashes this asset depends on: built-in behaviour descriptors and collision meshes. */
  dependencies: `sha256:${string}`[];
  animations: string[];
  licence: typeof PROCGEN_LICENCE;
  generator: string;
}

export function builtToGlb(built: BuiltAsset, opts: GlbExportOptions = {}): Uint8Array {
  const lod = opts.lod ?? 0;
  const byParent = new Map<string | null, string[]>();
  for (const p of built.parts) {
    const arr = byParent.get(p.parent) ?? [];
    arr.push(p.key);
    byParent.set(p.parent, arr);
  }
  const entityByKey = new Map(built.parts.map((p, i) => [p.key, built.entities[i]!]));
  const node = (key: string): GlbNode => {
    const e = entityByKey.get(key)!;
    const r = built.rest[key]!;
    const mesh = lodMesh(built, key, lod);
    const extras: Record<string, unknown> = {
      part: key,
      name: e.name,
      type: e.type,
      ...(e.tags.length ? { tags: e.tags } : {}),
      ...(Object.keys(e.anchors).length ? { anchors: e.anchors } : {}),
      ...(e.collision.shape.kind !== "none" ? { collision: e.collision } : {}),
      ...(e.behaviours.length ? { behaviours: e.behaviours.map((b) => ({ key: b.key, ref: b.ref, params: b.params })) } : {}),
      ...(e.assets.instancing ? { instancing: e.assets.instancing.batch } : {}),
    };
    return {
      name: key,
      ...(key === "root" ? {} : { translation: r.translation, rotation: r.rotation, scale: r.scale }),
      ...(mesh ? { mesh } : {}),
      extras,
      children: (byParent.get(key) ?? []).map(node),
    };
  };
  const roots: GlbNode[] = [node("root")];
  const offScene: GlbNode[] = [];
  if (built.instances.length) {
    offScene.push({
      name: "instance-prototypes",
      extras: { note: "Instance prototypes (not in the scene); per-instance transforms are in BuiltAsset.instances." },
      children: built.instances.map((ib) => ({ name: `proto-${ib.batch}`, mesh: lodMesh(built, ib.mesh, lod)!, extras: { batch: ib.batch, count: ib.count } })),
    });
  }
  const partKeys = new Set(built.parts.map((p) => p.key));
  const protoKeys = new Set(built.instances.map((i) => i.mesh));
  const extraKeys = Object.keys(built.meshes).filter((k) => !partKeys.has(k) && !protoKeys.has(k)).sort();
  if (extraKeys.length) {
    offScene.push({
      name: "extra-meshes",
      extras: { note: "Alternate meshes (e.g. crop growth stages), not in the scene." },
      children: extraKeys.map((k) => ({ name: k, mesh: lodMesh(built, k, lod)!, extras: { extraMesh: k } })),
    });
  }
  const restForGlb = { ...built.rest, root: { translation: [0, 0, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number], scale: [1, 1, 1] as [number, number, number] } };
  const animations: GlbAnimation[] =
    opts.animations === false
      ? []
      : built.animations.map((clip) => ({
          name: clip.name,
          channels: sampleClip(clip, restForGlb).map((c) => ({ node: c.part, path: c.path, times: c.times, values: c.values })),
          extras: { loop: clip.loop, ...(clip.description ? { description: clip.description } : {}), clip },
        }));
  const root = built.entities[0]!;
  return writeGlb({
    roots,
    offScene,
    animations,
    generator: PROCGEN_GENERATOR,
    colourSpace: opts.colourSpace ?? "linear",
    extras: {
      buildParty: {
        recipe: built.recipe,
        recipeHash: built.recipeHash,
        anchors: root.anchors,
        stats: { triangles: built.stats.triangles, vertices: built.stats.vertices, lodTriangles: built.stats.lodTriangles, bounds: built.stats.bounds },
        licence: PROCGEN_LICENCE,
        ...(Object.keys(built.extras).length ? { extras: built.extras } : {}),
      },
    },
  });
}

export function manifestFor(built: BuiltAsset, glb: Uint8Array, lod = 0): AssetManifest {
  const anchors: Record<string, Anchors> = {};
  const collision: Record<string, Collision> = {};
  const deps = new Set<`sha256:${string}`>();
  built.parts.forEach((p, i) => {
    const e = built.entities[i]!;
    if (Object.keys(e.anchors).length) anchors[p.key] = e.anchors;
    if (e.collision.shape.kind !== "none") collision[p.key] = e.collision;
    for (const b of e.behaviours) deps.add(b.ref as `sha256:${string}`);
  });
  for (const h of Object.keys(built.collisionMeshes)) deps.add(h as `sha256:${string}`);
  const hashInput = canonicalJson(built.recipe);
  return {
    kind: built.recipe.kind,
    hashInput,
    recipeHash: contentHashSync(utf8Encode(hashInput)),
    glbHash: contentHashSync(glb),
    bytes: glb.byteLength,
    lod,
    stats: built.stats,
    anchors,
    collision,
    dependencies: [...deps].sort(),
    animations: built.animations.map((a) => a.name),
    licence: PROCGEN_LICENCE,
    generator: PROCGEN_GENERATOR,
  };
}

/** Build a recipe and serialise it to a validated GLB with its manifest. */
export function buildToGlb(recipe: RecipeInput, ctx: BuildContext = {}, opts: GlbExportOptions = {}): { glb: Uint8Array; manifest: AssetManifest; built: BuiltAsset } {
  const built = build(recipe, ctx);
  const glb = builtToGlb(built, opts);
  const limits = opts.limits ?? ctx.limits ?? DEFAULT_LIMITS;
  const report = checkGlb(glb, glbBudgetsFromLimits(limits));
  if (!report.ok) {
    const tri = report.errors.find((e) => e.includes("triangles >"));
    if (tri) throw new BudgetExceededError("trianglesPerAsset", report.stats.triangles, limits.maxTrianglesPerAsset);
    const big = report.errors.find((e) => e.includes("bytes > budget"));
    if (big) throw new BudgetExceededError("glbBytes", report.stats.bytes, glbBudgetsFromLimits(limits).maxBytes);
    throw new ProcgenError("invalidGlb", `generated GLB failed self-check: ${report.errors.join("; ")}`);
  }
  return { glb, manifest: manifestFor(built, glb, opts.lod ?? 0), built };
}
