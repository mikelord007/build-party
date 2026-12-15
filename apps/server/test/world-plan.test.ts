/**
 * World creation from the Home prompt (unit, no network, no spend):
 * - with a real provider configured, ONE strict-schema planning call (here a FAKE provider standing in
 *   for the model; the real adapters validate the same schema) yields validated world pieces, and a
 *   pirate prompt yields a different piece list than a castle prompt;
 * - an invalid model plan (or a provider failure) falls back to the template, labelled as such;
 * - fixture mode uses keyword-sensitive templates: the four Home examples give different worlds.
 */
import { createWorldState } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import type { AgentProviderBundle } from "../src/ai/factory.js";
import { FixtureProvider } from "../src/ai/fixture.js";
import { AgentError, type AgentProvider, type AgentTurnRequest, type AgentTurnResult, emptyUsage } from "../src/ai/provider.js";
import { checkAnthropicRequestBudget, lintPortableSchema, toAnthropicSchema } from "../src/ai/schema.js";
import { RECIPE_KINDS } from "@buildparty/procgen";
import { FALLBACK_PLANNER, FALLBACK_WORLD_BUDGET, afterScenery, decideWorldPieces, orderPiecesForQueue, sceneryPiece, worldPieces, worldTemplateKind } from "../src/orchestrator/world-created.js";
import { WORLD_PIECE_TOOLS, WORLD_PLANNER_SYSTEM, WorldPlanDraft, closest, planWorldWithModel, recipeAcceptsParam, worldCreateMaxUsd, worldPlanCallBoundUsd, worldPlanModel } from "../src/orchestrator/world-plan.js";
import { WorldView } from "../src/orchestrator/world-view.js";

const EXAMPLES = [
  "Make a low-poly medieval island with a castle on the hill, a village, a forest and a lake at sunset.",
  "A snowy mountain race: sled down from the peak, first to the frozen lake wins.",
  "Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests.",
  "Pirate cove with two ships, a rope bridge and a capture-the-flag round.",
];

const view = new WorldView(createWorldState({ worldId: "wld_plan" }), null);
const step = (id: string, tool: string, args: unknown, dependsOn: string[] = [], waitFor = "") => ({ id, tool, label: `Doing ${id}`, argsJson: JSON.stringify(args), dependsOn, waitFor });
const env = { timeOfDay: 11, weather: "clear", weatherIntensity: 0, lake: "auto", skyZenith: "", skyHorizon: "", fogColour: "", waterColour: "#1FB8B0" };

/** What a model might return for each prompt (the fake stands in for the model). */
function fakeModelPlan(prompt: string): unknown {
  if (/pirate/i.test(prompt)) {
    return {
      reply: "A tropical pirate cove with two ships, a rope bridge and a flag to capture.",
      theme: "tropical",
      environment: env,
      terrainEdits: [{ kind: "paint", at: "landmark:beach0", radius: 20, strength: 1, surface: "sand" }],
      pieces: [
        { name: "ships", publicLabel: "Mooring two pirate ships", produces: ["ships"], costCategory: "cheap", steps: [step("ships", "placePrefab", { prefab: "boat", params: {}, place: { at: "landmark:beach0" }, count: 2, spacing: 12, name: "Pirate ship" })] },
        { name: "bridge", publicLabel: "Stringing a rope bridge", produces: ["bridge"], costCategory: "cheap", steps: [step("bridge", "generateStructure", { kind: "bridge", params: { variant: "plank", length: 14 }, place: { at: "landmark:lakeCentre", relation: "near", distance: 20 }, levelGround: false })] },
        { name: "flag", publicLabel: "Planting the capture flag", produces: ["flag"], costCategory: "cheap", steps: [step("flag", "placePrefab", { prefab: "flag", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 30 } })] },
        { name: "palms", publicLabel: "Planting palms", produces: ["palms"], costCategory: "standard", steps: [step("palms", "scatterInstances", { prototypes: [{ kind: "plant", params: { variant: "palm" }, weight: 1 }], around: "landmark:beach0", radius: 30, count: 25 }, [], "ships")] },
      ],
      game: [{ template: "teamCapture", targetTag: "flag", args: [{ name: "radius", valueJson: "6" }], label: "Setting up capture the flag" }],
    };
  }
  return {
    reply: "A castle on the hill with a village and a forest.",
    theme: "medieval",
    environment: { ...env, timeOfDay: 18.5, waterColour: "" },
    terrainEdits: [],
    pieces: [
      { name: "castle", publicLabel: "Building a castle", produces: ["castle"], costCategory: "standard", steps: [step("castle", "generateStructure", { kind: "castle", params: {}, place: { at: "landmark:hilltop" } }), step("check", "simulate", { test: "entranceUsable", subject: "castle" }, ["castle"])] },
      { name: "village", publicLabel: "Building a village", produces: ["village"], costCategory: "standard", steps: [step("village", "generateStructure", { kind: "village", params: { houses: 6 }, place: { at: "landmark:villageSite" }, levelGround: false })] },
      { name: "forest", publicLabel: "Planting a forest", produces: ["forest"], costCategory: "standard", steps: [step("forest", "scatterInstances", { prototypes: [{ kind: "plant", params: { variant: "oak" } }], around: "landmark:forest0", radius: 40, count: 50 }, [], "castle")] },
    ],
    game: [],
  };
}

