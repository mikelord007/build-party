/**
 * World creation from a prompt: the owner's agent builds the starter world in independent,
 * individually retryable pieces, sharing one undo group; pieces wait for each other's tags like
 * any cross-job dependency.
 *
 * - With a real AI provider (anthropic / openai) the pieces come from ONE strict-schema planning
 *   call on the person's prompt (world-plan.ts), labelled with that provider and model.
 * - In fixture mode, and as the labelled fallback when model planning fails, built-in template
 *   pieces are used (provider "template", no model call). Templates are keyword-sensitive: the four
 *   Home examples keep hand-made templates, other settings / game modes get a composed world.
 */
import { createId, type SelectionContext } from "@buildparty/protocol";
import { BIOME_KITS, biomeFor, type Theme } from "@buildparty/procgen";
import type { ServerConfig } from "../config/config.js";
import type { Db } from "../db/db.js";
import { recordUsage } from "../db/repos/usage.js";
import { estimateCostMicros } from "../ai/models.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import type { WorldCreatedHook } from "../world/starter.js";
import { spreadPoints, trackSite } from "./fixture-planner.js";
import type { AgentOrchestrator } from "./orchestrator.js";
import { validatePlan, WORLD_PIECE_MAX_RETRIES } from "./orchestrator.js";
import type { Plan, PlanStep } from "./plan.js";
import { addThreadMessage, type PlanMeta } from "./store.js";
import { createAgentJob, spendCapCrossed } from "./submit.js";
import { applyTheme, environmentChanges, featureRequests, featureWorldPieces, planWorldWithModel, worldCreateMaxUsd, worldPlanCallBoundUsd, worldPlanContext, worldPlanModel, type WorldPiece, type WorldPlan } from "./world-plan.js";
import { WorldView } from "./world-view.js";

export type { WorldPiece } from "./world-plan.js";

const s = (id: string, tool: PlanStep["tool"], label: string, args: unknown, dependsOn: string[] = [], waitFor: string | null = null): PlanStep => ({ id, tool, label, argsJson: JSON.stringify(args), dependsOn, waitFor });
const targs = (o: Record<string, unknown>) => Object.entries(o).map(([name, value]) => ({ name, valueJson: JSON.stringify(value) }));

function piece(reply: string, intent: Plan["intent"], produces: string[], steps: PlanStep[], costCategory: Plan["costCategory"] = "standard"): Plan {
  return { reply, intent, costCategory, clarification: null, affectedEntityIds: [], produces, steps, successConditions: [], preview: false };
}

/**
 * Which built-in template a prompt maps to. The four Home examples keep their hand-made templates;
 * any other recognisable setting / game mode (ideas.ts on Home) gets a composed world; the castle
 * island only when the prompt asks for a castle or says nothing recognisable.
 */
export type WorldTemplateKind = "castle" | "snowRace" | "dragon" | "pirate" | "composed";

const SNOWY_RE = /\b(snow\w*|winter\w*|icy|ice|frozen|mountains?|alpine|igloos?)\b/;
const RACE_RE = /\b(race|races|racing|racer|track|karts?|go-?karts?|laps?|grand prix)\b/;
const CASTLE_RE = /\b(castles?|fort|fortress|keep|knights?|kingdom|medieval|king|queen|princess|prince)\b/;

export function worldTemplateKind(prompt: string): WorldTemplateKind {
  const p = prompt.toLowerCase();
  if (/\b(pirates?|cove|ships?|harbou?r|anchors?|sail\w*)\b/.test(p)) return "pirate";
  if (/\b(sled\w*|sledg\w*|toboggan\w*|ski|skis|skiing)\b/.test(p) || (RACE_RE.test(p) && SNOWY_RE.test(p))) return "snowRace";
  if (/\bdragons?\b/.test(p)) return "dragon";
  if (CASTLE_RE.test(p)) return "castle";
  if (promptFeatures(p).recognised) return "composed";
  return "castle";
}

function envPiece(e: WorldPlan["environment"], theme: Theme): WorldPiece {
  return { name: "environment", publicLabel: "Setting the sky and weather", plan: piece("Setting the sky and weather.", "environment", [], [s("sky", "setEnvironment", "Setting the sky and weather", { changes: [...environmentChanges(e), ...(theme !== "medieval" ? [{ field: "theme", value: theme }] : [])] })], "free") };
}

const ENV = (o: Partial<WorldPlan["environment"]>): WorldPlan["environment"] => ({ timeOfDay: 10, weather: "clear", weatherIntensity: 0, lake: "auto", skyZenith: "", skyHorizon: "", fogColour: "", waterColour: "", ...o });

function castlePieces(p: string, view: WorldView): WorldPiece[] {
  const l = view.terrain.landmarks;
  const out: WorldPiece[] = [];
  const snowy = /\b(snow\w*|winter\w*|icy|ice|frozen)\b/.test(p);
  const night = /\b(night|moon|dark|spooky)\b/.test(p);
  const sunset = /\b(sunset|dusk|evening)\b/.test(p);
  out.push(envPiece(ENV({ timeOfDay: night ? 21.5 : sunset ? 18.5 : 10, weather: snowy ? "snow" : "clear", weatherIntensity: snowy ? 0.8 : 0 }), "medieval"));
  if (l.hilltop) {
    out.push({
      name: "castle",
      publicLabel: "Building a castle",
      plan: piece("Building the castle on the hill.", "build", ["castle"], [
        s("castle", "generateStructure", "Building the castle on the hilltop", { kind: "castle", params: {}, place: { at: "landmark:hilltop", ...(l.villageSite ? { faceToward: "landmark:villageSite" } : {}) }, name: "Castle", levelGround: true }),
        s("check-entrance", "simulate", "Checking the castle entrance is usable", { test: "entranceUsable", subject: "castle", anchor: "entrance", length: 16, halfWidth: 2 }, ["castle"]),
      ]),
    });
  }
  if (l.villageSite) {
    out.push({ name: "village", publicLabel: "Building a village", plan: piece("Building a small village.", "build", ["village"], [s("village", "generateStructure", "Building a small village", { kind: "village", params: { houses: 6, radius: 25 }, place: { at: "landmark:villageSite" }, name: "Village", levelGround: false })]) });
  }
  if (l.forestSites.length) {
    out.push({
      name: "forest",
      publicLabel: "Planting a forest",
      plan: piece("Planting a forest.", "build", ["forest"], [
        s("forest", "scatterInstances", "Planting a forest", { prototypes: [{ kind: "plant", params: { variant: snowy ? "pine" : "oak" }, weight: 3 }, { kind: "plant", params: { variant: "pine" }, weight: 2 }], around: "landmark:forest0", radius: 40, count: 60, minSpacing: 4, keepEntrancesClear: true, corridorWidth: 3, name: "Forest" }, [], l.hilltop ? "castle" : null),
      ]),
    });
  }
  if (l.lakeCentre) {
    const r = Math.max(6, l.lakeRadius ?? 20);
    out.push({
      name: "lake",
      publicLabel: "Dressing the lake shore",
      plan: piece("Dressing the lake shore with rocks.", "build", ["lakeshore"], [
        s("shore", "scatterInstances", "Placing rocks along the lake shore", { prototypes: [{ kind: "rock", params: { variant: "boulder" }, weight: 1 }, { kind: "rock", params: { variant: "rock" }, weight: 2 }], around: "landmark:lakeCentre", radius: Math.min(400, r + 12), innerRadius: r + 1, count: 24, minSpacing: 3, keepEntrancesClear: false, corridorWidth: 3, name: "Lake shore" }),
      ], "cheap"),
    });
  }
  return out;
}

