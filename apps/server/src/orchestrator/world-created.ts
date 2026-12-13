/**
 * World creation from a prompt: the owner's agent builds the starter world in independent,
 * individually retryable pieces (sky/weather, castle, village, forest, lake dressing). Each piece is
 * an ordinary agent job with a template plan (no model call), sharing one undo group; the forest
 * waits for the castle like any cross-job dependency.
 */
import { createId, type SelectionContext } from "@buildparty/protocol";
import type { ServerConfig } from "../config/config.js";
import type { Db } from "../db/db.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import type { WorldCreatedHook } from "../world/starter.js";
import type { AgentOrchestrator } from "./orchestrator.js";
import { validatePlan } from "./orchestrator.js";
import type { Plan, PlanStep } from "./plan.js";
import { addThreadMessage, type PlanMeta } from "./store.js";
import { createAgentJob } from "./submit.js";
import { WorldView } from "./world-view.js";

const s = (id: string, tool: PlanStep["tool"], label: string, args: unknown, dependsOn: string[] = [], waitFor: string | null = null): PlanStep => ({ id, tool, label, argsJson: JSON.stringify(args), dependsOn, waitFor });

function piece(reply: string, intent: Plan["intent"], produces: string[], steps: PlanStep[], costCategory: Plan["costCategory"] = "standard"): Plan {
  return { reply, intent, costCategory, clarification: null, affectedEntityIds: [], produces, steps, successConditions: [], preview: false };
}

export interface WorldPiece {
  name: string;
  publicLabel: string;
  plan: Plan;
}

/** Template plans for the starter world, themed by simple keywords of the creation prompt. */
export function worldPieces(prompt: string, view: WorldView): WorldPiece[] {
  const p = prompt.toLowerCase();
  const l = view.terrain.landmarks;
  const out: WorldPiece[] = [];
  const snowy = /\b(snow\w*|winter\w*|icy|ice|frozen)\b/.test(p);
  const night = /\b(night|moon|dark|spooky)\b/.test(p);
  out.push({
    name: "environment",
    publicLabel: "Setting the sky and weather",
    plan: piece("Setting the sky and weather.", "environment", [], [s("sky", "setEnvironment", "Setting the sky and weather", { changes: [{ field: "timeOfDay", value: night ? 21.5 : 10 }, { field: "weather.kind", value: snowy ? "snow" : "clear" }] })], "free"),
  });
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
    out.push({
      name: "village",
      publicLabel: "Building a village",
      plan: piece("Building a small village.", "build", ["village"], [s("village", "generateStructure", "Building a small village", { kind: "village", params: { houses: 6, radius: 25 }, place: { at: "landmark:villageSite" }, name: "Village", levelGround: false })]),
    });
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
  return out.filter((x) => validatePlan(x.plan, "owner").length === 0);
}

export function defaultSelection(revision: number): SelectionContext {
  return { revision, capturedAt: Date.now(), camera: { position: [0, 80, -160], rotation: [0, 0, 0, 1], fovDeg: 60 }, ray: null, hit: null, selected: [], markedGround: null, paintedRegion: null, groupSelection: null, player: null };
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
    let pieces: WorldPiece[];
    let revision: number;
    try {
      const view = new WorldView(host.service.state, null);
      pieces = worldPieces(prompt, view);
      revision = host.service.head.revision;
    } finally {
      await services.registry.release(host);
    }
    const groupId = `grp_world_${world.worldId}`.slice(0, 64);
    const meta: PlanMeta = { source: "template", provider: "template", model: null, latencyMs: 0, firstTokenMs: null, toolRounds: 0, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 }, requestIds: [], fastPath: false, contextTokens: 0, repairs: [] };
    await addThreadMessage(a.db, { worldId: world.worldId, branchId: world.branchId, ownerId: world.ownerId, authorKind: "user", body: prompt.slice(0, 2000), jobId: null });
    for (const pc of pieces) {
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
        provider: { name: "template" },
        kind: "world_piece",
        groupId,
        options: { piece: pc.name, theme: prompt.slice(0, 200), role: "owner" },
        idempotencyKey: `world-${world.worldId}-${pc.name}`,
        publicLabel: pc.publicLabel,
        plan: pc.plan,
        planMeta: meta,
        produces: pc.plan.produces,
        thread: false,
        deadlineSec: a.config.quotas.jobDeadlineSec,
      });
    }
    await addThreadMessage(a.db, { worldId: world.worldId, branchId: world.branchId, ownerId: world.ownerId, authorKind: "agent", body: `Building your world in ${pieces.length} pieces: ${pieces.map((x) => x.name).join(", ")}. Each piece appears as it's ready, and any piece can be retried on its own.`, jobId: null });
    a.orchestrator.kick();
  };
}