class FakeModel implements AgentProvider {
  readonly id = "anthropic" as const;
  readonly model = "claude-opus-5-5";
  readonly requests: Array<AgentTurnRequest<unknown>> = [];
  constructor(
    private readonly answer: (prompt: string) => unknown,
    private readonly tokens = { inputTokens: 1000, outputTokens: 500 },
  ) {}
  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    this.requests.push(req as AgentTurnRequest<unknown>);
    const raw = this.answer(req.messages.at(-1)!.text);
    if (raw instanceof Error) throw raw;
    // Like the real adapters: the final output is validated with the request's Zod schema.
    const parsed = req.output.schema.safeParse(raw);
    if (!parsed.success) throw new AgentError("output_invalid", "anthropic", "final output failed schema validation");
    return { provider: "anthropic", model: this.model, output: parsed.data, toolCalls: [], usage: { ...emptyUsage(), ...this.tokens, requests: 1 }, requestIds: ["req_fake"], stopReason: "end_turn", iterations: 1, latencyMs: 5, firstTokenMs: 1, transcript: [] };
  }
}

/** Minimal DB: no spend today; records usage rows. */
function fakeDb() {
  const usage: unknown[][] = [];
  return {
    usage,
    db: { query: async (sql: string, params: unknown[] = []) => (sql.includes("INSERT INTO usage_ledger") ? (usage.push(params), { rows: [], rowCount: 1 }) : { rows: [{ jobs: 0, inputTokens: 0, outputTokens: 0, estimatedCostMicros: 0 }], rowCount: 1 }) },
  };
}
const config = { quotas: { dailySpendCapPerUserUsd: 5, dailySpendCapGlobalUsd: 50 } };
const logger = { warn: () => undefined, info: () => undefined, error: () => undefined, debug: () => undefined };

function bundle(provider: AgentProvider): AgentProviderBundle {
  return { provider, models: { planningModel: "claude-opus-5-5", fastModel: "claude-opus-5-5", planningEffort: "high", fastEffort: "low" } as never, label: { name: provider.id, model: provider.model ?? "" } };
}

async function decide(provider: AgentProvider, prompt: string, db = fakeDb()) {
  return decideWorldPieces({ db: db.db as never, config: config as never, logger: logger as never, orchestrator: { o: { ai: bundle(provider) } } as never, world: { worldId: "wld_plan", ownerId: "usr_owner" }, prompt, view });
}

