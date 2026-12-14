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
import { FALLBACK_PLANNER, decideWorldPieces, worldPieces, worldTemplateKind } from "../src/orchestrator/world-created.js";
import { WorldPlanDraft, closest } from "../src/orchestrator/world-plan.js";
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
  constructor(private readonly answer: (prompt: string) => unknown) {}
  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    this.requests.push(req as AgentTurnRequest<unknown>);
    const raw = this.answer(req.messages.at(-1)!.text);
    if (raw instanceof Error) throw raw;
    // Like the real adapters: the final output is validated with the request's Zod schema.
    const parsed = req.output.schema.safeParse(raw);
    if (!parsed.success) throw new AgentError("output_invalid", "anthropic", "final output failed schema validation");
    return { provider: "anthropic", model: this.model, output: parsed.data, toolCalls: [], usage: { ...emptyUsage(), inputTokens: 1000, outputTokens: 500, requests: 1 }, requestIds: ["req_fake"], stopReason: "end_turn", iterations: 1, latencyMs: 5, firstTokenMs: 1, transcript: [] };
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
