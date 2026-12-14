/**
 * World creation from a prompt: the owner's agent builds the starter world in independent,
 * individually retryable pieces, sharing one undo group; pieces wait for each other's tags like
 * any cross-job dependency.
 *
 * - With a real AI provider (anthropic / openai) the pieces come from ONE strict-schema planning
 *   call on the person's prompt (world-plan.ts), labelled with that provider and model.
 * - In fixture mode, and as the labelled fallback when model planning fails, built-in template
 *   pieces are used (provider "template", no model call). Templates are keyword-sensitive for the
 *   Home examples (castle island, snowy race, dragon keep-away, pirate cove).
 */
import { createId, type SelectionContext } from "@buildparty/protocol";
import type { Theme } from "@buildparty/procgen";
import type { ServerConfig } from "../config/config.js";
import type { Db } from "../db/db.js";
import { recordUsage } from "../db/repos/usage.js";
import { estimateCostMicros } from "../ai/models.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import type { WorldCreatedHook } from "../world/starter.js";
import { spreadPoints, trackSite } from "./fixture-planner.js";
import type { AgentOrchestrator } from "./orchestrator.js";
import { validatePlan } from "./orchestrator.js";
import type { Plan, PlanStep } from "./plan.js";
import { addThreadMessage, type PlanMeta } from "./store.js";
import { createAgentJob, spendCapCrossed } from "./submit.js";
import { applyTheme, environmentChanges, planWorldWithModel, type WorldPiece, type WorldPlan } from "./world-plan.js";
import { WorldView } from "./world-view.js";

export type { WorldPiece } from "./world-plan.js";

const s = (id: string, tool: PlanStep["tool"], label: string, args: unknown, dependsOn: string[] = [], waitFor: string | null = null): PlanStep => ({ id, tool, label, argsJson: JSON.stringify(args), dependsOn, waitFor });
const targs = (o: Record<string, unknown>) => Object.entries(o).map(([name, value]) => ({ name, valueJson: JSON.stringify(value) }));

function piece(reply: string, intent: Plan["intent"], produces: string[], steps: PlanStep[], costCategory: Plan["costCategory"] = "standard"): Plan {
  return { reply, intent, costCategory, clarification: null, affectedEntityIds: [], produces, steps, successConditions: [], preview: false };
}

/** Which built-in template a prompt maps to (keywords of the Home examples; castle island otherwise). */
export type WorldTemplateKind = "castle" | "snowRace" | "dragon" | "pirate";

export function worldTemplateKind(prompt: string): WorldTemplateKind {
  const p = prompt.toLowerCase();
  if (/\b(pirates?|cove|ships?|boats?|harbou?r|anchors?|sail\w*)\b/.test(p)) return "pirate";
  if (/\b(sled\w*|sledg\w*|toboggan\w*|ski\w*|race|races|racing|track)\b/.test(p)) return "snowRace";
  if (/\bdragons?\b/.test(p)) return "dragon";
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

function piratePieces(_p: string, view: WorldView): WorldPiece[] {
  const l = view.terrain.landmarks;
  const theme: Theme = "tropical";
  const out: WorldPiece[] = [envPiece(ENV({ timeOfDay: 11, skyZenith: "#3FA8E8", waterColour: "#1FB8B0" }), theme)];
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

/**
 * Template plans for the starter world (no model call). Keyword-sensitive for the Home examples so
 * a pirate, snowy-race, dragon or castle prompt each gives a visibly different world.
 */
export function worldPieces(prompt: string, view: WorldView): WorldPiece[] {
  const p = prompt.toLowerCase();
  const kind = worldTemplateKind(p);
  const out = kind === "pirate" ? piratePieces(p, view) : kind === "snowRace" ? snowRacePieces(p, view) : kind === "dragon" ? dragonPieces(p, view) : castlePieces(p, view);
  return out.filter((x) => validatePlan(x.plan, "owner").length === 0);
}

export function defaultSelection(revision: number): SelectionContext {
  return { revision, capturedAt: Date.now(), camera: { position: [0, 80, -160], rotation: [0, 0, 0, 1], fovDeg: 60 }, ray: null, hit: null, selected: [], markedGround: null, paintedRegion: null, groupSelection: null, player: null };
}

const emptyMeta = (): PlanMeta => ({ source: "template", provider: "template", model: null, latencyMs: 0, firstTokenMs: null, toolRounds: 0, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 }, requestIds: [], fastPath: false, contextTokens: 0, repairs: [] });

/** Rough upper bound of one world-planning call (USD), checked against the daily caps first. */
const WORLD_PLAN_COST_USD = 0.25;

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
  const over = await spendCapCrossed(a.db, a.config, { userId: a.world.ownerId, addUsd: WORLD_PLAN_COST_USD }).catch(() => null);
  if (over) return template("today's agent budget is used up");
  const r = await planWorldWithModel({ ai, prompt: a.prompt, view: a.view });
  if (r.turn) {
    const u = r.turn.usage;
    await recordUsage(a.db, { jobId: `wplan_${a.world.worldId}`.slice(0, 64), category: "ai:world-plan", userId: a.world.ownerId, worldId: a.world.worldId, provider: r.turn.provider, inputTokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens, outputTokens: u.outputTokens, estimatedCostMicros: estimateCostMicros(r.turn.provider, r.turn.model, u) }).catch((err) => a.logger.warn("world plan usage not recorded", { err, worldId: a.world.worldId }));
  }
  if (!r.ok) {
    a.logger.warn("world planning failed; using the template", { worldId: a.world.worldId, reason: r.reason, errors: r.errors.slice(0, 5) });
    return template(r.reason);
  }
  const t = r.turn;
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
  return async (world, prompt) => {
    if (!prompt || !prompt.trim()) return;
    if (a.orchestrator.aiError && a.config.hosted) {
      a.logger.warn("world created from a prompt but the AI provider is not configured", { worldId: world.worldId });
      return;
    }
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
    const d = await decideWorldPieces({ db: a.db, config: a.config, logger: a.logger, orchestrator: a.orchestrator, world, prompt, view });
    const groupId = `grp_world_${world.worldId}`.slice(0, 64);
    for (const pc of d.pieces) {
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
      });
    }
    const how = d.provider.name === "template" ? (d.fallbackReason ? ` I couldn't plan it with the AI model (${d.fallbackReason}), so I'm using a built-in template instead.` : " [Template: a built-in plan, not an AI model.]") : "";
    await addThreadMessage(a.db, { worldId: world.worldId, branchId: world.branchId, ownerId: world.ownerId, authorKind: "agent", body: `Building your world in ${d.pieces.length} pieces: ${d.pieces.map((x) => x.name).join(", ")}. Each piece appears as it's ready, and any piece can be retried on its own.${how}`, jobId: null });
    a.orchestrator.kick();
  };
}
