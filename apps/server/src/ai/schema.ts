/**
 * Zod -> provider JSON Schema, plus a linter that enforces the PORTABLE strict subset
 * (the intersection of what Anthropic strict mode and OpenAI strict mode accept).
 *
 * Conversion deliberately uses each vendor's own SDK helper so we send exactly what that SDK
 * would send:
 *  - Anthropic: `zodOutputFormat()` from `@anthropic-ai/sdk/helpers/zod` (z.toJSONSchema with
 *    reused:'ref', then the SDK's transformJSONSchema: forces additionalProperties:false, drops
 *    unsupported constraints such as minimum/maxLength into the description, filters formats).
 *  - OpenAI: `zodTextFormat()` / `zodResponsesFunction()` from `openai/helpers/zod`
 *    (draft-7 + toStrictJsonSchema; THROWS on `.optional()` without `.nullable()`).
 *
 * Because constraints dropped by the Anthropic transform are no longer enforced by the grammar,
 * every adapter re-validates tool inputs and the final output with the original Zod schema.
 */
import type { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { zodResponsesFunction, zodTextFormat } from "openai/helpers/zod";

export type JsonSchema = Record<string, unknown>;

export function toAnthropicSchema(schema: z.ZodType): JsonSchema {
  return zodOutputFormat(schema).schema as JsonSchema;
}

export function toOpenAITextSchema(schema: z.ZodType, name: string): JsonSchema {
  return zodTextFormat(schema, name).schema as JsonSchema;
}

export function toOpenAIFunctionParameters(schema: z.ZodType, name: string): JsonSchema {
  return zodResponsesFunction({ name, parameters: schema }).parameters as JsonSchema;
}

// ---------------------------------------------------------------------------------------------
// Limits (sources: docs pages cited in docs/probes/ai.md)
// ---------------------------------------------------------------------------------------------

export const ANTHROPIC_LIMITS = {
  strictToolsPerRequest: 20,
  optionalParamsPerRequest: 24, // across all strict tools + output schema
  unionParamsPerRequest: 16, // anyOf or type arrays, across all strict schemas
  compileTimeoutSeconds: 180,
} as const;

export const OPENAI_LIMITS = {
  maxObjectProperties: 5000,
  maxNestingDepth: 10,
  maxEnumValues: 1000,
  maxCombinedNameChars: 120_000,
} as const;

/** String formats accepted by BOTH providers (Anthropic additionally accepts `uri`). */
export const PORTABLE_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"]);

/** Keywords neither provider (or only one) supports in strict mode. */
const FORBIDDEN_KEYWORDS = [
  "oneOf", // Anthropic: not supported (use anyOf); OpenAI: not in subset
  "not",
  "if",
  "then",
  "else",
  "allOf", // OpenAI: unsupported
  "dependentRequired",
  "dependentSchemas",
  "patternProperties",
  "prefixItems",
  "unevaluatedProperties",
] as const;

/** Constraints Anthropic's grammar does not enforce (SDK moves them to description). */
const ANTHROPIC_UNENFORCED = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems"] as const;

export interface SchemaStats {
  properties: number;
  optionalParams: number;
  unionParams: number;
  enumValues: number;
  maxDepth: number;
  nameChars: number;
}

export interface LintResult {
  errors: string[];
  warnings: string[];
  stats: SchemaStats;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | undefined {
  if (ref === "#") return root;
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  if (!m) return undefined;
  const defs = root[m[1]!];
  return isObj(defs) ? (defs[decodeURIComponent(m[2]!)] as JsonSchema | undefined) : undefined;
}

/**
 * Lint a provider-ready JSON schema against the portable strict subset.
 * Errors = would be rejected (or silently not enforced) by at least one provider.
 */
export function lintPortableSchema(root: JsonSchema, opts: { target: "anthropic" | "openai" }): LintResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const stats: SchemaStats = { properties: 0, optionalParams: 0, unionParams: 0, enumValues: 0, maxDepth: 0, nameChars: 0 };

  if (root["type"] !== "object") errors.push("root: must be type 'object'");
  if ("anyOf" in root) errors.push("root: must not be anyOf (OpenAI)");

  const visit = (node: unknown, path: string, depth: number, refStack: string[]): void => {
    if (!isObj(node)) return;
    stats.maxDepth = Math.max(stats.maxDepth, depth);

    if (typeof node["$ref"] === "string") {
      const ref = node["$ref"];
      if (refStack.includes(ref)) {
        errors.push(`${path}: recursive $ref ${ref} (Anthropic strict mode does not support recursive schemas)`);
        return;
      }
      const target = resolveRef(root, ref);
      if (!target) errors.push(`${path}: unresolvable or external $ref ${ref}`);
      else visit(target, `${path}->${ref}`, depth, [...refStack, ref]);
      return;
    }

    for (const k of FORBIDDEN_KEYWORDS) if (k in node) errors.push(`${path}: keyword '${k}' is not portable`);
    if (opts.target === "anthropic") {
      for (const k of ANTHROPIC_UNENFORCED) if (k in node) errors.push(`${path}: '${k}' survived the Anthropic transform`);
    } else {
      for (const k of ANTHROPIC_UNENFORCED) {
        if (k in node && !(k === "minimum" || k === "maximum")) {
          warnings.push(`${path}: '${k}' is enforced by OpenAI but NOT by Anthropic's grammar; rely on client-side Zod validation`);
        }
      }
    }
    if (typeof node["minItems"] === "number" && node["minItems"] > 1) {
      errors.push(`${path}: minItems > 1 is not supported by Anthropic`);
    }
    if (typeof node["format"] === "string" && !PORTABLE_FORMATS.has(node["format"])) {
      errors.push(`${path}: format '${node["format"]}' is not in the portable set`);
    }
    if (typeof node["pattern"] === "string") {
      warnings.push(`${path}: 'pattern' only works for simple regexes (no lookaround/backrefs/\\b) on Anthropic`);
    }
    if (Array.isArray(node["enum"])) {
      stats.enumValues += node["enum"].length;
      for (const v of node["enum"]) {
        if (typeof v === "string") stats.nameChars += v.length;
        if (isObj(v) || Array.isArray(v)) errors.push(`${path}: complex values inside enum are not supported`);
      }
    }
    const isUnion = Array.isArray(node["anyOf"]) || Array.isArray(node["type"]);
    if (isUnion && depth > 0) stats.unionParams += 1;

    const type = node["type"];
    if (type === "object" || (Array.isArray(type) && type.includes("object"))) {
      if (node["additionalProperties"] !== false) errors.push(`${path}: object must set additionalProperties:false`);
      const props = isObj(node["properties"]) ? node["properties"] : {};
      const required = Array.isArray(node["required"]) ? (node["required"] as string[]) : [];
      for (const key of Object.keys(props)) {
        stats.properties += 1;
        stats.nameChars += key.length;
        if (!required.includes(key)) {
          stats.optionalParams += 1;
          errors.push(`${path}.${key}: not in 'required' (OpenAI strict requires every property; model optional as nullable)`);
        }
        visit(props[key], `${path}.${key}`, depth + 1, refStack);
      }
      if (Object.keys(props).length === 0) warnings.push(`${path}: object with no properties can only ever be {} (use an array of {key,value})`);
    }
    if (node["items"] !== undefined) visit(node["items"], `${path}[]`, depth + 1, refStack);
    if (Array.isArray(node["anyOf"])) node["anyOf"].forEach((v, i) => visit(v, `${path}|${i}`, depth, refStack));
  };

  visit(root, "$", 0, []);
  for (const defsKey of ["$defs", "definitions"]) {
    const defs = root[defsKey];
    if (isObj(defs)) for (const name of Object.keys(defs)) stats.nameChars += name.length;
  }
  if (stats.maxDepth > OPENAI_LIMITS.maxNestingDepth) errors.push(`nesting depth ${stats.maxDepth} > ${OPENAI_LIMITS.maxNestingDepth} (OpenAI)`);
  if (stats.enumValues > OPENAI_LIMITS.maxEnumValues) errors.push(`enum values ${stats.enumValues} > ${OPENAI_LIMITS.maxEnumValues} (OpenAI)`);
  if (stats.properties > OPENAI_LIMITS.maxObjectProperties) errors.push(`properties ${stats.properties} > ${OPENAI_LIMITS.maxObjectProperties} (OpenAI)`);
  return { errors, warnings, stats };
}

/**
 * Anthropic's per-REQUEST complexity budget is summed across every strict tool and the
 * output schema. Check it before sending (a violation is a 400, not a degraded result).
 */
export function checkAnthropicRequestBudget(strictToolSchemas: JsonSchema[], outputSchema: JsonSchema | null): string[] {
  const all = [...strictToolSchemas, ...(outputSchema ? [outputSchema] : [])];
  const totals = all.map((s) => lintPortableSchema(s, { target: "anthropic" }).stats);
  const optional = totals.reduce((n, s) => n + s.optionalParams, 0);
  const unions = totals.reduce((n, s) => n + s.unionParams, 0);
  const problems: string[] = [];
  if (strictToolSchemas.length > ANTHROPIC_LIMITS.strictToolsPerRequest) {
    problems.push(`${strictToolSchemas.length} strict tools > ${ANTHROPIC_LIMITS.strictToolsPerRequest}`);
  }
  if (optional > ANTHROPIC_LIMITS.optionalParamsPerRequest) problems.push(`${optional} optional params > ${ANTHROPIC_LIMITS.optionalParamsPerRequest}`);
  if (unions > ANTHROPIC_LIMITS.unionParamsPerRequest) problems.push(`${unions} union-typed params > ${ANTHROPIC_LIMITS.unionParamsPerRequest}`);
  return problems;
}
