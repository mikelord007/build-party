/**
 * Design review P0-01 / P0-02 on the server, with the FIXTURE provider (deterministic rules, not a
 * model), real PostgreSQL, the real worker bundle and the real commit service:
 * - new builds land in front of the requesting player, clear of every known avatar, and the job
 *   result carries world bounds for the client to frame;
 * - failures carry a stable code + category, one human message without coordinates or ids, the
 *   technical text in details, and no repair of a failed job reads as a success.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorldState, worldBounds } from "@buildparty/protocol";
import { WorldView } from "../src/orchestrator/world-view.js";
import { solidBoxesOf } from "../src/orchestrator/tools.js";
import { failureCategory, hasIdsOrCoords, humanFailureMessage, jobErrorFor, stripIdsAndCoords } from "../src/orchestrator/failure-copy.js";
import { as, newGuest } from "./helpers.js";
import { events, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";

type V3 = [number, number, number];

/** Digits with a decimal point, coordinate tuples or id-like tokens. */
const LEAK = /\d+\.\d+|\(\s*-?\d+\s*,|[a-z]+[-_][0-9a-f]{6,}/i;

describe("failure copy (unit)", () => {
  it("maps codes to stable categories", () => {
    expect(failureCategory("outsideTerrain")).toBe("offIsland");
    expect(failureCategory("placementOverlap")).toBe("noRoom");
    expect(failureCategory("noClearSpot")).toBe("noRoom");
    expect(failureCategory("check_entranceUsable")).toBe("checkFailed");
    expect(failureCategory("agentUnavailable")).toBe("aiUnavailable");
    expect(failureCategory("highCostConfirmationRequired")).toBe("needsConfirmation");
    expect(failureCategory("dailySpendUser")).toBe("budget");
    expect(failureCategory("somethingNew")).toBe("internal");
  });

  it("writes one human sentence without coordinates or ids, keeping the raw text in details", () => {
    const off = jobErrorFor({ code: "outsideTerrain", message: "position (36.0, 609.1) is outside the island", retryable: true, stepId: "house" });
    expect(off).toMatchObject({ code: "outsideTerrain", category: "offIsland", retryable: true, details: { technical: "position (36.0, 609.1) is outside the island", stepId: "house" } });
    expect(off.message).toBe("That spot is off the edge of the island. Mark a spot on the ground and try again.");

    const overlap = jobErrorFor({ code: "placementOverlap", message: "the house would overlap Castle (castle-43138f8ff9), Gate towers (towers-9f8e7d6c5b)", retryable: true, details: { overlaps: [{ id: "castle-43138f8ff9", name: "Castle" }, { id: "towers-9f8e7d6c5b", name: "Gate towers" }], position: [36, 4, 609.1] } });
    expect(overlap.message).toBe("There isn't room there: it would overlap Castle and Gate towers. Pick another spot or move them.");
    expect(overlap.details?.names).toEqual(["Castle", "Gate towers"]);
    expect(overlap.details?.technical).toContain("castle-43138f8ff9");

    const parsed = jobErrorFor({ code: "placementOverlap", message: "the house would overlap Castle (castle-43138f8ff9)", retryable: true });
    expect(parsed.message).toBe("There isn't room there: it would overlap Castle. Pick another spot or move Castle.");

    for (const [code, msg] of [
      ["check_entranceUsable", "entrance of castle-43138f8ff9 blocked by tree_0a1b2c3d4e at (12.5, 3.0, -4.25)"],
      ["planInvalid", "The plan could not be validated: step house (generateStructure): place.at bad"],
      ["proposalInvalid", "The change was rejected: entity house-1a2b3c4d5e already exists"],
      ["ai_output_invalid", "The planner failed (output_invalid)."],
      ["internal", "Something went wrong while running this job."],
      ["dependencyMissing", "nothing tagged 'castle' exists and no job is building one"],
      ["highCostConfirmationRequired", "This plan would start 3 expensive generations (about $0.30). Retry with confirmHighCost to go ahead."],
    ] as const) {
      const e = jobErrorFor({ code, message: msg, retryable: true });
      expect(e.message.length).toBeGreaterThan(0);
      expect(e.message.length).toBeLessThanOrEqual(200);
      expect(hasIdsOrCoords(e.message)).toBe(false);
      expect(e.message).not.toMatch(/\(\s*-?\d+(\.\d+)?\s*,/);
      expect(e.message).not.toMatch(/[a-z]+[-_][0-9a-f]{6,}/i);
      expect(e.details?.technical).toBe(msg);
    }
    expect(humanFailureMessage("dependencyMissing", "nothing tagged 'castle' exists and no job is building one")).toMatch(/no castle here yet/);
    expect(humanFailureMessage("highCostConfirmationRequired", "This plan would start 3 expensive generations (about $0.30).")).toMatch(/several costly generations \(about \$0\.30\)/);
  });

  it("strips coordinate tuples and id suffixes", () => {
    expect(stripIdsAndCoords("position (36.0, 609.1) is outside the island")).toBe("position is outside the island");
    expect(stripIdsAndCoords("would overlap Castle (castle-43138f8ff9).")).toBe("would overlap Castle.");
    expect(hasIdsOrCoords("Castle (castle-43138f8ff9)")).toBe(true);
    expect(hasIdsOrCoords("There isn't room there.")).toBe(false);
  });
});

describe("placement resolution (unit; shared by the fixture, Anthropic and OpenAI plans)", () => {
  const state = createWorldState({ worldId: "wld_place" });
  const sel = (player: V3, yaw: number, others: V3[] = [], hit: V3 | null = null) => ({ ...selection({ revision: 0, hit, player: { position: player, facingYawDeg: yaw } }), otherAvatars: others.map((position) => ({ position })) }) as never;

  it("`player` without a relation means in front of the player, half the footprint + 6 m away", () => {
    const v = new WorldView(state, sel([10, 0, 10], 90), new Map());
    const p = v.resolvePlacement({ at: "player" }, { footprintRadius: 7 });
    expect(p.position[0]).toBeCloseTo(10 + 13, 3);
    expect(p.position[2]).toBeCloseTo(10, 3);
    // Without a footprint (non-build callers) the ref keeps its old meaning.
    expect(v.resolvePlacement({ at: "player" }).position[0]).toBeCloseTo(10, 3);
  });

  it("pushes a build off any avatar standing in its footprint (pointed spot or in front)", () => {
    const v = new WorldView(state, sel([0, 0, 0], 0, [[0, 0, 13]]), new Map());
    const p = v.resolvePlacement({ at: "player" }, { footprintRadius: 7 });
    expect(p.movedForAvatars).toBe(true);
    for (const a of v.avatars) expect(Math.hypot(a[0] - p.position[0], a[2] - p.position[2])).toBeGreaterThanOrEqual(9 - 1e-6);
    const onMe = new WorldView(state, sel([20, 0, 20], 180, [], [20, 0, 20]), new Map()).resolvePlacement({ at: "hit" }, { footprintRadius: 5 });
    expect(Math.hypot(onMe.position[0] - 20, onMe.position[2] - 20)).toBeGreaterThanOrEqual(7 - 1e-6);
  });

  it("includes live avatars from the orchestrator hook", () => {
    const v = new WorldView(state, sel([0, 0, 0], 0), new Map(), [[0, 0, 13]]);
    expect(v.avatars).toHaveLength(2);
    expect(v.avatarShiftFor([{ min: [-3, 0, 10], max: [3, 5, 16] }])).not.toEqual([0, 0]);
    expect(v.avatarShiftFor([{ min: [30, 0, 30], max: [33, 5, 33] }])).toEqual([0, 0]);
  });
});

let s: AgentServer;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

async function newWorld(title = "Placement World") {
  const owner = await newGuest(s.baseUrl, "Owner");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title });
  expect(w.status).toBe(201);
  return { owner, worldId: w.body.worldId as string, revision: w.body.revision as number };
}

