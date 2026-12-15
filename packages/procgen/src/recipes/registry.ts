/**
 * Recipe registry and the `build(recipe)` entry point. A recipe is compact JSON:
 * `{ kind, version, seed, params }`; params are validated (strict, with defaults) by the kind's
 * versioned Zod schema, so the same recipe always normalises and builds to the same bytes.
 */
import { z } from "zod";
import { RecipeValidationError, UnknownRecipeError } from "../errors.js";
import { assemble } from "./assemble.js";
import type { RecipeDefinition } from "./define.js";
import type { BuildContext, BuiltAsset } from "./types.js";
import { bridgeRecipe, castleRecipe, gateRecipe, towerRecipe, wallRecipe } from "./castle.js";
import { houseRecipe, villagePropRecipe, villageRecipe } from "./village.js";
import { plantRecipe, rockRecipe, scatterRecipe } from "./vegetation.js";
import { pathRecipe, raceTrackRecipe } from "./track.js";
import { obstacleRecipe, farmRecipe, rideRecipe, spawnPadRecipe, questPropRecipe } from "./play.js";
import { LIBRARY_RECIPES } from "../library/recipes.js";
import { shapesRecipe } from "./shapes.js";
import { decorRecipe } from "./decor.js";
import { waterfallRecipe } from "./water.js";
import { floatingIslandRecipe } from "./island.js";

export const RECIPE_DEFINITIONS: readonly RecipeDefinition[] = [
  castleRecipe,
  towerRecipe,
  gateRecipe,
  wallRecipe,
  bridgeRecipe,
  houseRecipe,
  villagePropRecipe,
  villageRecipe,
  plantRecipe,
  rockRecipe,
  scatterRecipe,
  pathRecipe,
  raceTrackRecipe,
  obstacleRecipe,
  farmRecipe,
  rideRecipe,
  floatingIslandRecipe,
  spawnPadRecipe,
  questPropRecipe,
  shapesRecipe,
  decorRecipe,
  waterfallRecipe,
  ...LIBRARY_RECIPES,
] as unknown as RecipeDefinition[];

const BY_KIND = new Map<string, RecipeDefinition>(RECIPE_DEFINITIONS.map((d) => [d.kind, d]));

export const RECIPE_KINDS = RECIPE_DEFINITIONS.map((d) => d.kind);

export function getRecipeDefinition(kind: string): RecipeDefinition | undefined {
  return BY_KIND.get(kind);
}

export function listRecipes(): { kind: string; version: number; title: string; description: string; tags: readonly string[]; examples: string[] }[] {
  return RECIPE_DEFINITIONS.map((d) => ({ kind: d.kind, version: d.version, title: d.title, description: d.description, tags: d.tags, examples: Object.keys(d.examples) }));
}

/** What agents compose. `version` defaults to the kind's current version, `seed` to 1. */
export const RecipeInput = z.strictObject({
  kind: z.string().min(1).max(64),
  version: z.number().int().min(1).optional(),
  seed: z.number().int().min(0).max(0xffffffff).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type RecipeInput = z.input<typeof RecipeInput>;

export interface NormalisedRecipe {
  kind: string;
  version: number;
  seed: number;
  params: Record<string, unknown>;
}

export function normaliseRecipe(input: RecipeInput): NormalisedRecipe {
  const env = RecipeInput.safeParse(input);
  if (!env.success) throw new RecipeValidationError(String((input as { kind?: unknown })?.kind ?? "?"), env.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  const def = BY_KIND.get(env.data.kind);
  if (!def) throw new UnknownRecipeError(env.data.kind);
  if (env.data.version !== undefined && env.data.version !== def.version) {
    throw new RecipeValidationError(def.kind, [{ path: "version", message: `unsupported version ${env.data.version} (current ${def.version})` }]);
  }
  const p = def.params.safeParse(env.data.params ?? {});
  if (!p.success) throw new RecipeValidationError(def.kind, p.error.issues.map((i) => ({ path: ["params", ...i.path].join("."), message: i.message })));
  return { kind: def.kind, version: def.version, seed: env.data.seed ?? 1, params: stripUndefined(p.data as Record<string, unknown>) };
}

function stripUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(o)) as Record<string, unknown>;
}

/** Build a recipe into an editable part tree with meshes, LODs, stats. Throws typed errors. */
export function build(input: RecipeInput, ctx: BuildContext = {}): BuiltAsset {
  const r = normaliseRecipe(input);
  const def = BY_KIND.get(r.kind)!;
  const params = def.params.parse(r.params);
  const spec = def.build(params, r.seed, ctx);
  return assemble(r, spec, ctx, def.budgetClass);
}

/** JSON Schema per recipe kind (for agent tool definitions). */
export function recipeJsonSchemas(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of RECIPE_DEFINITIONS) {
    out[d.kind] = {
      type: "object",
      description: d.description,
      properties: {
        kind: { const: d.kind },
        version: { const: d.version },
        seed: { type: "integer", minimum: 0, maximum: 0xffffffff },
        params: z.toJSONSchema(d.params, { io: "input", unrepresentable: "any" }),
      },
      required: ["kind"],
      additionalProperties: false,
    };
  }
  return out;
}
