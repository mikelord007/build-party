/**
 * Structured outputs of agent turns (portable strict subset: every property required, optional =
 * nullable, no records/tuples/oneOf) and the typed argument schemas of the act tools that plan steps
 * call. Step arguments travel as a JSON string (`argsJson`) so the provider-side schema stays small
 * (Anthropic: <= 16 union-typed params per request); they are validated here with Zod before any
 * step runs, and invalid arguments are a machine-readable error the repair turn sees.
 */
import { TEMPLATE_IDS, templateCatalogueText, vocabularyText } from "@buildparty/game-sdk";
import { z } from "zod";

export const ACT_TOOLS = [
  "generateStructure",
  "scatterInstances",
  "composePrefab",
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

export const Repair = z.strictObject({
  action: z.enum(["retry", "skip", "abort"]),
  stepId: z.string().describe("the step to re-run with new arguments (its dependents re-run too)"),
  argsJson: z.string().max(8000).describe("new JSON arguments for that step"),
  reason: z.string().max(300).describe("short user-facing explanation of the fix"),
});
export type Repair = z.infer<typeof Repair>;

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
const Params = z.record(z.string().max(40), z.union([z.string().max(256), z.number(), z.boolean()])).default({});

export const Placement = z.strictObject({
  at: PlaceRef,
  relation: z.enum(["behind", "inFrontOf", "leftOf", "rightOf", "near"]).optional(),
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
    targetHeight: z.number().min(0.1).max(100).default(2),
    rideable: z.boolean().default(false),
    place: Placement,
  }),
  optimiseModel: z.strictObject({ fromStep: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), targetHeight: z.number().min(0.05).max(200).optional(), triangleBudget: z.number().int().min(12).max(200_000).default(8000) }),
  editEntities: z.strictObject({
    edits: z
      .array(
        z.strictObject({
          target: TargetRef,
          colour: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
          scale: z.number().min(0.05).max(20).optional(),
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
      behaviour: z.strictObject({ kind: z.string().min(1).max(64), params: Params, document: z.unknown().optional() }),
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
} as const satisfies Record<ActTool, z.ZodType>;

export type ActArgsOf<T extends ActTool> = z.output<(typeof ActArgs)[T]>;

/** Human reference of the act tools for the (stable, cached) system prompt. */
export const ACT_TOOL_REFERENCE = `
Act tools (use ONLY inside plan steps; their argsJson is validated server-side):
- generateStructure {kind, params?, seed?, place:{at, relation?, distance?, faceToward?, yawDeg?}, name?, levelGround?=true}
  Procedural recipe kinds: castle, tower, gate, wall, bridge, house, village, plant, rock, path, race-track, obstacle, farm, ride, floating-island, spawn-pad, quest-prop.
- scatterInstances {prototypes:[{kind:"plant"|"rock", params?, weight?}], around, radius, innerRadius?=0, count, minSpacing?=3, keepEntrancesClear?=true, corridorWidth?=3, name?}
  Trees: {kind:"plant", params:{variant:"pine"|"oak"|"birch"|"palm"|"bush"|"flowers"|"mushroom"}}; rocks: {kind:"rock", params:{variant:"rock"|"boulder"|"pebbles"}}. Keeps entrances of structures in the area clear.
- composePrefab {name, parts:[{key, prefab?|kind?, params?, offset:{x,y,z}, yawDeg?}], gaps:[{a,b,minGap}], place}
  Fails with gapViolation when parts are closer than minGap; widen offsets and retry.
- placePrefab {prefab, params?, place, count?=1, spacing?=4, name?, places?:[place,...]}  Library prefabs: dragon, horse, whale (rideable, rigged), treasure-chest, kart, cottage, shop, tavern, windmill, farm, tower, drawbridge, castle, flag, checkpoint-gate, npc-villager, carousel, ...
  places: one placement per instance (spread things out, e.g. chests hidden around the island); then count = places.length.
- generateModel {prompt, targetHeight?=2, rideable?=false, place}  Text-to-3D (only when ASSET_PROVIDER=meshy). Static meshes are never rideable: rideable creatures use placePrefab.
- optimiseModel {fromStep, targetHeight?, triangleBudget?}
- editEntities {edits:[{target, colour?:"#RRGGBB", scale? (multiplier), move?:{x,y,z}, moveTo?, rotateYawDeg?, rename?, delete?}]}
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
- requestAlternatives {count?, reason?}  Variants are not generated yet; returns a typed "not available".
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