function snowRacePieces(_p: string, view: WorldView): WorldPiece[] {
  const l = view.terrain.landmarks;
  const out: WorldPiece[] = [envPiece(ENV({ timeOfDay: 11, weather: "snow", weatherIntensity: 0.8, lake: "frozen", skyHorizon: "#E8EAF6", fogColour: "#E8EAF6" }), "winter")];
  const size = 40;
  const from = l.hilltop ?? l.spawn ?? [0, 0, 0];
  const site = trackSite(view, from, size * 1.1 + 6);
  out.push({
    name: "track",
    publicLabel: "Laying a snowy race track",
    plan: piece("Laying a snowy race track down from the peak.", "build", ["track"], applyTheme([
      s("track", "generateStructure", "Laying a race track down from the peak", { kind: "race-track", params: { size, checkpoints: 4, startSlots: 8, barriers: false, hills: 6 }, place: site ? { at: `xz:${site[0]},${site[2]}`, faceToward: l.lakeCentre ? "landmark:lakeCentre" : "landmark:spawn" } : { at: "landmark:villageSite" }, name: "Sled run", levelGround: false }),
      s("drive-track", "simulate", "Test-running a lap", { test: "trackDriveable", subject: "track" }, ["track"]),
      s("race", "attachBehaviour", "Setting up the race", { template: "race", target: "step:track", args: targs({ laps: 1, vehicle: "kart", powerUps: false }) }, ["track"]),
    ], "winter")),
  });
  if (l.lakeCentre) {
    const r = Math.max(6, l.lakeRadius ?? 20);
    out.push({ name: "finish", publicLabel: "Putting the finish line on the frozen lake", plan: piece("Putting the finish line by the frozen lake.", "build", ["finish"], [s("finish", "placePrefab", "Putting the finish gate by the frozen lake", { prefab: "finish-gate", place: { at: "landmark:lakeCentre", relation: "near", distance: r + 4 }, name: "Finish" })], "cheap") });
  }
  if (l.hilltop) {
    out.push({ name: "lodge", publicLabel: "Building cabins at the peak", plan: piece("Building cabins at the peak.", "build", ["lodge"], applyTheme([s("lodge", "placePrefab", "Building three snowy cabins at the peak", { prefab: "cottage", params: {}, place: { at: "landmark:hilltop", relation: "near", distance: 22 }, count: 3, spacing: 12, name: "Cabin" })], "winter"), "cheap") });
  }
  if (l.forestSites.length) {
    out.push({ name: "forest", publicLabel: "Planting snowy pines", plan: piece("Planting snowy pines.", "build", ["forest"], applyTheme([s("forest", "scatterInstances", "Planting snowy pines", { prototypes: [{ kind: "plant", params: { variant: "pine" }, weight: 3 }, { kind: "rock", params: { variant: "boulder" }, weight: 1 }], around: "landmark:forest0", radius: 40, count: 50, minSpacing: 4, keepEntrancesClear: true, corridorWidth: 3, name: "Snowy pines" })], "winter")) });
  }
  return out;
}

function dragonPieces(p: string, view: WorldView): WorldPiece[] {
  const l = view.terrain.landmarks;
  const out: WorldPiece[] = [envPiece(ENV({ timeOfDay: 17.5, skyHorizon: "#FFD3A8" }), "medieval")];
  const castle = castlePieces(p, view).find((x) => x.name === "castle");
  if (castle) out.push(castle);
  out.push({
    name: "dragon",
    publicLabel: "Bringing a dragon",
    plan: piece("Bringing a dragon you can ride.", "build", ["dragon"], [
      s("dragon", "placePrefab", "Placing a rideable dragon", { prefab: "dragon", params: {}, place: { at: l.villageSite ? "landmark:villageSite" : "landmark:spawn", relation: "near", distance: 24 }, name: "Dragon" }),
      s("mount", "attachBehaviour", "Making the dragon rideable", { template: "friendlyMount", target: "step:dragon", args: targs({ kind: "dragon" }) }, ["dragon"]),
    ], "cheap"),
  });
  const centre = l.spawn ?? [0, 0, 0];
  const pts = spreadPoints(view, centre, 5, 45);
  if (pts.length >= 3) {
    out.push({
      name: "chests",
      publicLabel: "Hiding treasure chests",
      plan: piece("Hiding treasure chests around the island.", "mixed", ["chests"], [
        s("chests", "placePrefab", `Hiding ${pts.length} treasure chests`, { prefab: "treasure-chest", params: {}, place: { at: "landmark:spawn" }, places: pts.map((q) => ({ at: `xz:${q[0]},${q[2]}`, faceToward: "landmark:spawn" })), name: "Treasure chest" }),
        s("check-chests", "simulate", "Checking every chest can be reached", { test: "reachability", include: ["chests"], from: "landmark:spawn" }, ["chests"]),
        s("hunt", "attachBehaviour", "Setting up the treasure hunt", { template: "treasureHunt", target: "step:chests", args: targs({ coins: 100, winCount: pts.length }) }, ["chests"]),
      ], "cheap"),
    });
  }
  if (l.forestSites.length) {
    out.push({ name: "forest", publicLabel: "Planting a forest to hide in", plan: piece("Planting a forest to hide in.", "build", ["forest"], [s("forest", "scatterInstances", "Planting a forest to hide in", { prototypes: [{ kind: "plant", params: { variant: "oak" }, weight: 3 }, { kind: "plant", params: { variant: "bush" }, weight: 2 }], around: "landmark:forest0", radius: 40, count: 55, minSpacing: 4, keepEntrancesClear: true, corridorWidth: 3, name: "Hiding forest" }, [], castle ? "castle" : null)]) });
  }
  return out;
}