/** XZ point inside the box grown by `m`. */
function insideXZ(b: { min: readonly number[]; max: readonly number[] }, p: readonly number[], m = 1): boolean {
  return p[0]! > b.min[0]! - m && p[0]! < b.max[0]! + m && p[2]! > b.min[2]! - m && p[2]! < b.max[2]! + m;
}

describe("P0-02: new builds land in front of the player, clear of avatars, with result bounds", () => {
  it("a house with no target goes in front of the player, misses another avatar standing there, and reports its bounds", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const sp = lm.spawn!;
    const me: V3 = [sp[0], sp[1], sp[2]];
    // A friend stands exactly where "half the footprint + 6 m in front of me" would put the house.
    const friend: V3 = [sp[0], sp[1], sp[2] + 13];
    const sel = { ...selection({ revision, player: { position: me, facingYawDeg: 0 } }), otherAvatars: [{ position: friend }] };
    const { jobId, r } = await submit(s.baseUrl, owner, worldId, { prompt: "build a house", selection: sel, baseRevision: revision });
    expect(r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"]);
    const { state } = await stateOf(s, worldId);
    const roots: string[] = job.result.roots;
    expect(roots.length).toBeGreaterThan(0);
    for (const id of roots) {
      const b = worldBounds(state, id);
      expect(insideXZ(b, me)).toBe(false);
      expect(insideXZ(b, friend)).toBe(false);
    }
    // In front of the player (facing +Z).
    const house = state.entities[roots[0]!]!;
    expect(house.transform.position[2] - me[2]).toBeGreaterThan(5);

    const bounds = job.result.bounds;
    expect(bounds).toBeTruthy();
    // Bounds frame the solid build (not an approach path), and sit inside the roots' whole boxes.
    const exp = solidBoxesOf(state, roots);
    expect(exp.length).toBeGreaterThan(0);
    const whole = roots.map((id) => worldBounds(state, id));
    for (let i = 0; i < 3; i++) {
      expect(bounds.min[i]).toBeGreaterThanOrEqual(Math.min(...whole.map((b) => b.min[i]!)) - 0.01);
      expect(bounds.max[i]).toBeLessThanOrEqual(Math.max(...whole.map((b) => b.max[i]!)) + 0.01);
    }
    for (let i = 0; i < 3; i++) {
      expect(bounds.min[i]).toBeCloseTo(Math.min(...exp.map((b) => b.min[i]!)), 1);
      expect(bounds.max[i]).toBeCloseTo(Math.max(...exp.map((b) => b.max[i]!)), 1);
      expect(bounds.center[i]).toBeCloseTo((bounds.min[i] + bounds.max[i]) / 2, 1);
    }
    expect(bounds.radius).toBeGreaterThan(1);
    const ev = await events(s.baseUrl, owner, worldId, jobId);
    const done = ev.events.find((e) => e.kind === "done");
    expect(done?.payload.bounds).toEqual(bounds);
  }, 240_000);

  it("a prefab placed at the player (no target) never contains the player", async () => {
    const { owner, worldId, revision } = await newWorld();
    const lm = await landmarks(s, worldId);
    const sp = lm.spawn!;
    const me: V3 = [sp[0] + 4, sp[1], sp[2] - 3];
    const sel = selection({ revision, player: { position: me, facingYawDeg: 90 } });
    const { jobId } = await submit(s.baseUrl, owner, worldId, { prompt: "place a dragon", selection: sel, baseRevision: revision });
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"]);
    const { state } = await stateOf(s, worldId);
    for (const id of job.result.roots as string[]) {
      const b = worldBounds(state, id);
      expect(insideXZ(b, me)).toBe(false);
      // facing 90 deg = +X: the dragon is ahead on X.
      expect((b.min[0] + b.max[0]) / 2).toBeGreaterThan(me[0]);
    }
    expect(job.result.bounds).toMatchObject({ min: expect.any(Array), max: expect.any(Array), center: expect.any(Array), radius: expect.any(Number) });
  }, 180_000);
});

