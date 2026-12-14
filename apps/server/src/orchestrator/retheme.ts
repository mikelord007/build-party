/**
 * `retheme` ("alternate worlds"): rebuild the themed variant of every themable structure, prefab and
 * scatter batch in place, and re-colour the sky / fog / water for the theme. Nothing moves: each
 * entity keeps its id, transform, bounds, collision, anchors, behaviours and the game rules; only its
 * visuals (`assets`, `material`) change. Everything is one step output, so it commits as ONE
 * proposal and undoes as one operation (inverse = the previous assets / materials / environment).
 *
 * Sources of the themed variant:
 * - library prefab instances (`assets.prefab`): re-resolved by the server prefab registry with
 *   `params.theme`; children are matched by part key.
 * - generated structures (`assets.recipe` on the root): the recipe document is read from the world
 *   disk and rebuilt in-process with the same root id, transform and terrain, so part ids match.
 * - scatter batches (`assets.instancing` + `assets.recipe`, written by scatterInstances since this
 *   change): the prototype recipe is rebuilt with the theme (pine -> antenna in sci-fi, kelp
 *   underwater...). Batches without a recipe (older worlds) are kept as they are.
 * Generated (text-to-3D) models and anything else without a recipe are left alone.
 */
import { build, builtToGlb, contentHashSync, getPrefab, getRecipeDefinition, type BuiltAsset, type Theme } from "@buildparty/procgen";
import { type Change, type Entity, type WorldState, canonicalJson, descendantsOf, prefabChildId, utf8Encode } from "@buildparty/protocol";
import { ToolError } from "../ai/provider.js";
import { docChanges } from "./behaviour-tools.js";
import { type ActArgsOf } from "./plan.js";
import { type ExecCtx, type StepOutput, emptyOutput } from "./tools.js";

/** Sky, fog and water per theme (the environment half of an alternate world). */
export const THEME_ENVIRONMENT: Readonly<Record<Theme, { zenith: string; horizon: string; fog: string; water: string }>> = {
  medieval: { zenith: "#5FA8E8", horizon: "#CFE8F7", fog: "#CFE8F7", water: "#2FA8A8" },
  scifi: { zenith: "#2A1F6E", horizon: "#B8A8FF", fog: "#B8A8FF", water: "#5FF2E8" },
  underwater: { zenith: "#0E4A6E", horizon: "#2F9FB0", fog: "#2F8FA0", water: "#1F7FA0" },
  tropical: { zenith: "#3FA8F0", horizon: "#C8F4F0", fog: "#C8F4F0", water: "#2FD0C8" },
  winter: { zenith: "#9FB8E0", horizon: "#E8EAF6", fog: "#E8EAF6", water: "#8FC8E0" },
};

export function recipeTakesTheme(kind: string): boolean {
  const def = getRecipeDefinition(kind);
  const shape = (def?.params as unknown as { shape?: Record<string, unknown> } | undefined)?.shape;
  return !!shape && "theme" in shape;
}

export function prefabTakesTheme(id: string): boolean {
  return getPrefab(id)?.overridable.includes("theme") ?? false;
}

type Visual = { assets: Entity["assets"]; material: Entity["material"] };

interface RecipeDoc {
  kind: string;
  seed?: number;
  params?: Record<string, unknown>;
  [k: string]: unknown;
}

async function readRecipe(ctx: ExecCtx, hash: string): Promise<RecipeDoc | null> {
  try {
    const doc = JSON.parse(new TextDecoder().decode(await ctx.disk.getBlob(hash))) as RecipeDoc;
    return typeof doc?.kind === "string" ? doc : null;
  } catch {
    return null;
  }
}

/** Store a built asset's recipe document and GLB on the world disk; returns their hashes. */
async function storeBuilt(ctx: ExecCtx, out: StepOutput, built: BuiltAsset, lod: 0 | 1): Promise<{ recipe: string; model: string }> {
  const recipeBytes = utf8Encode(canonicalJson(built.recipe));
  const glb = builtToGlb(built, { lod });
  const model = contentHashSync(glb);
  await ctx.disk.putBlob("recipe", recipeBytes, { mime: "application/json" });
  await ctx.disk.putBlob("model", glb, { mime: "model/gltf-binary" });
  out.assets.push({ hash: built.recipeHash, kind: "recipe" }, { hash: model, kind: "model" });
  return { recipe: built.recipeHash, model };
}

const same = (a: unknown, b: unknown) => canonicalJson((a ?? null) as never) === canonicalJson((b ?? null) as never);

/** Set `assets` / `material` of one entity when they differ (with `before` and the inverse). */
function setVisual(out: StepOutput, e: Entity, next: Visual): boolean {
  let changed = false;
  if (!same(e.assets, next.assets)) {
    out.changes.push({ op: "set", id: e.id, field: "assets", before: e.assets as never, value: next.assets as never } as Change);
    out.inverse.push({ op: "set", id: e.id, field: "assets", value: e.assets as never } as Change);
    changed = true;
  }
  if (next.material && !same(e.material, next.material)) {
    out.changes.push({ op: "set", id: e.id, field: "material", before: e.material as never, value: next.material as never } as Change);
    out.inverse.push({ op: "set", id: e.id, field: "material", value: e.material as never } as Change);
    changed = true;
  }
  return changed;
}

