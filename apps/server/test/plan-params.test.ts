/**
 * Planned recipe params accept the array form the model writes (live: every planned "path" piece
 * was pruned with `params.points: expected string, received array`), plus a JSON-array string.
 */
import { describe, expect, it } from "vitest";
import { getRecipeDefinition } from "@buildparty/procgen";
import { parseActArgs } from "../src/orchestrator/plan.js";
import { generatedModelName } from "../src/orchestrator/tools.js";

describe("generated model names", () => {
  it("uses the planner's name, then the fallback's, then the prompt's head", () => {
    expect(parseActArgs("generateModel", JSON.stringify({ prompt: "a red fire hydrant", name: "Fire hydrant", place: { at: "hit" } })).ok).toBe(true);
    expect(generatedModelName({ prompt: "a red fire hydrant", name: "Fire hydrant" })).toBe("Fire hydrant");
    expect(generatedModelName({ prompt: "x", fallback: { name: "Hydrant" } })).toBe("Hydrant");
    expect(generatedModelName({ prompt: "a bright red fire hydrant, low poly, game asset" })).toBe("Bright red fire hydrant");
    expect(generatedModelName({ prompt: "A dragon statue with golden wings" })).toBe("Dragon statue");
    expect(generatedModelName({ prompt: "   " })).toBe("Model");
  });
});

const pathArgs = (points: unknown) => JSON.stringify({ kind: "path", params: { points, width: 3 }, place: { at: "landmark:spawn" } });
const recipeOk = (kind: string, params: unknown) => (getRecipeDefinition(kind)!.params as { safeParse(v: unknown): { success: boolean } }).safeParse(params).success;

describe("generateStructure params with point lists", () => {
  it("accepts path points as an array of [x, z] and the recipe takes them", () => {
    const r = parseActArgs("generateStructure", pathArgs([[-10, 0], [0, 6], [12, 2]]));
    expect(r.ok).toBe(true);
    const params = (r as { value: { params: Record<string, unknown> } }).value.params;
    expect(params.points).toEqual([[-10, 0], [0, 6], [12, 2]]);
    expect(recipeOk("path", params)).toBe(true);
  });

  it("parses a JSON-array string into the same array", () => {
    const r = parseActArgs("generateStructure", pathArgs("[[-10,0],[0,6],[12,2]]"));
    expect(r.ok).toBe(true);
    const params = (r as { value: { params: Record<string, unknown> } }).value.params;
    expect(params.points).toEqual([[-10, 0], [0, 6], [12, 2]]);
    expect(recipeOk("path", params)).toBe(true);
  });

  it("other list params (race-track / village points, farm crops) pass plan validation", () => {
    const pts = [[-20, 0], [0, 20], [20, 0], [0, -20]];
    for (const [kind, params] of [["race-track", { points: pts }], ["village", { points: [[0, 0], [10, 4]] }], ["farm", { crops: ["wheat", "corn"] }]] as const) {
      const r = parseActArgs("generateStructure", JSON.stringify({ kind, params, place: { at: "landmark:spawn" } }));
      expect(r.ok, kind).toBe(true);
      expect(recipeOk(kind, (r as { value: { params: unknown } }).value.params), kind).toBe(true);
    }
  });

  it("plain strings stay strings and nested objects are still rejected", () => {
    const ok = parseActArgs("generateStructure", JSON.stringify({ kind: "path", params: { surface: "cobble" }, place: { at: "hit" } }));
    expect(ok.ok && (ok.value as { params: { surface: string } }).params.surface).toBe("cobble");
    expect(parseActArgs("generateStructure", JSON.stringify({ kind: "path", params: { points: { a: 1 } }, place: { at: "hit" } })).ok).toBe(false);
  });
});
