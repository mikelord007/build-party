import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BuildPlan, buildTools, sampleWorld } from "../src/plan-schema.ts";
import {
  checkAnthropicRequestBudget,
  lintPortableSchema,
  toAnthropicSchema,
  toOpenAIFunctionParameters,
  toOpenAITextSchema,
} from "../src/schema.ts";

const tools = buildTools(sampleWorld());

describe("Zod -> provider JSON Schema", () => {
  it("BuildPlan and all 5 tools pass the portable lint for both providers", () => {
    const schemas = [
      { name: "build_plan", s: BuildPlan as z.ZodType },
      ...tools.map((t) => ({ name: t.name, s: t.input as z.ZodType })),
    ];
    for (const { name, s } of schemas) {
      const a = lintPortableSchema(toAnthropicSchema(s), { target: "anthropic" });
      const o = lintPortableSchema(name === "build_plan" ? toOpenAITextSchema(s, name) : toOpenAIFunctionParameters(s, name), { target: "openai" });
      expect(a.errors, `${name} anthropic`).toEqual([]);
      expect(o.errors, `${name} openai`).toEqual([]);
    }
  });

  it("whole request stays inside Anthropic's per-request complexity limits", () => {
    const toolSchemas = tools.map((t) => toAnthropicSchema(t.input));
    const out = toAnthropicSchema(BuildPlan);
    expect(checkAnthropicRequestBudget(toolSchemas, out)).toEqual([]);
    expect(lintPortableSchema(out, { target: "anthropic" }).stats).toMatchObject({ optionalParams: 0, unionParams: 3 });
  });

  it("Anthropic transform: additionalProperties:false everywhere, numeric bounds moved into description", () => {
    const s = toAnthropicSchema(z.object({ limit: z.number().int().min(1).max(50), tag: z.string().min(2) }));
    expect(s["additionalProperties"]).toBe(false);
    const props = s["properties"] as Record<string, Record<string, unknown>>;
    expect(props["limit"]!["maximum"]).toBeUndefined();
    expect(String(props["limit"]!["description"])).toContain("maximum: 50");
    expect(String(props["tag"]!["description"])).toContain("minLength: 2");
  });

  it("nullable is the portable 'optional': OpenAI converter throws on .optional()", () => {
    const optional = z.object({ q: z.string().optional() });
    expect(() => toOpenAITextSchema(optional, "x")).toThrow(/optional\(\)/);
    // Anthropic accepts optional but it counts toward the 24-optional budget; our lint flags it.
    const a = lintPortableSchema(toAnthropicSchema(optional), { target: "anthropic" });
    expect(a.errors.join()).toMatch(/not in 'required'/);
    const nullable = z.object({ q: z.string().nullable() });
    expect(lintPortableSchema(toOpenAITextSchema(nullable, "x"), { target: "openai" }).errors).toEqual([]);
  });

  it("records/maps are not portable: they become an object with no properties (always {})", () => {
    const a = lintPortableSchema(toAnthropicSchema(z.object({ args: z.record(z.string(), z.string()) })), { target: "anthropic" });
    expect(a.warnings.join()).toMatch(/can only ever be \{\}/);
  });

  it("flags recursion, oneOf, minItems>1 and unsupported formats", () => {
    const recursive = { type: "object", additionalProperties: false, required: ["n"], properties: { n: { $ref: "#" } } };
    expect(lintPortableSchema(recursive, { target: "anthropic" }).errors.join()).toMatch(/recursive/);
    const bad = {
      type: "object",
      additionalProperties: false,
      required: ["a", "b", "c"],
      properties: { a: { oneOf: [{ type: "string" }, { type: "number" }] }, b: { type: "array", items: { type: "string" }, minItems: 2 }, c: { type: "string", format: "uri-reference" } },
    };
    const errs = lintPortableSchema(bad, { target: "openai" }).errors.join("\n");
    expect(errs).toMatch(/oneOf/);
    expect(errs).toMatch(/minItems > 1/);
    expect(errs).toMatch(/format 'uri-reference'/);
  });

  it("per-request budget catches > 16 union params summed across schemas", () => {
    const many = z.object(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, z.string().nullable()])));
    const s = toAnthropicSchema(many);
    expect(checkAnthropicRequestBudget([s], s).join()).toMatch(/18 union-typed params > 16/);
  });
});