describe("world creation planned by the model (fake provider)", () => {
  it("the world-plan output schema is small: no enums, no patterns, no tools in the call", async () => {
    const out = toAnthropicSchema(WorldPlanDraft);
    expect(lintPortableSchema(out, { target: "anthropic" }).errors).toEqual([]);
    expect(checkAnthropicRequestBudget([], out)).toEqual([]);
    const json = JSON.stringify(out);
    expect(json).not.toContain('"enum"');
    expect(json).not.toContain('"pattern"');
    expect(json.length).toBeLessThan(4000);
    const model = new FakeModel(fakeModelPlan);
    await decide(model, EXAMPLES[0]!);
    expect(model.requests[0]!.tools).toEqual([]);
    // The vocabulary travels in the prompt context instead.
    expect(model.requests[0]!.context).toContain("Library prefabs (placePrefab):");
    expect(model.requests[0]!.context).toContain("Game templates:");
  });

  it("near-misses are repaired: case, synonyms, plant variants given as kinds", () => {
    expect(closest("Pirate-Galleon", ["boat", "kart"], { "pirate-galleon": "boat" })).toBe("boat");
    expect(closest("PlacePrefab", ["placePrefab", "simulate"])).toBe("placePrefab");
    expect(closest("captureTheFlag", ["teamCapture", "race"], { "capture-the-flag": "teamCapture" })).toBe("teamCapture");
    expect(closest("zeppelin", ["boat", "kart"])).toBeNull();
  });

  it("a pirate prompt and a castle prompt give different validated piece lists, labelled with the model", async () => {
    const model = new FakeModel(fakeModelPlan);
    const db = fakeDb();
    const pirate = await decide(model, EXAMPLES[3]!, db);
    const castle = await decide(model, EXAMPLES[0]!, db);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]!.output.name).toBe("world_plan");
    expect(model.requests[0]!.messages.at(-1)!.text).toContain("Pirate cove");
    for (const d of [pirate, castle]) {
      expect(d.provider).toEqual({ name: "anthropic", model: "claude-opus-5-5" });
      expect(d.meta.source).toBe("model");
      expect(d.fallbackReason).toBeNull();
    }
    const names = (d: typeof pirate) => d.pieces.map((p) => p.name);
    expect(names(pirate)).toEqual(["environment", "terrain", "ships", "bridge", "flag", "palms", "game"]);
    expect(names(castle)).toEqual(["environment", "castle", "village", "forest"]);
    expect(names(pirate)).not.toEqual(names(castle));
    // Theme applied to themable steps; environment carries the theme; game targets the flag tag and waits for it.
    const bridge = JSON.parse(pirate.pieces.find((p) => p.name === "bridge")!.plan.steps[0]!.argsJson);
    expect(bridge.params.theme).toBe("tropical");
    const sky = JSON.parse(pirate.pieces[0]!.plan.steps[0]!.argsJson);
    expect(sky.changes).toEqual(expect.arrayContaining([{ field: "theme", value: "tropical" }, { field: "waterColour", value: "#1FB8B0" }]));
    const game = pirate.pieces.find((p) => p.name === "game")!.plan.steps[0]!;
    expect(game).toMatchObject({ tool: "attachBehaviour", waitFor: "flag" });
    expect(JSON.parse(game.argsJson)).toMatchObject({ template: "teamCapture", target: "tag:flag" });
    const ground = JSON.parse(JSON.parse(pirate.pieces.find((p) => p.name === "terrain")!.plan.steps[0]!.argsJson).changesJson);
    expect(ground[0]).toMatchObject({ op: "terrain.edit", edit: { kind: "paint", surface: "sand" } });
    // The planning call is billed (one ledger row per world plan).
    expect(db.usage.length).toBe(2);
    expect(db.usage[0]![1]).toBe("ai:world-plan");
  });

  it("near-miss vocabulary and loose values are repaired server-side instead of failing", async () => {
    const sloppy = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { theme: string; environment: { weather: string }; pieces: Array<{ steps: Array<{ tool: string; argsJson: string; waitFor: string }> }>; game: Array<{ template: string }> };
      plan.theme = "Tropical";
      plan.environment.weather = "Sunny";
      plan.pieces[0]!.steps[0]!.argsJson = JSON.stringify({ prefab: "pirate-galleon", params: {}, place: { at: "landmark:beach0" } });
      plan.pieces[0]!.steps[0]!.tool = "PlacePrefab";
      plan.pieces[1]!.steps[0]!.waitFor = "kraken";
      plan.pieces[3]!.steps[0]!.argsJson = JSON.stringify({ prototypes: [{ kind: "palm", weight: 1 }], around: "landmark:beach0", radius: 30, count: 25 });
      plan.game[0]!.template = "captureTheFlag";
      return plan;
    });
    const d = await decide(sloppy, EXAMPLES[3]!);
    expect(d.provider).toEqual({ name: "anthropic", model: "claude-opus-5-5" });
    expect(d.fallbackReason).toBeNull();
    const ships = JSON.parse(d.pieces.find((x) => x.name === "ships")!.plan.steps[0]!.argsJson);
    expect(ships.prefab).toBe("boat");
    expect(d.pieces.find((x) => x.name === "bridge")!.plan.steps[0]!.waitFor).toBeNull();
    const palms = JSON.parse(d.pieces.find((x) => x.name === "palms")!.plan.steps[0]!.argsJson);
    expect(palms.prototypes[0]).toMatchObject({ kind: "plant", params: { variant: "palm", theme: "tropical" } });
    expect(JSON.parse(d.pieces.find((x) => x.name === "game")!.plan.steps[0]!.argsJson).template).toBe("teamCapture");
  });

  it("an unrepairable plan is retried once with the errors, then falls back to a plain-worded template", async () => {
    const bad = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { pieces: Array<{ steps: Array<{ argsJson: string }> }> };
      for (const pc of plan.pieces) for (const st of pc.steps) st.argsJson = JSON.stringify({ prefab: "zeppelin", kind: "zeppelin", place: { at: "landmark:spawn" } });
      return plan;
    });
    const d = await decide(bad, EXAMPLES[3]!);
    expect(bad.requests).toHaveLength(2);
    expect(bad.requests[1]!.messages.at(-1)!.text).toContain("failed these server checks");
    expect(d.provider).toEqual({ name: "template" });
    expect(d.meta.source).toBe("template");
    expect(d.fallbackReason).toBe(FALLBACK_PLANNER);
    expect(d.meta.fallbackReason).toBe(FALLBACK_PLANNER);
    expect(d.pieces.map((p) => p.name)).toEqual(worldPieces(EXAMPLES[3]!, view).map((p) => p.name));
  });

  it("a retry that fixes the plan is used (both calls billed as one world plan)", async () => {
    let n = 0;
    const flaky = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { pieces: unknown[] };
      if (n++ === 0) plan.pieces = plan.pieces.slice(0, 1);
      return plan;
    });
    const d = await decide(flaky, EXAMPLES[0]!);
    expect(flaky.requests).toHaveLength(2);
    expect(d.meta.source).toBe("model");
    expect(d.meta.usage.requests).toBe(2);
  });

  it("a provider failure (schema-invalid output) also falls back to the labelled template", async () => {
    const broken = new FakeModel(() => ({ reply: "oops", pieces: [] }));
    const d = await decide(broken, EXAMPLES[0]!);
    expect(d.provider.name).toBe("template");
    expect(d.fallbackReason).toBe(FALLBACK_PLANNER);
    expect(d.fallbackReason).not.toMatch(/output_invalid|400|schema/);
  });
});

