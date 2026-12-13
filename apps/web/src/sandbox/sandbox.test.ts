import { describe, expect, it } from "vitest";
import { createId, type ClientProposal } from "@buildparty/protocol";
import { createSandbox } from "./index";
import { stepWalker, createWalkerState, WALKER_TUNING } from "./walker";
import { getTerrain } from "../engine/terrainCache";
import { DEFAULT_TERRAIN } from "@buildparty/protocol";
import { heightAt } from "@buildparty/simulation";

const identity = { id: "usr_local", name: "Sam", look: { body: "bean", hat: "party", face: "dots", colourSlot: 1 }, role: "owner" } as const;

function moveProposal(sb: ReturnType<typeof createSandbox>, id: string, dx: number): ClientProposal {
  const e = sb.world.worldState.entities[id]!;
  const ctx = sb.world.context();
  return {
    schemaVersion: 1,
    operationId: createId("operation"),
    worldId: ctx.worldId,
    branchId: ctx.branchId,
    baseRevision: ctx.baseRevision,
    label: `Move ${e.name}`,
    reads: [],
    changes: [{ op: "move", id, transform: { ...e.transform, position: [e.transform.position[0] + dx, e.transform.position[1], e.transform.position[2]] }, before: { parent: e.parent, transform: e.transform } }],
  } as ClientProposal;
}

describe("sandbox", () => {
  it("seeds a valid fixture world with castle hierarchy and instanced batches", () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const snap = sb.world.snapshot();
    expect(snap.entities.length).toBeGreaterThan(10);
    const east = snap.entities.find((e) => e.name === "East tower");
    expect(east?.parent).toBe("ent_castle");
    const pines = snap.instanceBatches.find((b) => b.batchId === "forest-pines");
    expect(pines && pines.matrices.length / 16).toBeGreaterThan(20);
    // Seeding is not on the local user's undo stack.
    expect(sb.world.undoState().canUndo).toBe(false);
  });

  it("applies a move through the protocol engine and undoes / redoes it per user", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const events: string[] = [];
    sb.world.subscribe((e) => events.push(e.type));
    const x0 = sb.world.worldState.entities["ent_market"]!.transform.position[0];
    const r = await sb.world.propose(moveProposal(sb, "ent_market", 2));
    expect(r.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_market"]!.transform.position[0]).toBeCloseTo(x0 + 2);
    expect(events).toContain("entity.update");
    expect(sb.world.undoState()).toMatchObject({ canUndo: true, undoLabel: "Move Market stall" });
    const u = await sb.world.undo();
    expect(u.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_market"]!.transform.position[0]).toBeCloseTo(x0);
    expect(sb.world.undoState().canRedo).toBe(true);
    const rr = await sb.world.redo();
    expect(rr.ok).toBe(true);
    expect(sb.world.worldState.entities["ent_market"]!.transform.position[0]).toBeCloseTo(x0 + 2);
  });

  it("rejects a stale move as a conflict", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } } });
    const stale = moveProposal(sb, "ent_market", 1);
    await sb.world.propose(moveProposal(sb, "ent_market", 3));
    const r = await sb.world.propose({ ...stale, operationId: createId("operation") });
    expect(r.ok).toBe(false);
  });

  it("changes weather with an undoable env.set", async () => {
    const sb = createSandbox({ identity: { ...identity, look: { ...identity.look } }, fixtures: false });
    const r = await sb.setWeather("snow", 0.8);
    expect(r.ok).toBe(true);
    expect(sb.world.worldState.environment.weather).toEqual({ kind: "snow", intensity: 0.8 });
    await sb.world.undo();
    expect(sb.world.worldState.environment.weather.kind).toBe("clear");
  });
});

describe("temporary walker", () => {
  const t = getTerrain(DEFAULT_TERRAIN);
  const hf = t.heightfield;
  const spawn = t.landmarks.spawn;
  const frame = (over: Partial<Parameters<typeof stepWalker>[1]> = {}) => ({ seq: 0, dt: 1 / 30, move: [0, 1] as [number, number], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, ...over });

  it("walks forward along +Z at yaw 0 and stays on the ground", () => {
    let s = createWalkerState([spawn[0], spawn[1], spawn[2]]);
    for (let i = 0; i < 30; i++) s = stepWalker(s, frame(), hf, 0);
    expect(s.position[2]).toBeGreaterThan(spawn[2] + 2);
    expect(Math.abs(s.position[1] - Math.max(heightAt(hf, s.position[0], s.position[2]), -WALKER_TUNING.wadeDepth))).toBeLessThan(0.4);
  });

  it("strafes right towards -X at yaw 0 (right-handed, +Z forward)", () => {
    let s = createWalkerState([spawn[0], spawn[1], spawn[2]]);
    for (let i = 0; i < 20; i++) s = stepWalker(s, frame({ move: [1, 0] }), hf, 0);
    expect(s.position[0]).toBeLessThan(spawn[0] - 1);
  });

  it("jumps and lands", () => {
    let s = createWalkerState([spawn[0], spawn[1], spawn[2]]);
    s = stepWalker(s, frame({ move: [0, 0], jump: true }), hf, 0);
    expect(s.grounded).toBe(false);
    let peak = s.position[1];
    for (let i = 0; i < 60; i++) {
      s = stepWalker(s, frame({ move: [0, 0] }), hf, 0);
      peak = Math.max(peak, s.position[1]);
    }
    expect(peak).toBeGreaterThan(spawn[1] + 1);
    expect(s.grounded).toBe(true);
  });
});
