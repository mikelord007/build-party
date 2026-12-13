import { RECIPE_DEFINITIONS } from "../src/recipes/registry.js";

/** Every (kind, example name, params) pair across the registry. */
export function allExamples(): { kind: string; name: string; params: Record<string, unknown> }[] {
  const out: { kind: string; name: string; params: Record<string, unknown> }[] = [];
  for (const d of RECIPE_DEFINITIONS) for (const [name, params] of Object.entries(d.examples)) out.push({ kind: d.kind, name, params: params as Record<string, unknown> });
  return out;
}
