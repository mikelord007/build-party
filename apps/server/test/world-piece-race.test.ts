/**
 * Live bug (Dec 2026, world "A tropical island with a fishing village and a kart race."):
 * - the race track piece levelled its ~100 x 90 m footprint, so it parked as a preview waiting for
 *   Apply ("it reshapes a large area of terrain"); the karts and the race round wait for the `track`
 *   tag, and a preview did not count as "building" it, so both failed with dependencyMissing;
 * - the village and the dock were both placed at landmark:beach0; the dock's boats committed inside
 *   the village footprint during the village build (twice), so the village ended in `conflict` and
 *   the market waiting for it failed;
 * - every player appeared facing +Z (yaw 0), on many seeds straight into the hill.
 */
import { describe, expect, it } from "vitest";
import { parseActArgs } from "../src/orchestrator/plan.js";
import { mayAutoRebuild, previewReasons, sanitizeStepArgs, stepsWithCurrentArgs, WORLD_PIECE_MAX_RETRIES } from "../src/orchestrator/orchestrator.js";
import { sanitizeRecipeParams } from "../src/orchestrator/world-plan.js";
import type { PlanStep } from "../src/orchestrator/plan.js";
import { blockedAngle, spawnFacingYaw, spawnYawFor } from "../src/rooms/spawn-facing.js";
import { generateStarterWorld, seedFromId } from "../src/world/starter.js";
import { generateTerrain, heightAt } from "@buildparty/simulation";
import type { WorldState } from "@buildparty/protocol";

/** The exact step the model planned for the track piece in the live world. */
const LIVE_TRACK_ARGS = '{"kind":"race-track","params":{"points":[[-40,-20],[0,-35],[40,-15],[35,25],[0,35],[-35,20]],"width":10,"checkpoints":5,"startSlots":8,"barriers":true,"theme":"tropical"},"place":{"at":"landmark:forest0"}}';

/** Live run #2 (Dec 2026): the model planned `size: "medium"`; the recipe wants a number. */
const LIVE_TRACK_ARGS_2 = '{"kind":"race-track","params":{"size":"medium","width":10,"checkpoints":5,"barriers":false,"startSlots":8,"theme":"tropical"},"place":{"at":"landmark:forest0"}}';

describe("race track params the recipe rejects", () => {
  it("the live args fail as planned, and pass once the rejected param is dropped", () => {
    const params = JSON.parse(LIVE_TRACK_ARGS_2).params as Record<string, unknown>;
    const fixed = sanitizeRecipeParams("race-track", params);
    expect(fixed.size).toBeUndefined();
    expect(fixed).toMatchObject({ width: 10, checkpoints: 5, barriers: false, startSlots: 8, theme: "tropical" });
  });

  it("valid params (points, theme) are left untouched", () => {
    const params = JSON.parse(LIVE_TRACK_ARGS).params as Record<string, unknown>;
    expect(sanitizeRecipeParams("race-track", params)).toBe(params);
  });

  it("a repair's generateStructure args are sanitised; other tools pass through", () => {
    const out = JSON.parse(sanitizeStepArgs("generateStructure", LIVE_TRACK_ARGS_2));
    expect(out.params.size).toBeUndefined();
    expect(out.place).toEqual({ at: "landmark:forest0" });
    expect(parseActArgs("generateStructure", JSON.stringify(out)).ok).toBe(true);
    expect(sanitizeStepArgs("placePrefab", '{"x":1}')).toBe('{"x":1}');
  });

  it("the repair model sees the args earlier repairs set, not the planned ones", () => {
    const steps = [
      { id: "trk", tool: "generateStructure", label: "Track", argsJson: LIVE_TRACK_ARGS_2, dependsOn: [] },
      { id: "rch", tool: "simulate", label: "Check", argsJson: "{}", dependsOn: ["trk"] },
    ] as unknown as PlanStep[];
    const repaired = '{"kind":"race-track","params":{"size":60}}';
    const out = stepsWithCurrentArgs(steps, { trk: repaired });
    expect(out[0]!.argsJson).toBe(repaired);
    expect(out[1]!.argsJson).toBe("{}");
    expect(stepsWithCurrentArgs(steps)).toEqual(steps);
  });
});