describe("scenery piece", () => {
  it("a kelp forest grows lush underwater scenery, and area decorate pieces wait for the island-wide fill", () => {
    const sc = sceneryPiece("Kelp forest at night with glowing jellyfish");
    const args = JSON.parse(sc.plan.steps[0]!.argsJson) as { biome: string; density: string };
    expect([args.biome, args.density]).toEqual(["underwater", "lush"]);
    expect(JSON.parse(sceneryPiece("a quiet park").plan.steps[0]!.argsJson).density).toBe("normal");
    const area = { name: "flowers", publicLabel: "Flowers", plan: { ...sc.plan, produces: ["flowers"], steps: [{ id: "f", tool: "decorate" as const, label: "Flowers by the pond", argsJson: JSON.stringify({ around: "landmark:lakeCentre", radius: 30, species: ["flowers"] }), dependsOn: [], waitFor: null }] } };
    expect(afterScenery(area).plan.steps[0]!.waitFor).toBe("scenery");
    // The scenery piece itself, and non-decorate steps, are left alone.
    expect(afterScenery(sc)).toBe(sc);
    const build = { ...area, plan: { ...area.plan, steps: [{ ...area.plan.steps[0]!, tool: "placePrefab" as const }] } };
    expect(afterScenery(build)).toBe(build);
  });
});

