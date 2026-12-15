/**
 * Structured outputs of agent turns (portable strict subset: every property required, optional =
 * nullable, no records/tuples/oneOf) and the typed argument schemas of the act tools that plan steps
 * call. Step arguments travel as a JSON string (`argsJson`) so the provider-side schema stays small
 * (Anthropic: <= 16 union-typed params per request); they are validated here with Zod before any
 * step runs, and invalid arguments are a machine-readable error the repair turn sees.
 */
import { TEMPLATE_IDS, templateCatalogueText, vocabularyText } from "@buildparty/game-sdk";
import { DECOR_BIOMES, DECOR_SPECIES, DECOR_ZONES, DecorSpeciesSchema, SHAPE_KINDS, SHAPE_MATERIALS, SHAPES_LIMITS, ShapePart, ShapesParams } from "@buildparty/procgen";
import { WORLD_THEMES } from "@buildparty/protocol";
import { z } from "zod";

export const ACT_TOOLS = [
  "generateStructure",
  "scatterInstances",
  "composePrefab",
  "composeShapes",
  "placePrefab",
  "generateModel",
  "optimiseModel",
  "editEntities",
  "attachBehaviour",
  "setRules",
  "setEnvironment",
  "undoLastJob",
  "simulate",
  "renderPreview",
  "proposeChanges",
  "requestAlternatives",
  "retheme",
  "decorate",
] as const;
export type ActTool = (typeof ACT_TOOLS)[number];

export const STEP_ID_RE = /^[a-z][a-z0-9-]{0,23}$/;

export const PlanStep = z.strictObject({
  id: z.string().regex(STEP_ID_RE).describe("short unique step id, e.g. castle, forest, check-entrance"),
  tool: z.enum(ACT_TOOLS),
  label: z.string().min(1).max(120).describe("concrete user-facing progress label, e.g. 'Placing 24 pine trees around the castle'"),
  argsJson: z.string().max(8000).describe("JSON object with the tool's arguments (see the act tool reference in the instructions)"),
  dependsOn: z.array(z.string()).describe("ids of steps that must finish first"),
  waitFor: z.string().max(64).nullable().describe("tag of an entity another job is still building that this step needs (e.g. 'castle'), else null"),
});
export type PlanStep = z.infer<typeof PlanStep>;

export const CostCategory = z.enum(["free", "cheap", "standard", "expensive"]);

export const Plan = z.strictObject({
  reply: z.string().max(400).describe("one or two short sentences for the player: what you will do, or the clarifying question"),
  intent: z.enum(["build", "edit", "delete", "undo", "rules", "environment", "mixed", "clarify"]),
  costCategory: CostCategory,
  clarification: z.string().max(300).nullable().describe("ONE question when the request is genuinely ambiguous; steps must then be empty"),
  affectedEntityIds: z.array(z.string()).describe("existing entity ids this plan changes or deletes"),
  produces: z.array(z.string()).describe("lowercase tags of things this plan creates, e.g. ['castle']"),
  steps: z.array(PlanStep),
  successConditions: z.array(z.string().max(200)).describe("testable conditions, each covered by a simulate step or a placement check"),
  preview: z.boolean().describe("true when the player should confirm before it becomes real (destructive, large terrain change, expensive)"),
});
export type Plan = z.infer<typeof Plan>;

export const REPAIR_ACTIONS = ["retry", "skip", "abort"] as const;

export const Repair = z.strictObject({
  action: z.enum(REPAIR_ACTIONS),
  stepId: z.string().describe("the step to re-run with new arguments (its dependents re-run too)"),
  argsJson: z.string().max(8000).describe("new JSON arguments for that step (validated with the same act-tool schema as plan steps)"),
  reason: z.string().max(300).describe("short user-facing explanation of the fix"),
});
export type Repair = z.infer<typeof Repair>;

/**
 * The repair turn's output schema for one plan: like {@link Repair}, but `stepId` is an enum of the
 * plan's own step ids (the same strictness the planning call gets from `tool: z.enum(ACT_TOOLS)`).
 * The new `argsJson` is validated with the SAME act-tool schemas ({@link parseActArgs}) as plan steps,
 * and the turn can dry-run it with the strict `checkStepArgs` read tool before answering.
 */