function piratePieces(p: string, view: WorldView): WorldPiece[] {
  const l = view.terrain.landmarks;
  const theme: Theme = "tropical";
  const night = /\b(night\w*|moon\w*|dark|spooky|midnight)\b/.test(p);
  const out: WorldPiece[] = [envPiece(ENV({ timeOfDay: night ? 21.5 : 11, ...(night ? {} : { skyZenith: "#3FA8E8" }), waterColour: "#1FB8B0" }), theme)];
  const beach = l.beach.length ? l.beach : [l.spawn ?? [0, 0, 0]];
  const b0 = "landmark:beach0";
  out.push({
    name: "ships",
    publicLabel: "Mooring two pirate ships",
    plan: piece("Mooring two pirate ships in the cove.", "build", ["ships"], [
      s("ships", "placePrefab", "Mooring two pirate ships", beach.length >= 2 ? { prefab: "boat", params: { colour: "#5A3A28" }, place: { at: b0 }, places: [{ at: "landmark:beach0", faceToward: "landmark:spawn" }, { at: "landmark:beach1", faceToward: "landmark:spawn" }], name: "Pirate ship" } : { prefab: "boat", params: { colour: "#5A3A28" }, place: { at: b0, faceToward: "landmark:spawn" }, count: 2, spacing: 12, name: "Pirate ship" }),
    ], "cheap"),
  });
  out.push({
    name: "bridge",
    publicLabel: "Stringing a rope bridge",
    plan: piece("Stringing a rope bridge.", "build", ["bridge"], applyTheme([s("bridge", "generateStructure", "Stringing a plank rope bridge", { kind: "bridge", params: { variant: "plank", length: 14 }, place: { at: l.lakeCentre ? "landmark:lakeCentre" : b0, relation: "near", distance: Math.max(6, l.lakeRadius ?? 10) }, name: "Rope bridge", levelGround: false })], theme), "cheap"),
  });
  out.push({
    name: "flag",
    publicLabel: "Planting the capture flag",
    plan: piece("Planting the flag for a capture round.", "mixed", ["flag"], [
      s("flag", "placePrefab", "Planting the capture flag", { prefab: "flag", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 30 }, name: "Capture flag" }),
      s("capture", "attachBehaviour", "Setting up the capture round", { template: "teamCapture", target: "step:flag", args: targs({ radius: 6, target: 100 }) }, ["flag"]),
    ], "cheap"),
  });
  out.push({
    name: "palms",
    publicLabel: "Planting palm trees",
    plan: piece("Planting palms along the cove.", "build", ["palms"], applyTheme([s("palms", "scatterInstances", "Planting palms along the cove", { prototypes: [{ kind: "plant", params: { variant: "palm" }, weight: 3 }, { kind: "plant", params: { variant: "bush" }, weight: 1 }], around: b0, radius: 32, count: 30, minSpacing: 4, keepEntrancesClear: true, corridorWidth: 3, name: "Palms" }, [], "ships")], theme)),
  });
  out.push({ name: "cargo", publicLabel: "Stacking pirate cargo", plan: piece("Stacking barrels and crates.", "build", ["cargo"], [s("cargo", "placePrefab", "Stacking barrels on the shore", { prefab: "barrel", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 18 }, count: 4, spacing: 2.5, name: "Barrel" })], "cheap") });
  return out;
}

/** Settings and game modes a prompt mentions (the Home idea vocabulary, apps/web/src/routes/ideas.ts). */
export interface PromptFeatures {
  recognised: boolean;
  theme: Theme;
  night: boolean;
  sunset: boolean;
  snowy: boolean;
  settings: Set<string>;
  modes: Set<string>;
}

const SETTING_RES: Array<[string, RegExp]> = [
  ["farm", /\b(farms?|farmyard|barns?|crops?|tractors?|harvest\w*|fields?)\b/],
  ["fairground", /\b(fair|fairground|funfair|carnival|amusement|theme park|circus)\b/],
  ["mushroom", /\b(mushrooms?|toadstools?|fung\w+)\b/],
  ["jungle", /\b(jungles?|rainforests?|tropic\w*)\b/],
  ["beach", /\b(beach\w*|seaside|sand\w*|shore|island paradise|palms?|palm trees?)\b/],
  ["lake", /\b(lakes?|ponds?|river|bridges?)\b/],
  ["snowy", SNOWY_RE],
  ["scifi", /\b(sci-?fi|robots?|rockets?|space\w*|alien\w*|futur\w*|moon ?base|mars|planet\w*|cyber\w*)\b/],
  ["underwater", /\b(coral|reefs?|underwater|under the sea|ocean\w*|submarines?|mermaids?|whales?|fish|sea)\b/],
  ["village", /\b(villages?|towns?|houses?|market\w*|cottages?|hamlet)\b/],
  ["forest", /\b(forests?|woods|woodland|trees)\b/],
];
const MODE_RES: Array<[string, RegExp]> = [
  ["race", RACE_RE],
  ["obstacle", /\b(obstacles?|obstacle course|parkour|assault course|ninja|hammers?)\b/],
  ["treasure", /\b(treasure\w*|chests?|hunt\w*|coins?|gold|loot)\b/],
  ["flag", /\b(capture|flags?|ctf|teams?)\b/],
  ["horse", /\b(horses?|pony|ponies|riding)\b/],
  ["flight", /\b(fly|flying|flight|levers?|wings?|soar\w*)\b/],
  ["iceSlide", /\b(ice slide|slides?|skat\w+|sliding)\b/],
  ["rides", /\b(carousels?|ferris\w*|merry-go-round|rides?)\b/],
  ["quest", /\b(quests?|npcs?|villagers?|errands?|adventure)\b/],
];

export function promptFeatures(prompt: string): PromptFeatures {
  const p = prompt.toLowerCase();
  const settings = new Set(SETTING_RES.filter(([, re]) => re.test(p)).map(([k]) => k));
  // Floating / sky islands and waterfalls (keyword rules shared with the model path, world-plan.ts).
  const feat = featureRequests(p);
  if (feat.floatingIsland) settings.add("floatingIsland");
  if (feat.waterfall) settings.add("waterfall");
  const modes = new Set(MODE_RES.filter(([, re]) => re.test(p)).map(([k]) => k));
  if (/\bfarm\b/.test(p) && /\bharvest/.test(p)) modes.add("harvest");
  if (settings.has("farm")) modes.add("harvest");
  const theme: Theme = settings.has("scifi") ? "scifi" : settings.has("underwater") ? "underwater" : settings.has("snowy") || modes.has("iceSlide") ? "winter" : settings.has("jungle") || settings.has("beach") ? "tropical" : "medieval";
  return {
    recognised: settings.size + modes.size > 0,
    theme,
    night: /\b(night\w*|moon\w*|dark|spooky|stars?|midnight)\b/.test(p),
    sunset: /\b(sunset|dusk|evening|sunrise|dawn)\b/.test(p),
    snowy: settings.has("snowy") || modes.has("iceSlide"),
    settings,
    modes,
  };
}

