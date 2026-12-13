/**
 * Strict tool forms of the template library and the rules vocabulary, for LLM agents (the server
 * orchestrator's `attachBehaviour` / `setRules`). They follow the portable strict-schema rules of
 * docs/probes/ai.md exactly: root object, additionalProperties:false on every object, every property
 * required, no optional / nullable members (0 union slots), no records (template parameters are
 * `[{ name, valueJson }]`), no recursion, no oneOf / allOf / not, no maxItems, minItems 0 / 1 only.
 *
 * The custom-document form is {@link toolFormSchema} (flat node list); this module adds:
 *  - {@link templateToolSchema}: `{ template, target, args }` -> one `expandTemplate` call,
 *  - {@link rulesToolSchema}: `{ changes: [{ field, valueJson }] }` -> `rules.set` changes,
 * plus the prompt catalogue text and the argument decoding shared by every caller.
 */
import { RULES_PATHS } from "@buildparty/protocol";
import { z } from "zod";
import { BUILTIN_NAMES } from "./builtins.js";
import { type Diagnostic, diag } from "./errors.js";
import { TEMPLATE_IDS, TEMPLATE_PARAMS, type TemplateId } from "./templates.js";

/**
 * The template parameter that `target` fills (the entity / entities the template is attached to).
 * `many` = the parameter takes a list of entity ids.
 */
export const TEMPLATE_TARGET_PARAM: Readonly<Record<TemplateId, { param: string; many: boolean }>> = {
  drawbridge: { param: "bridge", many: false },
  patrolCircle: { param: "entity", many: false },
  friendlyMount: { param: "entity", many: false },
  grantFlight: { param: "entity", many: false },
  treasureHunt: { param: "chests", many: true },
  frozenLake: { param: "entity", many: false },
  race: { param: "track", many: false },
  obstacleCourse: { param: "checkpoints", many: true },
  farm: { param: "plots", many: true },
  amusementRide: { param: "ride", many: false },
  npcQuest: { param: "npc", many: false },
  teamCapture: { param: "zone", many: false },
};

/** One-line purpose per template (prompt catalogue). */
export const TEMPLATE_PURPOSE: Readonly<Record<TemplateId, string>> = {
  drawbridge: "hinged drawbridge that raises / lowers on interact; raiseTag makes it raise by itself while a tagged creature (e.g. dragon) is near",
  patrolCircle: "creature / NPC flies or walks in a circle (centre may be a place ref such as tag:castle)",
  friendlyMount: "friendly rideable creature or vehicle (interact to mount / dismount)",
  grantFlight: "a shrine / lever that toggles flight for everyone",
  treasureHunt: "chests give coins when opened; first to winCount chests wins (sets the game rules)",
  frozenLake: "snow + frozen lake overlay controlled by an entity (interact thaws / refreezes)",
  race: "race on a procedural race-track: grid start, ordered checkpoints, laps (sets the game rules)",
  obstacleCourse: "ordered checkpoints, finish, hazards respawn players (sets the game rules)",
  farm: "plant / grow / harvest crop plots for points (sets the game rules)",
  amusementRide: "carousel / ferris wheel that carries riders",
  npcQuest: "NPC asks for an item and rewards the player",
  teamCapture: "two teams score by standing in a zone (sets the game rules)",
};

const Arg = z.strictObject({
  name: z.string().describe("template parameter name"),
  valueJson: z.string().describe('parameter value as JSON: 25, true, "dragon", [0,12,0], or a reference string such as "tag:castle" / "entity:<id>" / "step:<stepId>"'),
});

/** Strict input of one template application. */
export function templateToolSchema() {
  return z.strictObject({
    template: z.enum(TEMPLATE_IDS),
    target: z.string().describe('entity reference the template applies to (selected, selected:left, entity:<id>, tag:<tag>, step:<stepId>, lastJob), or "" when the template finds its entities by tag'),
    args: z.array(Arg).describe("other template parameters; [] for the defaults"),
  });
}
export type TemplateToolInput = z.infer<ReturnType<typeof templateToolSchema>>;

/** Settable `rules.set` fields (fixed paths; `schemaVersion` excluded). */
export function rulesFields(): [string, ...string[]] {
  return Object.keys(RULES_PATHS).filter((k) => k !== "schemaVersion").sort() as [string, ...string[]];
}

/** Strict input of a game-rules edit. */
export function rulesToolSchema() {
  return z.strictObject({
    changes: z
      .array(
        z.strictObject({
          field: z.enum(rulesFields()),
          valueJson: z.string().describe('new value as JSON, e.g. true, "race", {"kind":"firstToScore","score":500}, null'),
        }),
      )
      .min(1),
  });
}
export type RulesToolInput = z.infer<ReturnType<typeof rulesToolSchema>>;

/** Decode `[{ name, valueJson }]` into a parameter object; invalid JSON becomes a diagnostic. */
export function decodeToolArgs(args: readonly { name: string; valueJson: string }[], path = "args"): { ok: true; params: Record<string, unknown> } | { ok: false; diagnostics: Diagnostic[] } {
  const params: Record<string, unknown> = {};
  const ds: Diagnostic[] = [];
  args.forEach((a, i) => {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(a.name)) {
      ds.push(diag("schema", `${path}[${i}].name`, `invalid parameter name "${a.name.slice(0, 40)}"`));
      return;
    }
    try {
      params[a.name] = JSON.parse(a.valueJson);
    } catch {
      // A bare word is almost always a string the model forgot to quote.
      if (/^[A-Za-z][A-Za-z0-9 _:#.-]{0,120}$/.test(a.valueJson.trim())) params[a.name] = a.valueJson.trim();
      else ds.push(diag("schema", `${path}[${i}].valueJson`, `invalid JSON for ${a.name}: ${a.valueJson.slice(0, 60)}`, 'quote strings: "\\"dragon\\""'));
    }
  });
  return ds.length ? { ok: false, diagnostics: ds } : { ok: true, params };
}

/** Parameter names a template understands (from {@link TEMPLATE_PARAMS}). */
export function templateParamNames(id: TemplateId): string[] {
  const names = new Set<string>();
  for (const line of TEMPLATE_PARAMS[id]) for (const m of line.split(/\s*\|\s*/)) {
    const n = /^([A-Za-z][A-Za-z0-9]*)\s*:/.exec(m.trim());
    if (n) names.add(n[1]!);
  }
  return [...names];
}

/** Unknown parameter names are a diagnostic (typos would otherwise silently fall back to defaults). */
export function checkTemplateParams(id: TemplateId, params: Record<string, unknown>): Diagnostic[] {
  const known = new Set(templateParamNames(id));
  return Object.keys(params)
    .filter((k) => !known.has(k))
    .map((k) => diag("schema", `args.${k}`, `template ${id} has no parameter "${k}"`, `parameters: ${[...known].join(", ")}`));
}

/** Compact catalogue of templates + built-in hooks for prompts (stable text: safe in a cached system prompt). */
export function templateCatalogueText(): string {
  const lines = TEMPLATE_IDS.map((id) => {
    const t = TEMPLATE_TARGET_PARAM[id];
    return `- ${id}: ${TEMPLATE_PURPOSE[id]}. target -> ${t.param}${t.many ? " (all matched entities)" : ""}. Params: ${TEMPLATE_PARAMS[id].join("; ")}`;
  });
  return [...lines, `Built-in hooks (attach by kind, no document): ${BUILTIN_NAMES.join(", ")}.`].join("\n");
}