export function repairSchemaFor(plan: { steps: ReadonlyArray<{ id: string }> }): z.ZodType<Repair> {
  const ids = [...new Set(plan.steps.map((s) => s.id))];
  if (ids.length === 0) return Repair;
  return z.strictObject({
    action: z.enum(REPAIR_ACTIONS),
    stepId: z.enum(ids as [string, ...string[]]).describe("the step to re-run with new arguments (its dependents re-run too)"),
    argsJson: z.string().max(8000).describe("new JSON arguments for that step (validated with the same act-tool schema as plan steps; dry-run with checkStepArgs)"),
    reason: z.string().max(300).describe("short user-facing explanation of the fix"),
  }) as unknown as z.ZodType<Repair>;
}

// ---------------------------------------------------------------------------------------------
// Act tool arguments (validated server-side; documented to the model in the system prompt)
// ---------------------------------------------------------------------------------------------

/**
 * Place references: `hit` (the frozen point the player aimed at), `selection` (centre of the
 * selected objects), `player`, `landmark:<hilltop|lakeCentre|villageSite|spawn|forest0..|beach0..>`,
 * `entity:<id>` / `entity:<id>#<anchor>`, `tag:<tag>` / `tag:<tag>#<anchor>` (first world entity
 * carrying the tag), `step:<stepId>` / `step:<stepId>#<anchor>` (output of an earlier step), `xz:<x>,<z>`.
 */
export const PlaceRef = z.string().min(1).max(120);
const Num = z.number().finite();
const ParamScalar = z.union([z.string().max(256), z.number(), z.boolean()]);
/** A JSON-array string ("[[0,0],[12,4]]") is parsed to the array the recipe expects; other strings stay strings. */
const jsonArrayString = (v: unknown): unknown => {
  if (typeof v !== "string" || !v.trim().startsWith("[")) return v;
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? parsed : v;
  } catch {
    return v;
  }
};
/**
 * Recipe / prefab / behaviour params: scalars, or small arrays (path / race-track / village
 * `points` as [[x,z],...], farm `crops` as ["wheat",...]). The model writes arrays naturally; the
 * recipe's own schema still validates shape and ranges.
 */
const ParamValue = z.preprocess(jsonArrayString, z.union([ParamScalar, z.array(z.union([ParamScalar, z.array(z.number()).max(4)])).max(64)]));
const Params = z.record(z.string().max(40), ParamValue).default({});
/** Behaviour params stay scalar (behaviour compilers take string | number | boolean). */
const ScalarParams = z.record(z.string().max(40), ParamScalar).default({});

/** Allowed `place.relation` values (single source: act-tool schema, prompt reference, error messages). */
export const PLACE_RELATIONS = ["behind", "inFrontOf", "leftOf", "rightOf", "near"] as const;
export type PlaceRelation = (typeof PLACE_RELATIONS)[number];

export const Placement = z.strictObject({
  at: PlaceRef,
  relation: z.enum(PLACE_RELATIONS).optional(),
  distance: z.number().min(0).max(500).optional(),
  faceToward: PlaceRef.optional(),
  yawDeg: Num.optional(),
});
export type Placement = z.infer<typeof Placement>;

/**
 * Target references for edits: `selected` (all selected), `selected:left` / `selected:right` /
 * `selected:nearest` / `selected:<n>` (1-based, as listed), `entity:<id>`, `tag:<tag>`,
 * `lastJob` (roots the player's previous applied job created), `step:<stepId>`.
 */
export const TargetRef = z.string().min(1).max(120);

const TemplateArg = z.strictObject({ name: z.string().min(1).max(40), valueJson: z.string().max(4000) });