/** Sky, weather and lake from the prompt's keywords alone (no model). */
function keywordEnvironment(f: PromptFeatures): WorldPlan["environment"] {
  const theme = f.theme;
  return ENV({
    timeOfDay: f.night ? 21.5 : f.sunset ? 18.5 : 11,
    weather: f.snowy ? "snow" : "clear",
    weatherIntensity: f.snowy ? 0.7 : 0,
    lake: f.snowy ? "frozen" : "auto",
    ...(theme === "underwater" ? { waterColour: "#1F7FA8", fogColour: "#3C8FB0", skyHorizon: "#8FD3E8" } : {}),
    ...(theme === "tropical" ? { skyZenith: "#3FA8E8", waterColour: "#1FB8B0" } : {}),
    ...(theme === "scifi" ? { skyZenith: "#1B1F4A", skyHorizon: "#6B5BD6" } : {}),
  });
}

/**
 * The sky / weather piece started the moment a world is created from a prompt, while the model is
 * still planning (keyword detection only; the model's own environment piece, when different, runs
 * after it and wins). Named `sky` so it never collides with the plan's `environment` piece.
 */
export function earlySkyPiece(prompt: string): WorldPiece {
  const f = promptFeatures(prompt);
  const p = envPiece(keywordEnvironment(f), f.theme);
  return { ...p, name: "sky" };
}

/**
 * The scenery piece: the biome-aware decoration layer (trees, bushes, flowers, rocks, small
 * landmarks) from the prompt's keywords, started at once (no model call, about a second). Builds
 * that land later clear what is under them.
 */
/** `WORLD_SCENERY=0` turns the automatic scenery piece off (tests, operators); on by default. */
export const sceneryEnabled = () => process.env["WORLD_SCENERY"] !== "0";

export function sceneryPiece(prompt: string | null): WorldPiece {
  const biome = biomeFor(prompt ?? "");
  const label = BIOME_KITS[biome].label.toLowerCase();
  const what = `Growing ${label} scenery`;
  // "a kelp forest", "dense jungle", "overgrown woods": the idea IS the vegetation, so grow it lush.
  const density = /\b(forests?|woods|woodlands?|jungles?|rainforests?|groves?|lush|overgrown|dense|thick)\b/i.test(prompt ?? "") ? "lush" : "normal";
  return { name: "scenery", publicLabel: what, plan: piece(`${what}: trees, plants and rocks.`, "build", ["scenery"], [s("scenery", "decorate", `${what}: trees, plants and rocks`, { mode: "fill", biome, density })], "cheap") };
}

/**
 * Area decorate steps of the model's pieces run after the island-wide scenery piece has committed
 * (waitFor its `scenery` tag). Run concurrently, a small area piece ("flowers by the pond") finished
 * first and created the scenery root, so the island-wide fill (tens of seconds) then failed to commit
 * with a conflict on that root, and the whole world kept only the area piece's few small plants.
 */
export function afterScenery(pc: WorldPiece): WorldPiece {
  if (pc.plan.produces.includes("scenery") || !pc.plan.steps.some((st) => st.tool === "decorate" && !st.waitFor)) return pc;
  return { ...pc, plan: { ...pc.plan, steps: pc.plan.steps.map((st) => (st.tool === "decorate" && !st.waitFor ? { ...st, waitFor: "scenery" } : st)) } };
}

/** setEnvironment changes of a piece (for de-duplicating the early sky against the plan's). */
function envChangesOf(pc: WorldPiece): string | null {
  const st = pc.plan.steps.length === 1 && pc.plan.steps[0]!.tool === "setEnvironment" ? pc.plan.steps[0]! : null;
  if (!st) return null;
  try {
    const changes = (JSON.parse(st.argsJson) as { changes?: Array<{ field: string; value: unknown }> }).changes ?? [];
    return JSON.stringify([...changes].sort((a, b) => a.field.localeCompare(b.field)));
  } catch {
    return null;
  }
}

/**
 * A world composed from the prompt's settings and game modes (fallback / fixture path, no model):
 * gameplay pieces first, then the setting, padded with a fitting forest to at least three pieces.
 */