describe("P0-01: failure payloads", () => {
  it("off-island build fails with a stable code, a human message, technical details and no successful repair", async () => {
    const { owner, worldId, revision } = await newWorld();
    const sel = selection({ revision, hit: [3000, 0, 3000] });
    const { jobId } = await submit(s.baseUrl, owner, worldId, { prompt: "build a house here", selection: sel, baseRevision: revision });
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["failed"]);
    expect(job.error.code).toBe("outsideTerrain");
    expect(job.error.category).toBe("offIsland");
    expect(job.error.message).toBe("That spot is off the edge of the island. Mark a spot on the ground and try again.");
    expect(job.error.message).not.toMatch(LEAK);
    expect(job.error.details.technical).toMatch(/outside the island/);
    expect(job.error.details.stepId).toBe("house");

    // The fixture repair tried to move it; none of those repairs may read as a success.
    const repairs = job.planner.repairs as Array<{ action: string; outcome?: string }>;
    expect(repairs.length).toBeGreaterThan(0);
    for (const rp of repairs) expect(rp.outcome).toBe("failed");

    const ev = await events(s.baseUrl, owner, worldId, jobId);
    const failedStatus = ev.events.filter((e) => e.kind === "status" && e.payload.status === "failed").at(-1)!;
    expect(failedStatus.payload.error.message).not.toMatch(LEAK);
    expect((failedStatus.payload.repairs as Array<{ outcome: string }>).every((x) => x.outcome === "failed")).toBe(true);
    expect(ev.events.some((e) => e.kind === "repairOutcome" && e.payload.outcome === "succeeded")).toBe(false);
    for (const e of ev.events.filter((x) => x.kind === "step" && x.payload.status === "failed")) {
      expect(e.payload.message).not.toMatch(LEAK);
      expect(e.payload.category).toBe("offIsland");
      expect(e.payload.technical).toMatch(/outside the island/);
    }
    const thread = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/agent/thread`);
    const mine = (thread.body.messages as Array<{ author: string; body: string; jobId?: string }>).filter((m) => m.author === "agent");
    expect(mine.at(-1)?.body).toBe("I couldn't finish that.");
    for (const m of mine) expect(m.body).not.toMatch(/\(\s*-?\d+(\.\d+)?\s*,/);
  }, 180_000);
});
