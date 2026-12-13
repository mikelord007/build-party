import { DEFAULT_RULES, DEFAULT_TERRAIN, createWorldState, quatFromAxisAngleDeg } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CHARACTER_PARAMS,
  InputValidator,
  PhysicsWorld,
  canFly,
  createCharacterState,
  exceedsSpeed,
  hashCharacterState,
  heightAt,
  initPhysics,
  packCharacterState,
  stepCharacter,
  unpackCharacterState,
} from "../src/index.js";
import { DT, addBox, flatWorld, input, run, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

describe("character controller: ground", () => {
  it("walks on the generated island terrain following the ground", async () => {
    const w = await PhysicsWorld.create();
    w.syncFromWorldState(createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN }));
    const hf = w.terrain!;
    let s = createCharacterState(w.safeSpawn());
    s = settle(w, s);
    expect(s.grounded).toBe(true);
    let maxErr = 0;
    let groundedTicks = 0;
    const start = s.position;
    // Walk 6 s in a square-ish path.
    for (const yaw of [0, 90, 180, 270]) {
      s = run(w, s, input({ move: [0, 1], yawDeg: yaw }), 45, {}, (c) => {
        if (c.grounded) {
          groundedTicks++;
          maxErr = Math.max(maxErr, Math.abs(c.position[1] - heightAt(hf, c.position[0], c.position[2])));
        }
      });
    }
    expect(groundedTicks).toBeGreaterThan(170);
    expect(maxErr).toBeLessThan(0.2);
    expect(Math.hypot(s.position[0] - start[0], s.position[2] - start[2])).toBeLessThan(3);
  });

  it("is blocked by a wall box", async () => {
    const w = await flatWorld();
    addBox(w, "wall", { position: [0, 1.5, 5], half: [3, 1.5, 0.25] });
    let s = settle(w, createCharacterState([0, 0, 0]));
    s = run(w, s, input({ move: [0, 1] }), 90);
    const r = DEFAULT_CHARACTER_PARAMS.radius;
    expect(s.position[2]).toBeLessThan(4.75 - r + 0.01);
    expect(s.position[2]).toBeGreaterThan(4.75 - r - 0.1);
    expect(Math.abs(s.velocity[2])).toBeLessThan(0.5);
  });

  it("climbs a 0.25 m step and is stopped by a 0.6 m ledge", async () => {
    const w = await flatWorld();
    addBox(w, "step", { position: [0, 0.125, 6], half: [2, 0.125, 2] });
    addBox(w, "ledge", { position: [10, 0.3, 6], half: [2, 0.3, 2] });
    let s = settle(w, createCharacterState([0, 0, 0]));
    s = run(w, s, input({ move: [0, 1] }), 45);
    expect(s.position[2]).toBeGreaterThan(5);
    expect(s.position[1]).toBeGreaterThan(0.24);
    let t = settle(w, createCharacterState([10, 0, 0]));
    t = run(w, t, input({ move: [0, 1] }), 60);
    expect(t.position[2]).toBeLessThan(4 - 0.3);
    expect(t.position[1]).toBeLessThan(0.05);
  });

  it("does not slide on a gentle slope but slides on a steep one", async () => {
    const w = await flatWorld(-20);
    addBox(w, "gentle", { position: [0, 0, 0], half: [6, 0.5, 6], rotation: quatFromAxisAngleDeg([1, 0, 0], 12) as [number, number, number, number] });
    addBox(w, "steep", { position: [30, 0, 0], half: [6, 0.5, 6], rotation: quatFromAxisAngleDeg([1, 0, 0], 55) as [number, number, number, number] });
    let g = settle(w, createCharacterState([0, 2, 0]), 30);
    const g0 = g.position;
    g = run(w, g, input(), 90);
    expect(g.grounded).toBe(true);
    expect(Math.hypot(g.position[0] - g0[0], g.position[1] - g0[1], g.position[2] - g0[2])).toBeLessThan(0.02);
    let st = run(w, createCharacterState([30, 2, 0]), input(), 10);
    const s0 = st.position;
    st = run(w, st, input(), 30);
    expect(Math.hypot(st.position[0] - s0[0], st.position[2] - s0[2])).toBeGreaterThan(1);
    expect(st.position[1]).toBeLessThan(s0[1] - 1);
  });

  it("jumps to the configured height within tolerance and lands", async () => {
    const w = await flatWorld();
    let s = settle(w, createCharacterState([0, 0, 0]));
    const y0 = s.position[1];
    let apex = y0;
    let landedAt = -1;
    s = run(w, s, input({ jump: true }), 1);
    for (let i = 0; i < 60; i++) {
      w.step();
      s = stepCharacter(w, s, input({ jump: true }), DT); // held: must not re-trigger
      apex = Math.max(apex, s.position[1]);
      if (s.grounded && landedAt < 0) landedAt = i;
    }
    expect(apex - y0).toBeGreaterThan(DEFAULT_CHARACTER_PARAMS.jumpHeight - 0.05);
    expect(apex - y0).toBeLessThan(DEFAULT_CHARACTER_PARAMS.jumpHeight + 0.02);
    expect(landedAt).toBeGreaterThan(5);
    expect(s.grounded).toBe(true);
    expect(Math.abs(s.position[1] - y0)).toBeLessThan(0.03);
  });

  it("allows a coyote-time jump just after walking off a ledge", async () => {
    const w = await flatWorld(-10);
    addBox(w, "plat", { position: [0, -0.5, 0], half: [2, 0.5, 2] });
    let s = settle(w, createCharacterState([0, 0, 0]));
    let left = -1;
    for (let i = 0; i < 60 && left < 0; i++) {
      s = run(w, s, input({ move: [0, 1] }), 1);
      if (!s.grounded) left = i;
    }
    expect(left).toBeGreaterThan(0);
    s = run(w, s, input({ move: [0, 1], jump: true }), 1);
    expect(s.velocity[1]).toBeGreaterThan(5);
  });

  it("ice gives a much longer stopping distance than grass", async () => {
    const w = await flatWorld(-5);
    addBox(w, "grass", { position: [0, -0.5, 0], half: [5, 0.5, 40], friction: 0.8 });
    addBox(w, "ice", { position: [20, -0.5, 0], half: [5, 0.5, 40], friction: 0.05 });
    const stopDist = (x: number) => {
      let s = settle(w, createCharacterState([x, 0, -30]));
      s = run(w, s, input({ move: [0, 1] }), 90);
      const z0 = s.position[2];
      s = run(w, s, input(), 120);
      expect(Math.hypot(s.velocity[0], s.velocity[2])).toBeLessThan(0.01);
      return { d: s.position[2] - z0, surface: s.surface };
    };
    const grass = stopDist(0);
    const ice = stopDist(20);
    expect(ice.surface).toBe("ice");
    expect(grass.d).toBeLessThan(0.5);
    expect(ice.d).toBeGreaterThan(grass.d * 5);
  });
});