describe("template worlds (fixture mode)", () => {
  it("fixture mode never calls a model and is labelled Template", async () => {
    const d = await decide(new FixtureProvider(), EXAMPLES[1]!);
    expect(d.provider).toEqual({ name: "template" });
    expect(d.fallbackReason).toBeNull();
    expect(d.meta.source).toBe("template");
  });

  it("the four Home examples give visibly different, valid template worlds", () => {
    expect(EXAMPLES.map(worldTemplateKind)).toEqual(["castle", "snowRace", "dragon", "pirate"]);
    const sets = EXAMPLES.map((e) => worldPieces(e, view));
    const sig = sets.map((ps) => ps.map((p) => p.name).join(","));
    expect(new Set(sig).size).toBe(4);
    const prefabs = (ps: typeof sets[number]) => ps.flatMap((p) => p.plan.steps).map((st) => JSON.parse(st.argsJson) as { prefab?: string; kind?: string; template?: string }).flatMap((a) => [a.prefab, a.kind, a.template]).filter(Boolean);
    expect(prefabs(sets[0]!)).toEqual(expect.arrayContaining(["castle", "village"]));
    expect(prefabs(sets[1]!)).toEqual(expect.arrayContaining(["race-track", "race", "finish-gate"]));
    expect(prefabs(sets[2]!)).toEqual(expect.arrayContaining(["dragon", "friendlyMount", "treasure-chest", "treasureHunt"]));
    expect(prefabs(sets[3]!)).toEqual(expect.arrayContaining(["boat", "bridge", "flag", "teamCapture"]));
    // Snowy race: snow + frozen lake + winter theme; pirate: tropical palms.
    const snowEnv = JSON.parse(sets[1]![0]!.plan.steps[0]!.argsJson).changes;
    expect(snowEnv).toEqual(expect.arrayContaining([{ field: "weather", value: { kind: "snow", intensity: 0.8 } }, { field: "lakeFrozen", value: true }, { field: "theme", value: "winter" }]));
    const palms = JSON.parse(sets[3]!.find((p) => p.name === "palms")!.plan.steps[0]!.argsJson);
    expect(palms.prototypes[0].params).toMatchObject({ variant: "palm", theme: "tropical" });
  });

  it("other Home ideas get a matching composed world, not the castle", () => {
    const kinds = (p: string) => worldPieces(p, view).map((x) => x.name);
    const argsOf = (p: string) => worldPieces(p, view).flatMap((x) => x.plan.steps).map((st) => JSON.parse(st.argsJson) as { prefab?: string; kind?: string; template?: string; params?: { variant?: string }; prototypes?: Array<{ params?: { variant?: string } }> });
    const vocab = (p: string) => argsOf(p).flatMap((a) => [a.prefab, a.kind, a.template, a.params?.variant, ...(a.prototypes ?? []).map((x) => x.params?.variant)]).filter(Boolean);
    const cases: Array<[string, string[]]> = [
      ["A farm where everyone races to harvest the crops", ["farm", "race"]],
      ["Fairground with a carousel and a ferris wheel", ["ride", "amusementRide"]],
      ["Mushroom forest treasure hunt", ["mushroom", "treasure-chest", "treasureHunt"]],
      ["Jungle obstacle course", ["swinging-hammer", "palm"]],
      ["Robot town with a rocket base", ["spaceship", "npc-robot"]],
      ["Coral reef under the sea", ["submarine", "coral"]],
      ["Ride horses around a lake", ["horse", "friendlyMount"]],
      ["A flying lever on a beach", ["lever", "grantFlight", "palm"]],
      ["A village quest to find a lost key", ["npc-villager", "npcQuest", "village"]],
      ["A go-kart race in the forest", ["race-track", "race", "oak"]],
    ];
    for (const [prompt, expected] of cases) {
      expect(worldTemplateKind(prompt), prompt).toBe("composed");
      expect(vocab(prompt), prompt).toEqual(expect.arrayContaining(expected));
      expect(vocab(prompt), prompt).not.toContain("castle");
      const builds = kinds(prompt).filter((n) => n !== "environment");
      expect(builds.length, prompt).toBeGreaterThanOrEqual(3);
      expect(builds.length, prompt).toBeLessThanOrEqual(6);
    }
    expect(worldTemplateKind("A knight's castle")).toBe("castle");
    expect(worldTemplateKind("something lovely")).toBe("castle");
    // Underwater / sci-fi themes reach the environment piece.
    const reefEnv = JSON.parse(worldPieces("Coral reef under the sea", view)[0]!.plan.steps[0]!.argsJson).changes;
    expect(reefEnv).toEqual(expect.arrayContaining([{ field: "theme", value: "underwater" }]));
  });
});