describe("world-creation race track", () => {
  it("the live track step levels the ground (levelGround defaults on), which flags a large terrain edit", () => {
    const r = parseActArgs("generateStructure", LIVE_TRACK_ARGS);
    expect(r.ok).toBe(true);
    expect((r as { value: { levelGround: boolean } }).value.levelGround).toBe(true);
  });

  it("a world piece whose track levels a large area commits without waiting for Apply", () => {
    // Checkpoint flags of the live track job: t = generateStructure, d = trackDriveable simulate.
    const flags = [{ largeTerrain: true }, {}];
    expect(previewReasons({ kind: "world_piece", askedPreview: false, planPreview: false, flags, costCategory: "standard" })).toEqual([]);
    expect(previewReasons({ kind: "world_piece", askedPreview: false, planPreview: true, flags, costCategory: "standard" })).toEqual([]);
  });

  it("a player's own request still asks before reshaping a large area", () => {
    expect(previewReasons({ kind: "prompt", askedPreview: false, planPreview: false, flags: [{ largeTerrain: true }], costCategory: "standard" })).toEqual(["it reshapes a large area of terrain"]);
  });

  it("world pieces still ask for deletions, expensive generation and explicit confirmation", () => {
    const r = previewReasons({ kind: "world_piece", askedPreview: false, planPreview: false, flags: [{ destructive: true, expensive: true, needsConfirmation: true }], costCategory: "expensive" });
    expect(r).toEqual(["it removes objects", "it uses expensive generation", "it needs your confirmation", "it is expensive"]);
  });
});

describe("conflicts between world-creation pieces", () => {
  it("a world piece rebuilds itself on the latest world until one retry is left for the person", () => {
    const m = WORLD_PIECE_MAX_RETRIES;
    // Live: the village conflicted at retryCount 0 and again at 1, then stopped in `conflict`.
    expect(mayAutoRebuild({ kind: "world_piece", retryCount: 0, maxRetries: m })).toBe(true);
    expect(mayAutoRebuild({ kind: "world_piece", retryCount: 1, maxRetries: m })).toBe(true);
    expect(mayAutoRebuild({ kind: "world_piece", retryCount: m - 1, maxRetries: m })).toBe(false);
  });

  it("player jobs keep exactly one automatic rebuild", () => {
    expect(mayAutoRebuild({ kind: "prompt", retryCount: 0, maxRetries: 2 })).toBe(true);
    expect(mayAutoRebuild({ kind: "prompt", retryCount: 1, maxRetries: 2 })).toBe(false);
  });
});

describe("spawn facing", () => {
  const flat = () => 0;
  const spawn = [0, 0, 0] as const;

  it("faces the world's builds", () => {
    const yaw = spawnFacingYaw({ ground: flat, spawn, interest: [{ x: 40, z: 0, weight: 20 }] });
    expect(yaw).toBeCloseTo(90, 5);
  });

  it("falls back to the village site when nothing is built yet", () => {
    const yaw = spawnFacingYaw({ ground: flat, spawn, interest: [], fallback: [0, -30] });
    expect(yaw).toBeCloseTo(180, 5);
  });

  it("turns away from a hill rising right in front, even when the builds are behind it", () => {
    // A hill along +Z (rising 1 m per metre from 10 m out), the builds beyond it.
    const hill = (_x: number, z: number) => (z > 10 ? z - 10 : 0);
    expect(blockedAngle(hill, spawn, 0)).toBeGreaterThan(30);
    const yaw = spawnFacingYaw({ ground: hill, spawn, interest: [{ x: 0, z: 80, weight: 30 }] });
    expect(blockedAngle(hill, spawn, yaw)).toBeLessThanOrEqual(8);
  });

  it("on generated starter islands the first view is open ground", () => {
    for (const id of ["wld_n64g0t7x4kgtbvk5drjx", "wld_xr4303cnmz5t92v9a2vh", "wld_aaaa1111bbbb2222cccc", "wld_spawn_test_0004"]) {
      const st = generateStarterWorld({ worldId: id, seed: seedFromId(id) });
      const g = generateTerrain(st.descriptor);
      const state = { terrain: { descriptor: st.descriptor, edits: [] }, entities: {} } as unknown as WorldState;
      const yaw = spawnYawFor(state, st.spawn);
      const ground = (x: number, z: number) => heightAt(g.heightfield, x, z);
      const best = Math.min(...Array.from({ length: 24 }, (_, i) => blockedAngle(ground, st.spawn, i * 15)));
      // Open whenever any open heading exists.
      if (best <= 8) expect(blockedAngle(ground, st.spawn, yaw), id).toBeLessThanOrEqual(8);
    }
  });
});