function composedPieces(p: string, view: WorldView): WorldPiece[] {
  const f = promptFeatures(p);
  const l = view.terrain.landmarks;
  const theme = f.theme;
  const th = (steps: PlanStep[]) => applyTheme(steps, theme);
  const out: WorldPiece[] = [envPiece(keywordEnvironment(f), theme)];
  // Sites handed out once each so pieces don't pile up in one place.
  const free: string[] = [
    ...(l.villageSite ? ["landmark:villageSite"] : []),
    ...(l.hilltop ? ["landmark:hilltop"] : []),
    ...l.forestSites.slice(0, 3).map((_, i) => `landmark:forest${i}`),
    ...l.beach.slice(0, 3).map((_, i) => `landmark:beach${i}`),
  ];
  const site = (...prefer: string[]): string => {
    const pick = prefer.find((x) => free.includes(x)) ?? free[0] ?? "landmark:spawn";
    const i = free.indexOf(pick);
    if (i >= 0) free.splice(i, 1);
    return pick;
  };
  const add = (name: string, publicLabel: string, produces: string[], steps: PlanStep[], cost: Plan["costCategory"] = "cheap", intent: Plan["intent"] = "build") => {
    if (out.some((x) => x.name === name)) return;
    out.push({ name, publicLabel, plan: piece(`${publicLabel}.`, intent, produces, th(steps), cost) });
  };
  const builds = () => out.length - 1;
  const treeMix = (): Array<{ kind: string; params: { variant: string }; weight: number }> =>
    f.settings.has("mushroom") ? [{ kind: "plant", params: { variant: "mushroom" }, weight: 3 }, { kind: "plant", params: { variant: "flowers" }, weight: 1 }]
    : theme === "tropical" ? [{ kind: "plant", params: { variant: "palm" }, weight: 3 }, { kind: "plant", params: { variant: "bush" }, weight: f.settings.has("jungle") ? 3 : 1 }]
    : theme === "underwater" ? [{ kind: "plant", params: { variant: "kelp" }, weight: 2 }, { kind: "plant", params: { variant: "coral" }, weight: 3 }]
    : f.snowy ? [{ kind: "plant", params: { variant: "pine" }, weight: 3 }]
    : [{ kind: "plant", params: { variant: "oak" }, weight: 3 }, { kind: "plant", params: { variant: "pine" }, weight: 2 }];
  const scatter = (name: string, label: string, at: string, count: number, prototypes = treeMix()) =>
    add(name, label, [name], [s(name, "scatterInstances", label, { prototypes, around: at, radius: 36, count, minSpacing: 4, keepEntrancesClear: true, corridorWidth: 3, name: label.replace(/^Planting /, "").replace(/^./, (c) => c.toUpperCase()) })], "standard");

  // --- game modes -------------------------------------------------------------------------------
  if (f.modes.has("race")) {
    const from = l.hilltop ?? l.spawn ?? [0, 0, 0];
    const at = trackSite(view, from, 50);
    add("track", "Laying a race track", ["track"], [
      s("track", "generateStructure", "Laying a race track", { kind: "race-track", params: { size: 40, checkpoints: 4, startSlots: 8, barriers: true, hills: 3 }, place: at ? { at: `xz:${at[0]},${at[2]}`, faceToward: "landmark:spawn" } : { at: site("landmark:villageSite") }, name: "Race track", levelGround: false }),
      s("drive-track", "simulate", "Test-running a lap", { test: "trackDriveable", subject: "track" }, ["track"]),
      s("race", "attachBehaviour", "Setting up the race", { template: "race", target: "step:track", args: targs({ laps: 2, vehicle: "kart", powerUps: true }) }, ["track"]),
    ], "standard", "mixed");
  }
  if (f.modes.has("obstacle")) {
    const at = site("landmark:hilltop", "landmark:villageSite");
    add("course", "Building an obstacle course", ["course"], [
      s("hammers", "placePrefab", "Hanging swinging hammers", { prefab: "swinging-hammer", params: {}, place: { at, relation: "near", distance: 6 }, count: 2, spacing: 8, name: "Hammer" }),
      s("spinners", "placePrefab", "Placing spinners", { prefab: "spinner", params: {}, place: { at, relation: "near", distance: 16 }, count: 2, spacing: 8, name: "Spinner" }),
      s("pads", "placePrefab", "Placing bounce pads", { prefab: "bounce-pad", params: {}, place: { at, relation: "near", distance: 24 }, count: 2, spacing: 6, name: "Bounce pad" }),
      s("finish", "placePrefab", "Putting up the finish gate", { prefab: "finish-gate", params: {}, place: { at, relation: "near", distance: 32 }, name: "Finish" }),
    ], "cheap");
  }
  if (f.modes.has("treasure")) {
    const pts = spreadPoints(view, l.spawn ?? [0, 0, 0], 5, 45);
    if (pts.length >= 3) {
      add("chests", "Hiding treasure chests", ["chests"], [
        s("chests", "placePrefab", `Hiding ${pts.length} treasure chests`, { prefab: "treasure-chest", params: {}, place: { at: "landmark:spawn" }, places: pts.map((q) => ({ at: `xz:${q[0]},${q[2]}`, faceToward: "landmark:spawn" })), name: "Treasure chest" }),
        s("check-chests", "simulate", "Checking every chest can be reached", { test: "reachability", include: ["chests"], from: "landmark:spawn" }, ["chests"]),
        s("hunt", "attachBehaviour", "Setting up the treasure hunt", { template: "treasureHunt", target: "step:chests", args: targs({ coins: 100, winCount: pts.length }) }, ["chests"]),
      ], "cheap", "mixed");
    }
  }
  if (f.modes.has("flag")) {
    add("flag", "Planting the capture flag", ["flag"], [
      s("flag", "placePrefab", "Planting the capture flag", { prefab: "flag", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 30 }, name: "Capture flag" }),
      s("capture", "attachBehaviour", "Setting up the capture round", { template: "teamCapture", target: "step:flag", args: targs({ radius: 6, target: 100 }) }, ["flag"]),
    ], "cheap", "mixed");
  }
  if (f.modes.has("horse")) {
    add("horses", "Bringing horses to ride", ["horses"], [
      s("horse", "placePrefab", "Bringing a horse to ride", { prefab: "horse", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 14 }, name: "Horse" }),
      s("mount", "attachBehaviour", "Making the horse rideable", { template: "friendlyMount", target: "step:horse", args: targs({ kind: "horse" }) }, ["horse"]),
    ], "cheap", "mixed");
  }
  if (f.modes.has("flight")) {
    add("lever", "Placing a flying lever", ["lever"], [
      s("lever", "placePrefab", "Placing a lever that lets everyone fly", { prefab: "lever", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 8 }, name: "Flying lever" }),
      s("fly", "attachBehaviour", "Wiring the lever to flight", { template: "grantFlight", target: "step:lever", args: targs({ durationS: 0 }) }, ["lever"]),
    ], "cheap", "mixed");
  }
  if (f.modes.has("rides") || f.settings.has("fairground")) {
    const at = site("landmark:villageSite", "landmark:hilltop");
    add("carousel", "Building a carousel", ["carousel"], [
      s("carousel", "generateStructure", "Building a carousel", { kind: "ride", params: { variant: "carousel" }, place: { at }, name: "Carousel", levelGround: true }),
      s("spin", "attachBehaviour", "Making the carousel turn", { template: "amusementRide", target: "step:carousel", args: [] }, ["carousel"]),
    ], "standard", "mixed");
    add("ferris", "Building a ferris wheel", ["ferris"], [
      s("ferris", "generateStructure", "Building a ferris wheel", { kind: "ride", params: { variant: "ferris-wheel" }, place: { at, relation: "near", distance: 24 }, name: "Ferris wheel", levelGround: true }),
      s("turn", "attachBehaviour", "Making the ferris wheel turn", { template: "amusementRide", target: "step:ferris", args: [] }, ["ferris"]),
    ], "standard", "mixed");
  }
  if (f.modes.has("quest")) {
    add("quest", "Giving a villager a quest", ["quest"], [
      s("npc", "placePrefab", "Placing a villager with a quest", { prefab: "npc-villager", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 10 }, name: "Villager" }),
      s("key", "placePrefab", "Hiding the lost key", { prefab: "key", params: {}, place: { at: l.forestSites.length ? "landmark:forest0" : "landmark:villageSite" }, name: "Lost key" }),
      s("ask", "attachBehaviour", "Setting up the quest", { template: "npcQuest", target: "step:npc", args: targs({ item: "key", reward: 50, ask: "I lost my key somewhere out there. Can you find it?", thanks: "My key! Thank you!" }) }, ["npc", "key"]),
    ], "cheap", "mixed");
  }
  if (f.modes.has("harvest") || f.settings.has("farm")) {
    const at = site("landmark:villageSite", "landmark:forest0");
    add("farm", "Planting a farm", ["farm"], [
      s("farm", "generateStructure", "Planting a farm with crop plots", { kind: "farm", params: {}, place: { at }, name: "Farm", levelGround: true }),
      s("harvest", "attachBehaviour", "Setting up the harvest game", { template: "farm", target: "step:farm", args: [] }, ["farm"]),
    ], "standard", "mixed");
    add("windmill", "Raising a windmill", ["windmill"], [s("windmill", "placePrefab", "Raising a windmill", { prefab: "windmill", params: {}, place: { at, relation: "near", distance: 22 }, name: "Windmill" })]);
  }

  // --- features: real floating-island / waterfall recipes, never boxes --------------------------------
  for (const fp of featureWorldPieces(p, view, theme)) if (!out.some((x) => x.name === fp.name)) out.push(fp);

  // --- settings ---------------------------------------------------------------------------------
  if (f.settings.has("scifi")) {
    add("rocket", "Landing a spaceship", ["rocket"], [s("rocket", "placePrefab", "Landing a spaceship", { prefab: "spaceship", params: {}, place: { at: site("landmark:hilltop", "landmark:villageSite") }, name: "Spaceship" })]);
    add("robots", "Waking up the robots", ["robots"], [s("robots", "placePrefab", "Waking up three robots", { prefab: "npc-robot", params: {}, place: { at: "landmark:spawn", relation: "near", distance: 16 }, count: 3, spacing: 6, name: "Robot" })]);
    scatter("crystals", "Growing crystal fields", site("landmark:forest0", "landmark:forest1"), 40, [{ kind: "rock", params: { variant: "crystal" }, weight: 2 }, { kind: "plant", params: { variant: "pine" }, weight: 2 }]);
  }
  if (f.settings.has("underwater")) {
    add("sub", "Docking a submarine", ["sub"], [s("sub", "placePrefab", "Docking a submarine", { prefab: "submarine", params: {}, place: { at: l.lakeCentre ? "landmark:lakeCentre" : site("landmark:beach0") }, name: "Submarine" })]);
    add("whale", "Bringing a whale", ["whale"], [s("whale", "placePrefab", "Bringing a friendly whale", { prefab: "whale", params: {}, place: { at: l.lakeCentre ? "landmark:lakeCentre" : "landmark:spawn", relation: "near", distance: 18 }, name: "Whale" })]);
    scatter("reef", "Growing a coral reef", site("landmark:beach0", "landmark:forest0"), 45);
  }
  if (f.settings.has("snowy")) {
    add("lodge", "Building snowy cabins", ["lodge"], [s("lodge", "placePrefab", "Building three snowy cabins", { prefab: "cottage", params: {}, place: { at: site("landmark:hilltop", "landmark:villageSite"), relation: "near", distance: 14 }, count: 3, spacing: 12, name: "Cabin" })]);
  }
  if (f.settings.has("village")) {
    add("village", "Building a village", ["village"], [s("village", "generateStructure", "Building a small village", { kind: "village", params: { houses: 6, radius: 25 }, place: { at: site("landmark:villageSite") }, name: "Village", levelGround: false })], "standard");
  }
  if (f.settings.has("lake") && l.lakeCentre) {
    add("bridge", "Building a bridge over the lake", ["bridge"], [s("bridge", "generateStructure", "Building a bridge over the lake", { kind: "bridge", params: { variant: "plank", length: 14 }, place: { at: "landmark:lakeCentre", relation: "near", distance: Math.max(6, l.lakeRadius ?? 10) }, name: "Bridge", levelGround: false })]);
  }
  if (f.settings.has("beach") || f.settings.has("jungle")) scatter("palms", f.settings.has("jungle") ? "Planting a thick jungle" : "Planting palm trees along the beach", site("landmark:beach0", "landmark:forest0"), f.settings.has("jungle") ? 70 : 35);
  if (f.settings.has("mushroom")) scatter("mushrooms", "Growing a mushroom forest", site("landmark:forest0", "landmark:forest1"), 55);
  if (f.settings.has("forest")) scatter("forest", "Planting a forest", site("landmark:forest0", "landmark:forest1"), 55);
  // Pad with fitting scenery to at least three build pieces.
  if (builds() < 3) scatter("forest", f.settings.has("mushroom") ? "Growing more mushrooms" : "Planting trees", site("landmark:forest0", "landmark:forest1", "landmark:beach0"), 50);
  if (builds() < 3 && l.lakeCentre) {
    const r = Math.max(6, l.lakeRadius ?? 20);
    add("shore", "Dressing the lake shore", ["shore"], [s("shore", "scatterInstances", "Placing rocks along the lake shore", { prototypes: [{ kind: "rock", params: { variant: f.snowy ? "ice" : "boulder" }, weight: 1 }, { kind: "rock", params: { variant: "rock" }, weight: 2 }], around: "landmark:lakeCentre", radius: Math.min(400, r + 12), innerRadius: r + 1, count: 24, minSpacing: 3, keepEntrancesClear: false, corridorWidth: 3, name: "Lake shore" })]);
  }
  if (builds() < 3) add("cottages", "Building a few cottages", ["cottages"], [s("cottages", "placePrefab", "Building a few cottages", { prefab: "cottage", params: {}, place: { at: site("landmark:villageSite", "landmark:hilltop"), relation: "near", distance: 10 }, count: 3, spacing: 12, name: "Cottage" })]);
  // At most six build pieces (gameplay first).
  return [out[0]!, ...out.slice(1, 7)];
}