describe("character controller: flight, clamps, kill plane, serialisation", () => {
  it("flight obeys the grant", async () => {
    const w = await flatWorld();
    const s0 = settle(w, createCharacterState([0, 0, 0]));
    const denied = run(w, s0, input({ flyUp: true }), 30, { canFly: canFly(DEFAULT_RULES, false) });
    expect(denied.flying).toBe(false);
    expect(denied.position[1]).toBeLessThan(0.1);
    const granted = run(w, s0, input({ flyUp: true }), 30, { canFly: canFly({ flightAllowed: false }, true) });
    expect(granted.flying).toBe(true);
    expect(granted.position[1]).toBeGreaterThan(3);
    // Revoking mid-air drops the character.
    const revoked = run(w, granted, input(), 60, { canFly: false });
    expect(revoked.flying).toBe(false);
    expect(revoked.grounded).toBe(true);
    // Rules default allow; flyDown lands.
    expect(canFly(DEFAULT_RULES)).toBe(true);
    const landed = run(w, granted, input({ flyDown: true }), 60, { canFly: true });
    expect(landed.flying).toBe(false);
    expect(landed.grounded).toBe(true);
  });

  it("speed clamp: impossible inputs are rejected or clamped", async () => {
    const v = new InputValidator();
    const base = { ...input({ move: [1, 1] }), seq: 1, dt: DT, interact: false };
    const a = v.accept(base, 1);
    expect(a.ok).toBe(true);
    if (a.ok) expect(Math.hypot(a.input.move[0], a.input.move[1])).toBeCloseTo(1, 10);
    expect(v.accept({ ...base, seq: 1 }, 1.1)).toEqual({ ok: false, reason: "seq-not-increasing" });
    expect(v.accept({ ...base, seq: 2, dt: 0.25 }, 1.1)).toEqual({ ok: false, reason: "dt-out-of-range" });
    // Speed hack: 60 inputs' worth of time claimed within 0.2 s of real time.
    let rejected = 0;
    for (let i = 0; i < 60; i++) if (!v.accept({ ...base, seq: 10 + i }, 1.2).ok) rejected++;
    expect(rejected).toBeGreaterThan(40);
    // An injected absurd velocity is clamped by the step.
    const w = await flatWorld();
    const s = settle(w, createCharacterState([0, 0, 0]));
    const fast = run(w, { ...s, velocity: [300, 0, 0], grounded: false }, input(), 1);
    expect(Math.hypot(fast.velocity[0], fast.velocity[2])).toBeLessThanOrEqual(DEFAULT_CHARACTER_PARAMS.maxHorizontalSpeed + 1e-9);
    expect(exceedsSpeed([0, 0, 0], [5, 0, 0], DT, 20)).toBe(true);
    expect(exceedsSpeed([0, 0, 0], [0.5, 0, 0], DT, 20)).toBe(false);
  });

  it("falling off the world respawns at a safe spawn", async () => {
    const w = await flatWorld(0, 40, 21);
    w.setSpawnPoint([0, 0, 0]);
    let s = createCharacterState([100, -200, 0]); // outside the 40 m terrain square
    s = run(w, s, input(), 1);
    expect(s.teleports).toBe(1);
    expect(w.isCapsuleFree(s.position)).toBe(true);
    expect(s.position[1]).toBeGreaterThan(-0.1);
  });

  it("packs and unpacks state exactly", async () => {
    const w = await flatWorld();
    let s = settle(w, createCharacterState([1.25, 0, -3.5], 33));
    s = run(w, s, input({ move: [0.3, 1], sprint: true }), 7);
    const back = unpackCharacterState(JSON.parse(JSON.stringify(packCharacterState(s))));
    expect(back).toEqual(s);
    expect(hashCharacterState(back)).toBe(hashCharacterState(s));
  });
});
