/**
 * Realistic test schema for an agent turn: a BuildPlan, plus 5 tools with stub executors that
 * operate on a small in-memory world. All schemas follow the PORTABLE STRICT RULES
 * (docs/probes/ai.md#json-schema-rules):
 *   - every property required; "optional" is `.nullable()` (OpenAI rejects `.optional()`);
 *   - no free-form maps: tool args are an array of {name, valueJson} pairs
 *     (additionalProperties must be false, so a record type could only ever be `{}`);
 *   - no recursion, no oneOf/allOf/not, few nullable fields (each counts toward Anthropic's
 *     16 union-parameter budget per request).
 */
import { z } from "zod";
import type { AnyToolSpec, ToolSpec } from "./provider.ts";

export const TOOL_NAMES = ["inspectWorld", "findEntities", "getTerrainHeight", "generateStructure", "proposeChanges"] as const;

const Vec3 = z.object({ x: z.number(), y: z.number(), z: z.number() });

export const StepArg = z.object({
  name: z.string().describe("Argument name"),
  valueJson: z.string().describe("Argument value, JSON-encoded (e.g. \"42\", \"\\\"castle\\\"\", \"{\\\"x\\\":1}\")"),
});

export const PlanStep = z.object({
  id: z.string().describe("Unique step id, e.g. s1"),
  tool: z.enum(TOOL_NAMES),
  args: z.array(StepArg),
  dependsOn: z.array(z.string()).describe("Ids of steps that must succeed first"),
  successCondition: z.string().describe("Observable condition that proves the step worked"),
});

export const SpatialConstraint = z.object({
  kind: z.enum(["on_top_of", "inside_bounds", "near", "avoid", "max_height", "align_to_terrain", "scale_relative"]),
  subjectEntityId: z.string().describe("Entity id, or a new id like new:castle_1 for something the plan creates"),
  targetEntityId: z.string().nullable(),
  value: z.number().nullable().describe("Metres or a scale factor, depending on kind"),
  note: z.string(),
});

export const BuildPlan = z.object({
  intent: z.enum(["create", "modify", "delete", "inspect", "clarify"]),
  summary: z.string().describe("One or two sentences a player can read"),
  affectedEntityIds: z.array(z.string()),
  spatialConstraints: z.array(SpatialConstraint),
  steps: z.array(PlanStep),
  costCategory: z.enum(["low", "medium", "high"]),
  clarification: z.string().nullable().describe("A question for the player when the request is ambiguous, else null"),
});
export type BuildPlan = z.infer<typeof BuildPlan>;

// ---------------------------------------------------------------------------------------------
// World fixture
// ---------------------------------------------------------------------------------------------

export interface WorldEntity {
  id: string;
  kind: "terrain_feature" | "structure" | "prop" | "player_spawn" | "water";
  name: string;
  position: { x: number; y: number; z: number };
  size: { x: number; y: number; z: number };
  tags: string[];
}

export interface World {
  id: string;
  revision: number;
  selection: string[];
  bounds: { min: { x: number; z: number }; max: { x: number; z: number } };
  entities: WorldEntity[];
  /** Deterministic heightfield: a gaussian hill on flat ground. */
  heightAt(x: number, z: number): number;
}

export function sampleWorld(): World {
  const hill = { cx: 40, cz: -20, h: 18, r: 22 };
  return {
    id: "world_demo",
    revision: 7,
    selection: ["hill_01"],
    bounds: { min: { x: -128, z: -128 }, max: { x: 128, z: 128 } },
    entities: [
      { id: "hill_01", kind: "terrain_feature", name: "Grassy hill", position: { x: 40, y: 0, z: -20 }, size: { x: 44, y: 18, z: 44 }, tags: ["hill", "selected"] },
      { id: "river_01", kind: "water", name: "River", position: { x: 70, y: 0, z: 0 }, size: { x: 8, y: 1, z: 200 }, tags: ["river"] },
      { id: "tree_12", kind: "prop", name: "Oak tree", position: { x: 46, y: 15.2, z: -18 }, size: { x: 4, y: 9, z: 4 }, tags: ["tree"] },
      { id: "spawn_a", kind: "player_spawn", name: "Spawn A", position: { x: 0, y: 0, z: 0 }, size: { x: 2, y: 2, z: 2 }, tags: ["spawn"] },
    ],
    heightAt(x, z) {
      const d2 = (x - hill.cx) ** 2 + (z - hill.cz) ** 2;
      return Math.round(hill.h * Math.exp(-d2 / (2 * (hill.r / 2) ** 2)) * 100) / 100;
    },
  };
}

/** Compact text snapshot of the world for the volatile part of the prompt. */
export function worldContextText(world: World): string {
  return JSON.stringify({
    worldId: world.id,
    revision: world.revision,
    selection: world.selection,
    bounds: world.bounds,
    entities: world.entities.map((e) => ({ id: e.id, kind: e.kind, name: e.name, position: e.position, size: e.size })),
  });
}

// ---------------------------------------------------------------------------------------------
// Tools (defined once; adapters convert)
// ---------------------------------------------------------------------------------------------