describe("richer world plans (Opus, up to 12 pieces, composeShapes / area decorate, features, per-world cap)", () => {
  const argsOf = (d: { pieces: Array<{ plan: { steps: Array<{ tool: string; argsJson: string }> } }> }) => d.pieces.flatMap((p) => p.plan.steps).map((st) => ({ tool: st.tool, a: JSON.parse(st.argsJson) as Record<string, any> }));
  const fi = (d: Parameters<typeof argsOf>[0]) => argsOf(d).filter((x) => x.tool === "generateStructure" && x.a.kind === "floating-island");
  const hasWaterfallRecipe = RECIPE_KINDS.includes("waterfall");

  it("world planning uses the planning model (Opus by default), effort low unless WORLD_PLAN_EFFORT / WORLD_PLAN_MODEL say otherwise", () => {
    const models = { planningModel: "claude-opus-5-5", fastModel: "claude-sonnet-5-5", planningEffort: "high" } as never;
    expect(worldPlanModel(models, "tiny idea", {})).toMatchObject({ role: "planning", model: "claude-opus-5-5", effort: "low" });
    expect(worldPlanModel(models, "x", { WORLD_PLAN_EFFORT: "medium", WORLD_PLAN_MODEL: "claude-fable-1" })).toMatchObject({ model: "claude-fable-1", effort: "medium" });
    expect(WORLD_PIECE_TOOLS).toEqual(expect.arrayContaining(["composeShapes", "decorate"]));
    expect(WORLD_PLANNER_SYSTEM).toContain("floating-island");
    expect(worldCreateMaxUsd({})).toBe(1);
    expect(worldCreateMaxUsd({ WORLD_CREATE_MAX_USD: "0.4" })).toBe(0.4);
    expect(worldCreateMaxUsd({ WORLD_CREATE_MAX_USD: "nope" })).toBe(1);
    // One Opus planning call is bounded well under the default per-world cap, so a retry fits.
    const b = worldPlanCallBoundUsd("anthropic", "claude-opus-5-5", 8000);
    expect(b).toBeGreaterThan(0.2);
    expect(b * 2).toBeLessThan(1);
  });

  it("accepts up to 12 pieces with composeShapes landmarks and area decorate; whole-island decorate is dropped", async () => {
    const shapes = { name: "Lighthouse", parts: Array.from({ length: 12 }, (_, i) => ({ shape: "cylinder", size: [3, 1, 3], at: [0, 0.5 + i, 0], color: i % 2 ? "#C8323C" : "#F4F1EA" })), place: { at: "landmark:beach0" } };
    const model = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { pieces: unknown[] };
      const extra = Array.from({ length: 6 }, (_, i) => ({ name: `stall-${i}`, publicLabel: `Market stall ${i}`, produces: [`stall-${i}`], costCategory: "cheap", steps: [step("stall", "placePrefab", { prefab: "market-stall", params: {}, place: { at: "landmark:villageSite", relation: "near", distance: 8 + i * 4 } })] }));
      plan.pieces.push(
        { name: "lighthouse", publicLabel: "Raising a lighthouse", produces: ["lighthouse"], costCategory: "cheap", steps: [step("lighthouse", "composeShapes", shapes)] },
        { name: "pines", publicLabel: "Pine forest on the hill", produces: ["pines"], costCategory: "cheap", steps: [step("pines", "decorate", { around: "landmark:hilltop", radius: 45, as: "forest", species: ["pine", "Tall Pine"] })] },
        { name: "everywhere", publicLabel: "Trees everywhere", produces: ["everywhere"], costCategory: "cheap", steps: [step("all", "decorate", { mode: "fill", density: "lush" })] },
        ...extra,
      );
      return plan;
    });
    const d = await decide(model, EXAMPLES[0]!);
    expect(d.meta.source).toBe("model");
    const names = d.pieces.map((p) => p.name);
    expect(names).toContain("lighthouse");
    expect(names).toContain("pines");
    expect(names).not.toContain("everywhere");
    expect(names.filter((n) => n !== "environment" && n !== "terrain" && n !== "game").length).toBe(11); // 12 drafted (the maximum), the whole-island decorate dropped
    const pines = argsOf(d).find((x) => x.tool === "decorate")!.a;
    expect(pines.species).toEqual(["pine", "tall-pine"]);
  });

  it("floating island + waterfall: box-modelled versions become the real recipes, and the island floats", async () => {
    const model = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { pieces: unknown[] };
      plan.pieces.push(
        { name: "island", publicLabel: "Floating island", produces: ["island"], costCategory: "cheap", steps: [step("slab", "composeShapes", { name: "Floating island", parts: [{ shape: "box", size: [16, 2, 16], color: "#4CAF50" }], place: { at: "landmark:hilltop" } })] },
        { name: "falls", publicLabel: "Pouring the waterfall", produces: ["falls"], costCategory: "cheap", steps: [step("falls", "composeShapes", { name: "Waterfall", parts: [{ shape: "box", size: [3, 10, 0.2], color: "#4FC3F7" }], place: { at: "landmark:hilltop" } })] },
      );
      return plan;
    });
    const d = await decide(model, "floating island with waterfall");
    expect(d.meta.source).toBe("model");
    expect(argsOf(d).some((x) => x.tool === "composeShapes" && /island|waterfall/i.test(String(x.a.name)))).toBe(false);
    const islands = fi(d);
    expect(islands.length).toBe(1);
    expect(islands[0]!.a).toMatchObject({ levelGround: false, params: { waterfall: true } });
    if (recipeAcceptsParam("floating-island", "altitude", 18)) expect(islands[0]!.a.params.altitude).toBeGreaterThanOrEqual(14);
    expect(argsOf(d).some((x) => x.a.kind === "waterfall")).toBe(hasWaterfallRecipe);
  });

  it("a plan that forgets the floating island gets one added", async () => {
    const d = await decide(new FakeModel(fakeModelPlan), "a castle on a floating island in the sky");
    expect(d.meta.source).toBe("model");
    expect(fi(d).length).toBe(1);
    expect(d.pieces.map((p) => p.name)).toContain("sky-island");
  });

  it("fixture / template path: 'floating island with waterfall' builds the real recipes", () => {
    const ps = worldPieces("floating island with waterfall", view);
    expect(worldTemplateKind("floating island with waterfall")).toBe("composed");
    const d = { pieces: ps };
    expect(fi(d).length).toBe(1);
    expect(fi(d)[0]!.a).toMatchObject({ levelGround: false, params: { waterfall: true } });
    expect(argsOf(d).some((x) => x.a.kind === "waterfall")).toBe(hasWaterfallRecipe);
    expect(argsOf(d).some((x) => x.tool === "composeShapes")).toBe(false);
    // Hand-made templates get it too.
    expect(fi({ pieces: worldPieces("A knight's castle next to a sky island", view) }).length).toBe(1);
  });

  it("per-world cap: the retry is skipped when it would exceed WORLD_CREATE_MAX_USD; fallback says so", async () => {
    const bad = (p: string) => {
      const plan = fakeModelPlan(p) as { pieces: Array<{ steps: Array<{ argsJson: string }> }> };
      for (const pc of plan.pieces) for (const st of pc.steps) st.argsJson = JSON.stringify({ prefab: "zeppelin", kind: "zeppelin", place: { at: "landmark:spawn" } });
      return plan;
    };
    // First call reports ~$0.20 of Opus output; cap 0.5 leaves no room for a worst-case retry.
    const model = new FakeModel(bad, { inputTokens: 1000, outputTokens: 10_000 });
    const r = await planWorldWithModel({ ai: bundle(model), prompt: EXAMPLES[3]!, view, maxUsd: 0.5 });
    expect(model.requests).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.ok ? null : r.budget).toBe(true);
    // A cap below one call: no call at all, labelled template.
    const none = new FakeModel(fakeModelPlan);
    process.env["WORLD_CREATE_MAX_USD"] = "0.05";
    try {
      const d = await decide(none, EXAMPLES[0]!);
      expect(none.requests).toHaveLength(0);
      expect(d.provider).toEqual({ name: "template" });
      expect(d.fallbackReason).toBe(FALLBACK_WORLD_BUDGET);
    } finally {
      delete process.env["WORLD_CREATE_MAX_USD"];
    }
  });

  it("lenient argsJson (double-encoded, trailing commas); steps that need a dropped step are dropped too", async () => {
    const model = new FakeModel((p) => {
      const plan = fakeModelPlan(p) as { pieces: Array<{ steps: Array<{ argsJson: string }> }> };
      plan.pieces[0]!.steps[0]!.argsJson = JSON.stringify(plan.pieces[0]!.steps[0]!.argsJson); // double-encoded castle
      (plan.pieces as unknown[]).push({ name: "chests", publicLabel: "Hiding chests", produces: ["chests"], costCategory: "cheap", steps: [step("c", "placePrefab", { prefab: "treasure-chest", places: [{ at: "landmark:beach0" }, { at: "landmark:forest0" }] })] });
      (plan.pieces as unknown[]).push({ name: "shrine", publicLabel: "Flight shrine", produces: ["shrine"], costCategory: "cheap", steps: [step("sh", "zeppelinate", { name: "Shrine" }), step("fly", "attachBehaviour", { template: "grantFlight", target: "step:sh", args: [] }, ["sh"])] });
      (plan.pieces[2]!.steps[0] as { argsJson: string }).argsJson = plan.pieces[2]!.steps[0]!.argsJson.replace(/}$/, ",}");
      return plan;
    });
    const d = await decide(model, EXAMPLES[0]!);
    expect(d.meta.source).toBe("model");
    expect(d.pieces.map((p) => p.name)).toEqual(expect.arrayContaining(["castle", "forest", "chests"]));
    expect(d.pieces.map((p) => p.name)).not.toContain("shrine");
  });

  it("pieces are queued producers-first so a waiter never holds the owner's lease before its producer", () => {
    const pc = (name: string, produces: string[], waitFor: string | null) => ({ name, publicLabel: name, plan: { reply: "", intent: "build", costCategory: "cheap", clarification: null, affectedEntityIds: [], produces, steps: [{ id: "s", tool: "placePrefab", label: "x", argsJson: "{}", dependsOn: [], waitFor }], successConditions: [], preview: false } }) as never;
    const order = orderPiecesForQueue([pc("game", [], "flag"), pc("palms", ["palms"], "ships"), pc("flag", ["flag"], null), pc("ships", ["ships"], null)]).map((p: { name: string }) => p.name);
    expect(order.indexOf("flag")).toBeLessThan(order.indexOf("game"));
    expect(order.indexOf("ships")).toBeLessThan(order.indexOf("palms"));
  });
});