export const ActArgs = {
  generateStructure: z.strictObject({
    kind: z.string().min(1).max(64),
    params: Params,
    seed: z.number().int().min(0).max(2 ** 31).optional(),
    place: Placement,
    name: z.string().trim().min(1).max(80).optional(),
    levelGround: z.boolean().default(true),
  }),
  scatterInstances: z.strictObject({
    prototypes: z.array(z.strictObject({ kind: z.string().min(1).max(64), params: Params, weight: z.number().positive().max(100).default(1) })).min(1).max(4),
    around: PlaceRef,
    radius: z.number().positive().max(400),
    innerRadius: z.number().min(0).max(400).default(0),
    count: z.number().int().min(1).max(5000),
    minSpacing: z.number().min(0.3).max(50).default(3),
    keepEntrancesClear: z.boolean().default(true),
    corridorWidth: z.number().positive().max(30).default(3),
    name: z.string().trim().min(1).max(80).default("Scatter"),
  }),
  composePrefab: z.strictObject({
    name: z.string().trim().min(1).max(80),
    parts: z
      .array(
        z.strictObject({
          key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/),
          prefab: z.string().min(1).max(64).optional(),
          kind: z.string().min(1).max(64).optional(),
          params: Params,
          offset: z.strictObject({ x: Num, y: Num.default(0), z: Num }).default({ x: 0, y: 0, z: 0 }),
          yawDeg: Num.default(0),
        }),
      )
      .min(1)
      .max(16),
    gaps: z.array(z.strictObject({ a: z.string(), b: z.string(), minGap: z.number().min(0).max(100) })).max(16).default([]),
    place: Placement,
  }),
  // Arbitrary objects modelled from primitives (procgen recipe `shapes`). The parts ride inside
  // argsJson (not the provider's strict grammar) and are validated here, extents included.
  composeShapes: z
    .strictObject({
      name: z.string().trim().min(1).max(80),
      parts: z.array(ShapePart).min(1).max(SHAPES_LIMITS.maxParts),
      scale: z.number().min(0.1).max(10).default(1),
      place: Placement,
    })
    .superRefine((a, ctx) => {
      const r = ShapesParams.safeParse({ name: a.name, parts: a.parts, scale: a.scale });
      if (!r.success) for (const i of r.error.issues) ctx.addIssue({ code: "custom", path: i.path, message: i.message });
    }),
  placePrefab: z.strictObject({
    prefab: z.string().min(1).max(64),
    params: Params,
    place: Placement,
    count: z.number().int().min(1).max(24).default(1),
    spacing: z.number().min(0.5).max(100).default(4),
    name: z.string().trim().min(1).max(80).optional(),
    /** One placement per instance (spread out, e.g. chests hidden around the island); overrides count/spacing. */
    places: z.array(Placement).min(1).max(24).optional(),
  }),
  generateModel: z.strictObject({
    prompt: z.string().min(1).max(600),
    /** Object name shown in the world ("Fire hydrant"); defaults to the fallback's name or the prompt's head noun phrase. */
    name: z.string().trim().min(1).max(80).optional(),
    targetHeight: z.number().min(0.1).max(100).default(2),
    rideable: z.boolean().default(false),
    place: Placement,
    /** Image-to-3D from the player's attached picture: "job" (or that image's sha256 hash). */
    referenceImage: z.union([z.literal("job"), z.string().regex(/^sha256:[0-9a-f]{64}$/)]).optional(),
    /** Simple composeShapes version built instead when the detailed model cannot be made (budget, sign-in, failure, timeout). */
    fallback: z
      .strictObject({
        name: z.string().trim().min(1).max(80),
        parts: z.array(ShapePart).min(1).max(SHAPES_LIMITS.maxParts),
        scale: z.number().min(0.1).max(10).default(1),
      })
      .superRefine((a, ctx) => {
        const r = ShapesParams.safeParse({ name: a.name, parts: a.parts, scale: a.scale });
        if (!r.success) for (const i of r.error.issues) ctx.addIssue({ code: "custom", path: i.path, message: i.message });
      })
      .optional(),
  }),
  optimiseModel: z.strictObject({ fromStep: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), targetHeight: z.number().min(0.05).max(200).optional(), triangleBudget: z.number().int().min(12).max(200_000).default(8000) }),
  editEntities: z.strictObject({
    edits: z
      .array(
        z.strictObject({
          target: TargetRef,
          colour: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
          scale: z.number().min(0.05).max(20).optional(),
          /** Per-axis multipliers [x, y, z] ("make it wider" = [1.5, 1, 1.5]); combined with `scale`. */
          scaleAxes: z.tuple([z.number().min(0.05).max(20), z.number().min(0.05).max(20), z.number().min(0.05).max(20)]).optional(),
          move: z.strictObject({ x: Num.default(0), y: Num.default(0), z: Num.default(0) }).optional(),
          moveTo: PlaceRef.optional(),
          rotateYawDeg: Num.optional(),
          rename: z.string().trim().min(1).max(80).optional(),
          delete: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(64),
  }),
  attachBehaviour: z.union([
    // Template form (= the strict `checkBehaviourTemplate` read-tool input): one game-sdk template
    // expansion (behaviour documents on the target entities + game-rules / environment fields).
    z.strictObject({ template: z.enum(TEMPLATE_IDS), target: z.union([TargetRef, z.literal("")]), args: z.array(TemplateArg).max(32).default([]) }),
    // Built-in hook by kind, or a custom document: nested SDK form or the strict flat tool form
    // (compiled when the step runs; diagnostics go to the repair turn).
    z.strictObject({
      target: TargetRef,
      key: z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,31}$/).optional(),
      behaviour: z.strictObject({ kind: z.string().min(1).max(64), params: ScalarParams, document: z.unknown().optional() }),
    }),
  ]),
  setRules: z.strictObject({
    changes: z
      .array(z.union([z.strictObject({ field: z.string().min(1).max(120), value: z.json() }), z.strictObject({ field: z.string().min(1).max(120), valueJson: z.string().max(4000) })]))
      .min(1)
      .max(32),
  }),
  setEnvironment: z.strictObject({ changes: z.array(z.strictObject({ field: z.string().min(1).max(120), value: z.json() })).min(1).max(32) }),
  undoLastJob: z.strictObject({ count: z.number().int().min(1).max(5).default(1) }),
  simulate: z.strictObject({
    test: z.enum(["entranceUsable", "reachability", "spawnSafe", "bridgeClearance", "trackDriveable"]),
    subject: z.string().max(80).optional().describe("step id or entity:<id> of the structure under test"),
    include: z.array(z.string().max(80)).max(8).default([]),
    anchor: z.string().max(32).default("entrance"),
    length: z.number().positive().max(200).default(16),
    halfWidth: z.number().positive().max(20).default(2),
    from: PlaceRef.optional(),
    to: PlaceRef.optional(),
  }),
  renderPreview: z.strictObject({ steps: z.array(z.string()).max(8).default([]) }),
  proposeChanges: z.strictObject({ changesJson: z.string().min(2).max(64_000) }),
  requestAlternatives: z.strictObject({ count: z.number().int().min(2).max(4).default(2), reason: z.string().max(200).default("") }),
  retheme: z.strictObject({
    theme: z.enum(WORLD_THEMES),
    target: z.string().min(1).max(120).default("all").describe('"all" (default) or a target ref (selected, tag:<tag>, entity:<id>, lastJob)'),
    environment: z.boolean().default(true).describe("also re-colour sky, fog and water for the theme"),
  }),
  decorate: z.strictObject({
    mode: z.enum(["fill", "clear"]).default("fill"),
    biome: z.enum(["auto", ...DECOR_BIOMES]).default("auto"),
    around: PlaceRef.optional().describe("centre of the area; omit for the whole island"),
    radius: z.number().min(5).max(300).default(60),
    zones: z.array(z.enum(DECOR_ZONES)).max(8).default([]),
    as: z.enum(DECOR_ZONES).optional().describe("treat the whole area as this zone (meadow, forest...)"),
    density: z.enum(["sparse", "normal", "lush"]).default("normal"),
    species: z.array(DecorSpeciesSchema).max(8).default([]),
    categories: z.array(z.enum(["tree", "bush", "ground", "rock", "log", "special", "landmark"])).max(7).default([]),
  }),
} as const satisfies Record<ActTool, z.ZodType>;