const InspectWorldInput = z.object({
  include: z.array(z.enum(["selection", "entities", "bounds", "revision"])).describe("Which parts of the world snapshot to return"),
});
const FindEntitiesInput = z.object({
  query: z.string().describe("Free text matched against entity names and tags, e.g. 'hill' or 'tree'"),
  kind: z.enum(["terrain_feature", "structure", "prop", "player_spawn", "water", "any"]),
  limit: z.number().int().min(1).max(50).describe("Maximum results"),
});
const GetTerrainHeightInput = z.object({
  points: z.array(z.object({ x: z.number(), z: z.number() })).describe("World-space XZ points (metres)"),
});
const GenerateStructureInput = z.object({
  archetype: z.enum(["castle", "tower", "wall", "bridge", "drawbridge", "house", "custom"]),
  description: z.string().describe("What to build, including style and notable features"),
  anchor: Vec3.describe("World-space anchor point (base centre), metres"),
  footprint: z.object({ width: z.number(), depth: z.number() }).describe("Metres"),
  height: z.number().describe("Metres"),
  features: z.array(z.string()).describe("e.g. ['working drawbridge','four towers']"),
});
const ProposeChangesInput = z.object({
  changes: z.array(
    z.object({
      op: z.enum(["create", "update", "delete"]),
      entityId: z.string(),
      stepId: z.string(),
      summary: z.string(),
    }),
  ),
});

export interface StubLog {
  generated: Array<{ archetype: string; jobId: string }>;
  proposals: Array<{ proposalId: string; count: number }>;
}

export function buildTools(world: World, log: StubLog = { generated: [], proposals: [] }): AnyToolSpec[] {
  const inspectWorld: ToolSpec<typeof InspectWorldInput> = {
    name: "inspectWorld",
    description:
      "Return parts of the current world snapshot (selection, entities, bounds, revision). Call this first when the request refers to 'the selected' thing or to existing objects.",
    input: InspectWorldInput,
    permission: "read",
    async execute({ include }) {
      const out: Record<string, unknown> = {};
      if (include.includes("selection")) out["selection"] = world.selection.map((id) => world.entities.find((e) => e.id === id) ?? { id, missing: true });
      if (include.includes("entities")) out["entities"] = world.entities.map((e) => ({ id: e.id, kind: e.kind, name: e.name }));
      if (include.includes("bounds")) out["bounds"] = world.bounds;
      if (include.includes("revision")) out["revision"] = world.revision;
      return out;
    },
  };
  const findEntities: ToolSpec<typeof FindEntitiesInput> = {
    name: "findEntities",
    description: "Search world entities by name/tag and kind. Call this to resolve references like 'the river' or 'that tree' to entity ids.",
    input: FindEntitiesInput,
    permission: "read",
    async execute({ query, kind, limit }) {
      const q = query.toLowerCase();
      return world.entities
        .filter((e) => (kind === "any" || e.kind === kind) && (e.name.toLowerCase().includes(q) || e.tags.some((t) => t.includes(q))))
        .slice(0, limit)
        .map((e) => ({ id: e.id, kind: e.kind, name: e.name, position: e.position, size: e.size }));
    },
  };
  const getTerrainHeight: ToolSpec<typeof GetTerrainHeightInput> = {
    name: "getTerrainHeight",
    description: "Sample terrain height (metres) at XZ points. Call this before placing anything on uneven ground such as a hill.",
    input: GetTerrainHeightInput,
    permission: "read",
    async execute({ points }) {
      return points.slice(0, 64).map((p) => ({ ...p, y: world.heightAt(p.x, p.z) }));
    },
  };
  const generateStructure: ToolSpec<typeof GenerateStructureInput> = {
    name: "generateStructure",
    description:
      "Queue a procedural/AI geometry job for a new structure and return a draft entity id. Costly: call once per distinct structure, only after you know where it goes.",
    input: GenerateStructureInput,
    permission: "generate",
    async execute(input) {
      const jobId = `job_${log.generated.length + 1}`;
      log.generated.push({ archetype: input.archetype, jobId });
      return { jobId, draftEntityId: `new:${input.archetype}_${log.generated.length}`, estimatedSeconds: 40, status: "queued (stub)" };
    },
  };
  const proposeChanges: ToolSpec<typeof ProposeChangesInput> = {
    name: "proposeChanges",
    description:
      "Submit the set of entity changes for the room to validate. Call exactly once, after generation steps are queued, with every create/update/delete the plan needs.",
    input: ProposeChangesInput,
    permission: "propose",
    async execute({ changes }) {
      const proposalId = `prop_${log.proposals.length + 1}`;
      log.proposals.push({ proposalId, count: changes.length });
      return { proposalId, accepted: true, validatedAgainstRevision: world.revision };
    },
  };
  return [inspectWorld, findEntities, getTerrainHeight, generateStructure, proposeChanges];
}

export const SYSTEM_PROMPT = [
  "You are a Build Party world-editing planner. A player asks for changes to a shared 3D world; you produce a build plan.",
  "Use the tools to ground every position and entity id in the real world state; never invent entity ids except new ones prefixed 'new:'.",
  "Resolve references such as 'the selected hill' with inspectWorld/findEntities, sample terrain with getTerrainHeight before placing structures,",
  "queue geometry with generateStructure, then submit all entity changes once with proposeChanges.",
  "Independent read-only lookups may be made in parallel.",
  "When the request is ambiguous or impossible, set intent to 'clarify', put one short question in 'clarification', and do not generate anything.",
  "Your final answer is the BuildPlan JSON object only. Steps reference tools by name; args are {name, valueJson} pairs with JSON-encoded values.",
  "Units are metres; +Y is up.",
].join("\n");

export const SCENARIO_PROMPT = "Build a castle on the selected hill";