/**
 * Template plans for the starter world (no model call). The Home examples keep their hand-made
 * templates; any other recognisable setting or game mode gets a composed world, so even the
 * fallback matches the prompt. The castle island only for castles or unrecognisable prompts.
 */
export function worldPieces(prompt: string, view: WorldView): WorldPiece[] {
  const p = prompt.toLowerCase();
  const kind = worldTemplateKind(p);
  const out = kind === "pirate" ? piratePieces(p, view) : kind === "snowRace" ? snowRacePieces(p, view) : kind === "dragon" ? dragonPieces(p, view) : kind === "composed" ? composedPieces(p, view) : castlePieces(p, view);
  // Hand-made templates too get the idea's floating island / waterfall ("a castle on a floating island").
  const theme: Theme = kind === "pirate" ? "tropical" : kind === "snowRace" ? "winter" : kind === "composed" ? promptFeatures(p).theme : "medieval";
  for (const fp of featureWorldPieces(p, view, theme)) if (!out.some((x) => x.name === fp.name)) out.push(fp);
  return out.filter((x) => validatePlan(x.plan, "owner").length === 0);
}

/**
 * Order pieces so every piece that produces a tag is submitted before the pieces that waitFor it.
 * The job queue leases one owner's jobs in one world one at a time, in creation order (store.ts
 * claimAgentJob), so a waiter submitted before its producer would hold the lease until its deadline.
 */
