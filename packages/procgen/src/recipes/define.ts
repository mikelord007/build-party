/** Recipe definition contract. Each kind: versioned Zod params (with defaults) + a part-tree builder. */
import { z } from "zod";
import type { BudgetClass } from "./assemble.js";
import type { AssetSpec, BuildContext } from "./types.js";

export interface RecipeDefinition<S extends z.ZodType = z.ZodType> {
  kind: string;
  version: number;
  title: string;
  description: string;
  /** Search tags for agents / the library. */
  tags: readonly string[];
  budgetClass: BudgetClass;
  params: S;
  build(params: z.output<S>, seed: number, ctx: BuildContext): AssetSpec;
  /** Named example parameter sets (contact sheet, tests, agent few-shot). */
  examples: Readonly<Record<string, z.input<S>>>;
}

export function defineRecipe<S extends z.ZodType>(d: RecipeDefinition<S>): RecipeDefinition<S> {
  return d;
}

export const Seed = z.number().int().min(0).max(0xffffffff);
export const Scale = z.number().min(0.25).max(4);
export const HexColour = z.string().regex(/^#[0-9A-Fa-f]{6}$/).toUpperCase();
export const GroundPoint = z.tuple([z.number().min(-1024).max(1024), z.number().min(-1024).max(1024)]);