/** Library prefab instance: re-resolve with the theme; children by part key. */
async function rethemePrefab(ctx: ExecCtx, out: StepOutput, st: WorldState, root: Entity, theme: Theme): Promise<number> {
  const ref = root.assets.prefab!;
  if (!prefabTakesTheme(ref.id) && !recipeTakesTheme(ref.id)) return 0;
  if (ref.params["theme"] === theme) return 0;
  const params = { ...ref.params, theme };
  const tpl = ctx.prefabs.resolve(ref.id, params as never);
  if (!tpl) return 0;
  // The commit service also finds these through the prefab registry; storing them keeps the blobs on
  // the disk even if this process's registry cache drops them first.
  for (const h of [tpl.assets.model, tpl.assets.recipe]) {
    const b = h ? ctx.prefabs.blobFor(h) : undefined;
    if (h && b) {
      await ctx.disk.putBlob(b.kind, b.bytes);
      out.assets.push({ hash: h, kind: b.kind });
    }
  }
  let n = setVisual(out, root, { assets: tpl.assets, material: tpl.material }) ? 1 : 0;
  for (const c of tpl.children ?? []) {
    const child = st.entities[prefabChildId(root.id, c.key)];
    if (child && setVisual(out, child, { assets: c.assets ?? {}, material: c.material ?? child.material })) n++;
  }
  return n;
}

/** Generated structure: rebuild its recipe with the theme at the same root id / transform / terrain. */
async function rethemeStructure(ctx: ExecCtx, out: StepOutput, st: WorldState, root: Entity, theme: Theme): Promise<number> {
  const doc = await readRecipe(ctx, root.assets.recipe!);
  if (!doc || !recipeTakesTheme(doc.kind) || doc.params?.["theme"] === theme) return 0;
  let built: BuiltAsset;
  try {
    built = build({ ...doc, params: { ...(doc.params ?? {}), theme } } as never, {
      rootId: root.id,
      position: [...root.transform.position],
      rotation: [...root.transform.rotation],
      terrain: ctx.view.terrain.heightfield,
      lods: false,
    });
  } catch {
    return 0;
  }
  const { model } = await storeBuilt(ctx, out, built, 0);
  const byId = new Map(built.entities.map((e) => [e.id, e]));
  let n = 0;
  for (const id of [root.id, ...descendantsOf(st, root.id)]) {
    const e = st.entities[id];
    const b = byId.get(id);
    if (!e || !b) continue;
    const assets = id === root.id ? { ...b.assets, model: model as never } : b.assets;
    if (setVisual(out, e, { assets, material: b.material })) n++;
  }
  return n;
}

/** Scatter batch: rebuild the prototype recipe with the theme; the instance layout is untouched. */
async function rethemeBatch(ctx: ExecCtx, out: StepOutput, batch: Entity, theme: Theme): Promise<number> {
  const doc = batch.assets.recipe ? await readRecipe(ctx, batch.assets.recipe) : null;
  if (!doc || !recipeTakesTheme(doc.kind) || doc.params?.["theme"] === theme) return 0;
  let built: BuiltAsset;
  try {
    built = build({ ...doc, params: { ...(doc.params ?? {}), theme } } as never, { lods: true });
  } catch {
    return 0;
  }
  const { recipe, model } = await storeBuilt(ctx, out, built, 1);
  return setVisual(out, batch, { assets: { ...batch.assets, model: model as never, recipe: recipe as never }, material: batch.material }) ? 1 : 0;
}

export async function rethemeExec(a: ActArgsOf<"retheme">, ctx: ExecCtx): Promise<StepOutput> {
  const st = ctx.view.state;
  const theme = a.theme as Theme;
  const out = emptyOutput("retheme", `Turning the world ${theme === "scifi" ? "sci-fi" : theme}`, ctx.head.revision);
  const roots = a.target === "all" ? Object.values(st.entities).filter((e) => e.parent === null).map((e) => e.id) : ctx.view.resolveTargets(a.target, ctx.lastJob?.roots ?? []);
  let structures = 0;
  let entities = 0;
  let kept = 0;
  const touched: string[] = [];
  for (const id of roots) {
    const root = st.entities[id];
    if (!root) continue;
    let n = 0;
    if (root.assets.prefab) n = await rethemePrefab(ctx, out, st, root, theme);
    else if (root.assets.recipe) n = await rethemeStructure(ctx, out, st, root, theme);
    else {
      for (const cid of descendantsOf(st, id)) {
        const c = st.entities[cid];
        if (c?.assets.instancing) n += await rethemeBatch(ctx, out, c, theme);
      }
    }
    if (n > 0) {
      structures++;
      entities += n;
      touched.push(id);
    } else kept++;
  }
  if (a.environment) {
    const env = THEME_ENVIRONMENT[theme];
    const fields = [
      { field: "theme", value: theme },
      { field: "sky.zenithColour", value: env.zenith },
      { field: "sky.horizonColour", value: env.horizon },
      { field: "fog.colour", value: env.fog },
      { field: "waterColour", value: env.water },
    ].filter((f) => !same(f.field.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], st.environment), f.value));
    if (fields.length) {
      const checked = docChanges("environment", st, fields);
      out.changes.push(...checked.changes);
      // `theme` / `waterColour` are optional and env.set cannot remove a member (null is not a valid
      // value), so undo restores their meaning instead: absent theme = medieval, absent water colour =
      // the medieval water.
      const absent: Record<string, unknown> = { theme: "medieval", waterColour: THEME_ENVIRONMENT.medieval.water };
      out.inverse.push(...checked.inverse.map((c) => (c.op === "env.set" && c.value === null && c.field in absent ? ({ ...c, value: absent[c.field] } as Change) : c)));
    }
  }
  if (out.changes.length === 0) throw new ToolError("nothingToRetheme", `nothing here can change to the ${theme} theme (it may already be ${theme})`, { hint: "pick another theme, or build something first" });
  out.rootIds = touched;
  out.summary = `${structures} object${structures === 1 ? "" : "s"} (${entities} parts) rethemed to ${theme}; ${kept} kept as they are${a.environment ? "; sky, fog and water re-coloured" : ""}`;
  return out;
}