export function orderPiecesForQueue(pieces: WorldPiece[]): WorldPiece[] {
  const byTag = new Map<string, WorldPiece>();
  for (const pc of pieces) for (const t of pc.plan.produces) if (!byTag.has(t)) byTag.set(t, pc);
  const out: WorldPiece[] = [];
  const state = new Map<WorldPiece, "visiting" | "done">();
  const visit = (pc: WorldPiece) => {
    if (state.get(pc)) return; // done, or a cycle (left in place)
    state.set(pc, "visiting");
    for (const st of pc.plan.steps) {
      const dep = st.waitFor ? byTag.get(st.waitFor) : undefined;
      if (dep && dep !== pc) visit(dep);
    }
    state.set(pc, "done");
    out.push(pc);
  };
  for (const pc of pieces) visit(pc);
  return out;
}

export function defaultSelection(revision: number): SelectionContext {
  return { revision, capturedAt: Date.now(), camera: { position: [0, 80, -160], rotation: [0, 0, 0, 1], fovDeg: 60 }, ray: null, hit: null, selected: [], markedGround: null, paintedRegion: null, groupSelection: null, player: null };
}

const emptyMeta = (): PlanMeta => ({ source: "template", provider: "template", model: null, latencyMs: 0, firstTokenMs: null, toolRounds: 0, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 }, requestIds: [], fastPath: false, contextTokens: 0, repairs: [] });

/** Player-facing fallback reasons (shown on the job card / thread). Never API error text. */
export const FALLBACK_PLANNER = "The AI planner had a problem, so this world was built from a template.";
export const FALLBACK_BUDGET = "Today's AI budget is used up, so this world was built from a template.";

export const FALLBACK_WORLD_BUDGET = "This world's AI planning budget was reached, so it was built from a template.";

export interface WorldPiecesDecision {
  pieces: WorldPiece[];
  meta: PlanMeta;
  provider: { name: string; model?: string };
  /** Player-facing reason the model path was not used (template fallback), else null. */
  fallbackReason: string | null;
}

/**
 * Choose the world pieces for a prompt: the model's plan when a real provider is configured
 * (validated; usage billed), otherwise / on failure the labelled template.
 */
export async function decideWorldPieces(a: { db: Db; config: ServerConfig; logger: Logger; orchestrator: Pick<AgentOrchestrator, "o">; world: { worldId: string; ownerId: string }; prompt: string; view: WorldView }): Promise<WorldPiecesDecision> {
  const ai = a.orchestrator.o.ai;
  const template = (fallbackReason: string | null): WorldPiecesDecision => ({ pieces: worldPieces(a.prompt, a.view), meta: { ...emptyMeta(), ...(fallbackReason ? { fallbackReason } : {}) }, provider: { name: "template" }, fallbackReason });
  if ("error" in ai || ai.provider.id === "fixture") return template(null);
  try {
    return await decideWithModel(a, ai, template);
  } catch (err) {
    // Never fail a world because of planning code: log and build the template.
    a.logger.warn("world planning threw; using the template", { err, worldId: a.world.worldId });
    return template(FALLBACK_PLANNER);
  }
}

async function decideWithModel(
  a: Parameters<typeof decideWorldPieces>[0],
  ai: Exclude<AgentOrchestrator["o"]["ai"], { error: unknown }>,
  template: (fallbackReason: string | null) => WorldPiecesDecision,
): Promise<WorldPiecesDecision> {
  // Daily caps first, with a realistic upper bound of one planning call for the chosen model.
  const mp = worldPlanModel(ai.models, a.prompt);
  const callUsd = worldPlanCallBoundUsd(ai.provider.id, mp.model ?? ai.provider.model ?? null, worldPlanContext(a.view).length, a.prompt.length + 60);
  const over = await spendCapCrossed(a.db, a.config, { userId: a.world.ownerId, addUsd: callUsd }).catch(() => null);
  if (over) return template(FALLBACK_BUDGET);
  // Per-world cap (WORLD_CREATE_MAX_USD, default 1.00) on the estimated cost of planning + any retry.
  const r = await planWorldWithModel({ ai, prompt: a.prompt, view: a.view, maxUsd: worldCreateMaxUsd() });
  if (r.turn) {
    const u = r.turn.usage;
    await recordUsage(a.db, { jobId: `wplan_${a.world.worldId}`.slice(0, 64), category: "ai:world-plan", userId: a.world.ownerId, worldId: a.world.worldId, provider: r.turn.provider, inputTokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens, outputTokens: u.outputTokens, estimatedCostMicros: estimateCostMicros(r.turn.provider, r.turn.model, u) }).catch((err) => a.logger.warn("world plan usage not recorded", { err, worldId: a.world.worldId }));
  }
  if (!r.ok) {
    a.logger.warn("world planning failed; using the template", { worldId: a.world.worldId, reason: r.reason, errors: r.errors.slice(0, 5) });
    return template(r.budget ? FALLBACK_WORLD_BUDGET : FALLBACK_PLANNER);
  }
  const t = r.turn;
  if (r.notes.length) a.logger.info("world plan repaired", { worldId: a.world.worldId, notes: r.notes.slice(0, 8) });
  const meta: PlanMeta = {
    source: "model",
    provider: t.provider,
    model: t.model,
    latencyMs: t.latencyMs,
    firstTokenMs: t.firstTokenMs,
    toolRounds: Math.max(0, t.iterations - 1),
    toolCalls: t.toolCalls.map((c) => ({ name: c.name, ok: c.ok, code: c.code, ms: c.durationMs })),
    usage: { inputTokens: t.usage.inputTokens, outputTokens: t.usage.outputTokens, cacheReadTokens: t.usage.cacheReadTokens, cacheWriteTokens: t.usage.cacheWriteTokens, requests: t.usage.requests },
    requestIds: t.requestIds.filter((x): x is string => !!x),
    fastPath: false,
    contextTokens: 0,
    repairs: [],
  };
  return { pieces: r.pieces, meta, provider: { name: t.provider, ...(t.model ? { model: t.model } : {}) }, fallbackReason: null };
}