export type ActArgsOf<T extends ActTool> = z.output<(typeof ActArgs)[T]>;

type Issue = z.core.$ZodIssue;

/** One zod issue as a model-readable line that names the allowed values / keys where zod knows them. */
function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  let v = raw;
  for (const k of path) v = v !== null && typeof v === "object" ? (v as Record<PropertyKey, unknown>)[k] : undefined;
  return v;
}

function describeIssue(i: Issue, prefix: PropertyKey[] = [], raw?: unknown): string[] {
  const full = [...prefix, ...i.path];
  const path = full.map(String).join(".") || "(root)";
  switch (i.code) {
    case "invalid_value": {
      const vals = (i as { values?: unknown[] }).values ?? [];
      const got = valueAt(raw, full);
      return [`${path}: ${got === undefined ? "value" : JSON.stringify(got)} is not allowed; allowed values: ${vals.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" | ")}`];
    }
    case "unrecognized_keys":
      return [`${path}: unknown key${i.keys.length > 1 ? "s" : ""} ${i.keys.join(", ")} (remove ${i.keys.length > 1 ? "them" : "it"})`];
    case "invalid_union": {
      // Report the branch that got furthest (fewest issues) instead of zod's generic "Invalid input".
      const branches = ((i as { errors?: Issue[][] }).errors ?? []).filter((b) => b.length > 0);
      if (!branches.length) return [`${path}: ${i.message}`];
      const best = branches.reduce((a, b) => (b.length < a.length ? b : a));
      return best.slice(0, 3).flatMap((x) => describeIssue(x, full, raw));
    }
    default:
      return [`${path}: ${i.message}`];
  }
}

