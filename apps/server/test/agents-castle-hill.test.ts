/**
 * "Build a castle on that hill" through the personal-agent pipeline (FIXTURE planner: deterministic
 * rules, not a model) with the real worker: generateStructure places the castle on the hilltop facing
 * the player (standing in the village) and the orchestrator commits ALL of placement's site works
 * (foundation flatten, graded approach ramp, path paint) with the castle. The entranceUsable check
 * must PASS (no "couldn't confirm" note), and a player then walks over the wire (player.input, one
 * input per server tick) from the village up the ramp, over the drawbridge, into the courtyard of the
 * committed world. Each leg's budget is in server ticks (inputs the room simulated), not wall-clock
 * time, so a loaded machine is slower but not flakier. Only the start position uses the teleport seam.
 */
import { buildTerrain, heightAt } from "@buildparty/simulation";
import { resolveAnchor } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest } from "./helpers.js";
import { events, landmarks, selection, startAgentServer, stateOf, submit, waitJob, type AgentServer } from "./agents-helpers.js";
import { charOf, type GameClient, place, type V3, walkToTicks } from "./gameplay-helpers.js";
import { joinWorld } from "./world-helpers.js";

let s: AgentServer;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

describe("castle on the hill (agent job, fixture planner, real worker)", () => {
  it("commits the graded approach, passes entranceUsable, and a player walks village -> ramp -> bridge -> courtyard", async () => {
    const owner = await newGuest(s.baseUrl, "Owner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Castle Hill" });
    expect(w.status).toBe(201);
    const worldId = w.body.worldId as string;
    const revision = w.body.revision as number;
    const lm = await landmarks(s, worldId);
    const hill = lm.hilltop!;
    const village = (lm.villageSite ?? lm.spawn)!;

    const sel = selection({ revision, hit: [hill[0], hill[1], hill[2]], player: { position: [village[0], village[1], village[2]], facingYawDeg: 0 } });
    const { jobId, r } = await submit(s.baseUrl, owner, worldId, { prompt: "build a castle on that hill", selection: sel, baseRevision: revision });
    expect(r.status).toBe(202);
    const job = await waitJob(s.baseUrl, owner, worldId, jobId, ["applied"], 240_000);
    expect(job.planner.source).toBe("fixture");
    const notes = (job.result.notes as string[]).join(" ");
    expect(notes).not.toMatch(/couldn't confirm/);

    const ev = await events(s.baseUrl, owner, worldId, jobId);
    const checks = ev.events.filter((e) => e.kind === "step" && e.payload.stepId === "check-entrance" && e.payload.check);
    expect(checks.length).toBeGreaterThan(0);
    const last = checks[checks.length - 1]!.payload.check;
    expect(last.test).toBe("entranceUsable");
    expect(last.pass, JSON.stringify(last)).toBe(true);
    expect(last.metrics.entered).toBeTruthy();

    // Committed world: castle plus every proposed site edit.
    const { state: st } = await stateOf(s, worldId);
    const castles = Object.values(st.entities).filter((e) => e.parent === null && e.tags.includes("castle"));
    expect(castles).toHaveLength(1);
    const castle = castles[0]!;
    const kinds = st.terrain.edits.map((e) => e.edit.kind);
    expect(kinds).toEqual(expect.arrayContaining(["flatten", "ramp", "paint"]));
    const ramp = st.terrain.edits.find((e) => e.edit.kind === "ramp")!.edit as { from: V3; to: V3 };
    // The draped approach path is part of the generated castle.
    expect(Object.values(st.entities).some((e) => e.parent !== null && /approach/.test(`${e.id} ${e.name ?? ""}`))).toBe(true);

    const anchor = (name: string): V3 => {
      const a = resolveAnchor(st, castle.id, name);
      expect(a, name).not.toBeNull();
      return [a!.position[0], a!.position[1], a!.position[2]];
    };
    const entrance = anchor("entrance"), gateInside = anchor("gateInside"), courtyard = anchor("courtyard");

    // Walk it over the wire.
    const joined = await joinWorld(s, owner, worldId);
    await joined.next("world.snapshot", undefined, 10_000);
    const A = Object.assign(joined, { guest: owner, userId: owner.userId, sessionId: joined.room.sessionId, seq: 1 }) as GameClient;
    const hf = buildTerrain(st.terrain.descriptor, st.terrain.edits).heightfield;
    await place(A, [village[0], heightAt(hf, village[0], village[2]) + 0.3, village[2]], 600);
    // Budgets in server ticks at 30 Hz (same simulated time as the former 60 / 20 / 15 / 15 s windows).
    const route: [string, V3, number][] = [
      ["ramp foot", ramp.to, 1_800],
      ["entrance (ramp top)", entrance, 600],
      ["gate passage", gateInside, 450],
      ["courtyard", courtyard, 450],
    ];
    for (const [label, target, maxTicks] of route) {
      const r = await walkToTicks(A, target, maxTicks, label === "courtyard" ? 1.5 : 2.0);
      const c = charOf(A).position as V3;
      expect(r.done, `${label}: player stopped at ${c.map((v) => v.toFixed(2)).join(", ")} after ${r.ticks} ticks (target ${target.map((v) => v.toFixed(2)).join(", ")})`).toBe(true);
    }
    const end = charOf(A).position as V3;
    expect(Math.hypot(end[0] - courtyard[0], end[2] - courtyard[2])).toBeLessThan(1.5);
    expect(Math.abs(end[1] - courtyard[1])).toBeLessThan(1.0);
  }, 600_000);
});