export function worldCreatedHook(a: { db: Db; config: ServerConfig; logger: Logger; services: () => WorldServices; orchestrator: AgentOrchestrator }): WorldCreatedHook {
  return async (world, prompt, onStep) => {
    if (!prompt || !prompt.trim()) {
      // A plain starter island still gets its scenery (an empty world stays empty).
      if (!world.startEmpty && sceneryEnabled()) {
        let pc: WorldPiece;
        try {
          pc = sceneryPiece(null);
        } catch (err) {
          a.logger.warn("scenery piece not started", { err, worldId: world.worldId });
          return;
        }
        await createAgentJob(a.db, {
          jobId: createId("job"),
          creatorId: world.ownerId,
          worldId: world.worldId,
          branchId: world.branchId,
          baseRevision: world.revision,
          prompt: "World setup: scenery",
          selection: defaultSelection(world.revision),
          costCategory: pc.plan.costCategory,
          provider: { name: "template" },
          kind: "world_piece",
          groupId: `grp_world_${world.worldId}`.slice(0, 64),
          options: { piece: pc.name, theme: "", role: "owner" },
          idempotencyKey: `world-${world.worldId}-${pc.name}`,
          publicLabel: pc.publicLabel,
          plan: pc.plan,
          planMeta: emptyMeta(),
          produces: pc.plan.produces,
          thread: false,
          deadlineSec: a.config.quotas.jobDeadlineSec,
          maxRetries: WORLD_PIECE_MAX_RETRIES,
        }).catch((err) => a.logger.warn("scenery piece not started", { err, worldId: world.worldId }));
        a.orchestrator.kick();
      }
      return;
    }
    if (a.orchestrator.aiError && a.config.hosted) {
      a.logger.warn("world created from a prompt but the AI provider is not configured", { worldId: world.worldId });
      return;
    }
    const t0 = Date.now();
    const services = a.services();
    const host = await services.registry.acquire(world.worldId, world.branchId);
    let view: WorldView;
    let revision: number;
    try {
      view = new WorldView(host.service.state, null);
      revision = host.service.head.revision;
    } finally {
      await services.registry.release(host);
    }
    await addThreadMessage(a.db, { worldId: world.worldId, branchId: world.branchId, ownerId: world.ownerId, authorKind: "user", body: prompt.slice(0, 2000), jobId: null });
    const groupId = `grp_world_${world.worldId}`.slice(0, 64);
    const create = async (pc: WorldPiece, d: Pick<WorldPiecesDecision, "provider" | "meta">) => {
      const jobId = createId("job");
      await createAgentJob(a.db, {
        jobId,
        creatorId: world.ownerId,
        worldId: world.worldId,
        branchId: world.branchId,
        baseRevision: revision,
        prompt: `World setup: ${pc.name}`,
        selection: defaultSelection(revision),
        costCategory: pc.plan.costCategory,
        provider: d.provider,
        kind: "world_piece",
        groupId,
        options: { piece: pc.name, theme: prompt.slice(0, 200), role: "owner" },
        idempotencyKey: `world-${world.worldId}-${pc.name}`,
        publicLabel: pc.publicLabel,
        plan: pc.plan,
        planMeta: d.meta,
        produces: pc.plan.produces,
        thread: false,
        deadlineSec: a.config.quotas.jobDeadlineSec,
        maxRetries: WORLD_PIECE_MAX_RETRIES,
      });
    };
    // A real model plans the world (seconds): start the sky / weather piece from the prompt's keywords
    // right away so the world visibly changes while the plan is in flight.
    const ai = a.orchestrator.o.ai;
    const modelPlans = !("error" in ai) && ai.provider.id !== "fixture";
    let early: WorldPiece | null = null;
    if (modelPlans) {
      early = earlySkyPiece(prompt);
      if (validatePlan(early.plan, "owner").length === 0) {
        await create(early, { provider: { name: "template" }, meta: { ...emptyMeta(), source: "template" } });
        a.orchestrator.kick();
      } else early = null;
    }
    // Scenery straight away (keyword biome, no model): the island fills while the plan is drawn up.
    let scenery: WorldPiece | null = null;
    // Decoration is optional: any failure here is logged and the world is built without it.
    if (!world.startEmpty && sceneryEnabled()) {
      try {
        scenery = sceneryPiece(prompt);
        if (validatePlan(scenery.plan, "owner").length === 0) {
          await create(scenery, { provider: { name: "template" }, meta: { ...emptyMeta(), source: "template" } });
          a.orchestrator.kick();
        } else scenery = null;
      } catch (err) {
        a.logger.warn("scenery piece not started", { err, worldId: world.worldId });
        scenery = null;
      }
    }
    onStep?.({ key: "wake", label: "Agents waking up", status: "done", ms: Date.now() - t0, detail: early ? "Setting the sky while the plan is drawn up." : null });
    if (modelPlans) onStep?.({ key: "plan", label: "Planning your world", status: "pending", ms: null, detail: "Full planner" });
    const d = await decideWorldPieces({ db: a.db, config: a.config, logger: a.logger, orchestrator: a.orchestrator, world, prompt, view });
    const earlyEnv = early ? envChangesOf(early) : null;
    // The plan's own environment piece runs after the early sky only when it changes something.
    const pieces = d.pieces
      .filter((pc) => !(earlyEnv && pc.name === "environment" && envChangesOf(pc) === earlyEnv) && !(scenery && pc.name === "scenery"))
      .map((pc) => (scenery ? afterScenery(pc) : pc));
    for (const pc of orderPiecesForQueue(pieces)) await create(pc, d);
    const how = d.provider.name === "template" ? (d.fallbackReason ? ` ${d.fallbackReason}` : " [Template: a built-in plan, not an AI model.]") : "";
    const all = [...(early ? [early] : []), ...(scenery ? [scenery] : []), ...pieces];
    await addThreadMessage(a.db, { worldId: world.worldId, branchId: world.branchId, ownerId: world.ownerId, authorKind: "agent", body: `Building your world in ${all.length} pieces: ${all.map((x) => x.name).join(", ")}. Each piece appears as it's ready, and any piece can be retried on its own.${how}`, jobId: null });
    a.orchestrator.kick();
  };
}