/** Format zod issues for the model (plan rejection and repair feedback). */
export function formatArgIssues(issues: readonly Issue[], raw?: unknown, max = 4): string {
  return issues.flatMap((i) => describeIssue(i, [], raw)).slice(0, max).join("; ");
}

/**
 * Validate one step's argsJson with its act-tool schema. Used for plan steps, repairs and the
 * `checkStepArgs` read tool, so all three accept exactly the same arguments.
 */
export function parseActArgs(tool: ActTool, argsJson: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(argsJson);
  } catch {
    return { ok: false, error: "argsJson is not valid JSON" };
  }
  const schema = ActArgs[tool] as unknown as z.ZodType | undefined;
  if (!schema) return { ok: false, error: `unknown tool ${String(tool)}; allowed tools: ${ACT_TOOLS.join(" | ")}` };
  const r = schema.safeParse(raw);
  if (!r.success) return { ok: false, error: formatArgIssues(r.error.issues, raw) };
  return { ok: true, value: r.data };
}

/** Human reference of the act tools for the (stable, cached) system prompt. */
export const ACT_TOOL_REFERENCE = `
Act tools (use ONLY inside plan steps; their argsJson is validated server-side):
- generateStructure {kind, params?, seed?, place:{at, relation?, distance?, faceToward?, yawDeg?}, name?, levelGround?=true}
  place.relation (every tool) is one of: ${PLACE_RELATIONS.join(" | ")}; omit it for "at" the ref itself.
  Procedural recipe kinds: castle, tower, gate, wall, bridge, house, village, plant, rock, path, race-track, obstacle, farm, ride, floating-island, spawn-pad, quest-prop.
  Point-list params (path / race-track / village points) are arrays of [x, z] in metres relative to place.at, e.g. {"points":[[-12,0],[0,6],[14,2]]}.
- scatterInstances {prototypes:[{kind:"plant"|"rock", params?, weight?}], around, radius, innerRadius?=0, count, minSpacing?=3, keepEntrancesClear?=true, corridorWidth?=3, name?}
  Trees: {kind:"plant", params:{variant:"pine"|"oak"|"birch"|"palm"|"bush"|"flowers"|"mushroom"}}; rocks: {kind:"rock", params:{variant:"rock"|"boulder"|"pebbles"}}. Keeps entrances of structures in the area clear.
- composePrefab {name, parts:[{key, prefab?|kind?, params?, offset:{x,y,z}, yawDeg?}], gaps:[{a,b,minGap}], place}
  Fails with gapViolation when parts are closer than minGap; widen offsets and retry.
- composeShapes {name, parts:[{shape, size:[x,y,z], at?:[x,y,z], rot?:[xDeg,yDeg,zDeg], color:"#RRGGBB", mat?, solid?}], scale?=1, place}  Models ANY object from primitives as ONE entity (simple low-poly look, LODs, box-compound collision).
  shape: ${SHAPE_KINDS.join(" | ")}. size = full extents in metres in the part's own frame (sphere = ellipsoid; cylinder/cone/capsule: x,z = diameters, y = height along their axis; torus = ring in the x/y plane facing front: [outer diameter, outer diameter, thickness]; wedge = ramp rising from front to back). at = part centre; object space is metres, y up, +z = front (vehicles drive towards +z), x = right; the object is set on the ground automatically. rot = degrees about x, y, z (applied z, then x, then y): rot [0,0,90] lays a cylinder along x, rot [90,0,0] points it along +z. mat: ${SHAPE_MATERIALS.join(" | ")} (default matte). solid:false for thin decorations.
  Limits: 1-${SHAPES_LIMITS.maxParts} parts (aim for 6-20), each size ${SHAPES_LIMITS.minPartSize}-${SHAPES_LIMITS.maxPartSize} m, whole object <= ${SHAPES_LIMITS.maxExtent} m per axis; use real-world sizes and scale for "giant"/"tiny".
  Example banana: {"name":"Banana","parts":[{"shape":"capsule","size":[0.2,0.55,0.2],"at":[-0.22,0.2,0],"rot":[0,0,55],"color":"#F2D33C"},{"shape":"capsule","size":[0.22,0.5,0.22],"at":[0,0.12,0],"rot":[0,0,90],"color":"#F4D63F"},{"shape":"capsule","size":[0.2,0.55,0.2],"at":[0.26,0.2,0],"rot":[0,0,125],"color":"#F2D33C"},{"shape":"cylinder","size":[0.05,0.1,0.05],"at":[-0.46,0.38,0],"rot":[0,0,35],"color":"#6B4A2B"}],"scale":3,"place":{"at":"hit"}}
  Example cart: {"name":"Hand cart","parts":[{"shape":"roundedBox","size":[1.2,0.4,0.8],"at":[0,0.55,0],"color":"#A0522D"},{"shape":"torus","size":[0.6,0.6,0.12],"at":[-0.3,0.3,0.45],"color":"#333333"},{"shape":"torus","size":[0.6,0.6,0.12],"at":[-0.3,0.3,-0.45],"color":"#333333"},{"shape":"cylinder","size":[0.06,1.0,0.06],"at":[0.95,0.6,0],"rot":[0,0,80],"color":"#6B4A2B"}],"place":{"at":"player","relation":"inFrontOf"}}
- placePrefab {prefab, params?, place, count?=1, spacing?=4, name?, places?:[place,...]}  Library prefabs: dragon, horse, whale (rideable, rigged), treasure-chest, kart, cottage, shop, tavern, windmill, farm, tower, drawbridge, castle, flag, checkpoint-gate, npc-villager, carousel, ...
  places: one placement per instance (spread things out, e.g. chests hidden around the island); then count = places.length.
- generateModel {prompt, name?, targetHeight?=2, rideable?=false, place, referenceImage?:"job", fallback?:{name, parts, scale?}}  name = short object name shown in the world ("Fire hydrant"). Text-to-3D, ONLY when the context says text-to-3D is available; otherwise use composeShapes. fallback = the composeShapes parts of a simple version (required when the context asks for it). Generated creatures are never rideable (use placePrefab dragon/horse/whale); generated vehicles are drivable with the vehicle behaviour.
  referenceImage:"job" turns the picture the player attached to this request into the model (image-to-3D); only when the context says a reference image is attached. prompt then names the subject.
- optimiseModel {fromStep, targetHeight?, triangleBudget?}
- editEntities {edits:[{target, colour?:"#RRGGBB", scale? (uniform multiplier), scaleAxes?:[x,y,z] (per-axis multipliers: "wider" = [1.5,1,1.5], "taller" = [1,1.5,1], "flatter" = [1,0.6,1]), move?:{x,y,z}, moveTo?, rotateYawDeg?, rename?, delete?}]}
  Targets: selected, selected:left, selected:right, selected:nearest, selected:<n>, entity:<id>, tag:<tag>, lastJob, step:<id>.
- attachBehaviour, two forms (gameplay; compiled by the game SDK, errors come back as diagnostics):
  a) template: {template, target, args:[{name, valueJson}]}  exactly the input of the checkBehaviourTemplate read tool. Expands to behaviour documents on the target (and its parts) plus the game rules the template needs (mode, win condition, scoring).
  b) custom: {target, key, behaviour:{kind:"<short name>", params:{}, document:<flat tool-form document>}}  or a built-in hook {target, behaviour:{kind:"<builtin>", params:{}}}.
  Prefer a template whenever one fits. Validate a template with checkBehaviourTemplate before planning it when unsure; a custom document is compiled when the step runs and compiler diagnostics come back for repair.
- setRules {changes:[{field, valueJson}]}  exactly the input of the checkRules read tool (fields: mode, winCondition, roundDurationSec, collectibles, laps, flightAllowed, scoring.perCollectible, teams, hostLock, ...). "let everyone fly" = flightAllowed true.
- setEnvironment {changes:[{field, value}]}  e.g. weather {kind:"snow",intensity:0.8}, lakeFrozen true, timeOfDay 19.
- undoLastJob {count?=1}  Reverts the player's own most recent applied agent job(s).
- simulate {test:"entranceUsable"|"reachability"|"spawnSafe"|"bridgeClearance"|"trackDriveable", subject?:stepId|"entity:<id>", include?:[stepIds], anchor?, length?, halfWidth?, from?, to?}
- renderPreview {steps:[stepIds]}
- proposeChanges {changesJson}  Raw protocol changes (advanced).
- requestAlternatives {count?=2 (2-4), reason?}  Use ONLY when the player asks for options/versions/alternatives/variants of a structure. Put it AFTER the generateStructure step for that structure and list that step in dependsOn; it builds that many style variants in parallel, held aside until the player picks one. Set costCategory "expensive". Not for prefabs, shapes or models.
- retheme {theme:${WORLD_THEMES.map((t) => `"${t}"`).join("|")}, target?="all", environment?=true}  Alternate world: rebuilds the themed variant of existing structures, prefabs and trees IN PLACE (same positions, footprints, behaviours and rules; sci-fi trees become antennae, underwater ones kelp/coral) and re-colours sky, fog and water. One undoable change. "make this world sci-fi" / "underwater version" = one retheme step.
- decorate {mode?:"fill"|"clear", biome?:"auto"|${DECOR_BIOMES.join("|")}, around?:place ref (omit = whole island), radius?=60, zones?:[${DECOR_ZONES.join("|")}], as?:zone, density?:"sparse"|"normal"|"lush", species?:[...], categories?:[tree|bush|ground|rock|log|special|landmark]}
  The world's scenery layer: biome-aware instanced trees, bushes, flowers, rocks, logs and small landmarks, placed in a second, kept clear of buildings, paths, entrances, tracks, water and spawn; buildings placed later clear what is under them automatically. Use it (not scatterInstances) for natural decoration. fill without species re-decorates the area in the biome's own mix; fill with species ADDS those species; as:"meadow"/"forest" makes the area that kind of place; clear removes scenery (filter with species/categories). Examples: "fill this valley with a pine forest" = {around:"hit", radius:70, as:"forest", species:["pine","tall-pine"]}; "add rocks along the shore" = {zones:["beach","lakeshore"], species:["rock","boulder"]}; "make the island feel lush" = {density:"lush"}; "clear the trees here" = {mode:"clear", around:"hit", radius:30, categories:["tree"]}; "make this area a meadow" = {around:"hit", radius:50, as:"meadow"} after a clear of its trees.
  Species: ${DECOR_SPECIES.join(", ")}.
Place refs: hit (the point the player aimed at when they asked, frozen), selection, player, landmark:<hilltop|lakeCentre|villageSite|spawn|forest0|beach0>, entity:<id>[#anchor], tag:<tag>[#anchor], step:<stepId>[#anchor], xz:<x>,<z>.
Gameplay placement (chests, checkpoints, tracks) must be validated: add simulate {test:"reachability", include:[the placing step], from:"landmark:spawn"}; a race track also gets simulate {test:"trackDriveable", subject:<track step>} (a kart laps it through the checkpoints).
`.trim();

/** Game-SDK templates and the behaviour node vocabulary (stable text, part of the cached system prompt). */
export const BEHAVIOUR_REFERENCE = `
Behaviour templates (attachBehaviour template form; args override the defaults shown):
${templateCatalogueText()}
Template arg values that are entity / place references are resolved for you ("tag:castle", "step:chests", "entity:<id>", "selected"); vec3 params such as patrolCircle.centre also accept a place ref.

Custom behaviour documents (attachBehaviour form b): rules = event node + optional pred node + ordered act nodes; nodes are a flat list referenced by id; args are [{name, valueJson}]. Node kinds and their args:
${vocabularyText()}
`.trim();
