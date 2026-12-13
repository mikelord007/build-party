import { DEFAULT_ENVIRONMENT, DEFAULT_TERRAIN, createWorldState } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CHARACTER_PARAMS,
  InputValidator,
  LAKE_ICE_ID,
  PhysicsWorld,
  createCharacterState,
  flyVerticalAxis,
  generateTerrain,
  heightAt,
  initPhysics,
} from "../src/index.js";
import { DT, flatWorld, input, run, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

describe("frozen lake ice: snag-free across the whole lake", () => {
  // Several island seeds x 8 headings: from 1.2 m inside one shoreline to 1.2 m short of the opposite one.
  const SEEDS = [1, 2, 3, 7];
  const HEADINGS = [0, 45, 90, 135, 180, 225, 270, 315];

  it("the lake ice is one flat cuboid whose top face is the lake surface", async () => {
    const terrain = { ...DEFAULT_TERRAIN, seed: 1 };
    const g = generateTerrain(terrain);
    const w = await PhysicsWorld.create();
    w.syncFromWorldState({ ...createWorldState({ worldId: "wld_test", terrain }), environment: { ...DEFAULT_ENVIRONMENT, lakeFrozen: true } });
    const lake = w.lakeBody!;
    expect(lake.level).toBe(g.landmarks.lakeSurface);
    expect(lake.centre).toEqual([g.landmarks.lakeCentre![0], g.landmarks.lakeCentre![2]]);
    // Exactly the lake level everywhere on the lake disc (no facets, no bulge).
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      const r = lake.radius * (i % 4) * 0.29; // up to 0.87 R (the shoreline is ~R)
      const hit = w.raycast([lake.centre[0] + Math.sin(a) * r, lake.level + 3, lake.centre[1] + Math.cos(a) * r], [0, -1, 0], 6)!;
      expect(hit.id).toBe(LAKE_ICE_ID);
      expect(Math.abs(lake.level + 3 - hit.distance - lake.level)).toBeLessThan(1e-4);
    }
    w.dispose();
  });

  it("a character on ice traction crosses the lake edge to edge in every direction without stops or bumps", async () => {
    for (const seed of SEEDS) {
      const terrain = { ...DEFAULT_TERRAIN, seed };
      const g = generateTerrain(terrain);
      const lm = g.landmarks;
      expect(lm.lakeCentre).not.toBeNull();
      expect(lm.lakeSurface).not.toBeNull();
      const w = await PhysicsWorld.create();
      w.syncFromWorldState({ ...createWorldState({ worldId: "wld_test", terrain }), environment: { ...DEFAULT_ENVIRONMENT, lakeFrozen: true } });
      expect(w.isFrozen).toBe(true);
      const cx = lm.lakeCentre![0];
      const cz = lm.lakeCentre![2];
      const level = lm.lakeSurface!;
      // Distance from the centre to the shoreline (terrain rises above the ice) along a heading.
      const shoreAlong = (fx: number, fz: number): number => {
        for (let d = 0; d < 200; d += 0.25) if (heightAt(g.heightfield, cx + fx * d, cz + fz * d) > level) return d;
        return 200;
      };
      for (const yaw of HEADINGS) {
        const a = (yaw * Math.PI) / 180;
        const fx = Math.sin(a);
        const fz = Math.cos(a);
        const far = shoreAlong(fx, fz) - 1.2;
        const near = shoreAlong(-fx, -fz) - 1.2;
        expect(far + near).toBeGreaterThan(40); // a real crossing (lake diameter ~50 m)
        let s = settle(w, createCharacterState([cx - fx * near, level + 0.3, cz - fz * near], yaw), 10);
        expect(s.surface).toBe("ice");
        const label = `seed ${seed} heading ${yaw}`;
        let prevV = 0;
        let prevY = s.position[1];
        let maxDrop = 0;
        let maxDy = 0;
        let yLo = Infinity;
        let yHi = -Infinity;
        let notIce = 0;
        let airborne = 0;
        let ticks = 0;
        let along = -near;
        // Hold forward + sprint: on ice the speed must only build up (traction 0.08) and never drop.
        while (along < far && ticks < 600) {
          s = run(w, s, input({ move: [0, 1], yawDeg: yaw, sprint: true }), 1);
          ticks++;
          along = (s.position[0] - cx) * fx + (s.position[2] - cz) * fz;
          const v = Math.hypot(s.velocity[0], s.velocity[2]);
          maxDrop = Math.max(maxDrop, prevV - v);
          maxDy = Math.max(maxDy, Math.abs(s.position[1] - prevY));
          yLo = Math.min(yLo, s.position[1] - level);
          yHi = Math.max(yHi, s.position[1] - level);
          if (s.surface !== "ice") notIce++;
          if (!s.grounded) airborne++;
          prevV = v;
          prevY = s.position[1];
        }
        expect(along, label).toBeGreaterThanOrEqual(far); // reached the far edge
        // Never slowed by more than a skin-nudge hitch (< 1.5 % of sprint speed); a snag zeroed the
        // speed in one tick.
        expect(maxDrop, label).toBeLessThan(0.1);
        expect(prevV, label).toBeGreaterThan(DEFAULT_CHARACTER_PARAMS.walkSpeed); // still at speed at the far edge
        // No vertical bumps: feet stay within the Rapier KCC skin jitter (a few cm around the 2 cm
        // skin offset) of the ice top. The faceted 48-gon slab produced 25 cm dips and dead stops.
        expect(maxDy, label).toBeLessThan(0.06);
        expect(yLo, label).toBeGreaterThan(-0.05);
        expect(yHi, label).toBeLessThan(0.08);
        expect(notIce, label).toBe(0);
        // A KCC autostep reacting to a phantom contact can lift the feet ~5 cm for a single tick.
        expect(airborne, label).toBeLessThanOrEqual(2);
      }
      w.dispose();
    }
  });
});

describe("flight: hover and stop in mid-air", () => {
  it("flyVerticalAxis: analog axis wins over the legacy booleans, and is clamped", () => {
    expect(flyVerticalAxis(input({ flyUp: true }))).toBe(1);
    expect(flyVerticalAxis(input({ jump: true }))).toBe(1);
    expect(flyVerticalAxis(input({ flyDown: true }))).toBe(-1);
    expect(flyVerticalAxis(input({ flyUp: true, flyDown: true }))).toBe(0);
    expect(flyVerticalAxis(input({ flyUp: true, flyVertical: 0 }))).toBe(0);
    expect(flyVerticalAxis(input({ flyVertical: -0.4 }))).toBe(-0.4);
    expect(flyVerticalAxis(input({ flyVertical: 3 }))).toBe(1);
  });

  it("with no move and no climb input the flyer stops and holds altitude", async () => {
    const w = await flatWorld();
    let s = settle(w, createCharacterState([0, 0, 0]));
    // Take off and fly forward fast while climbing.
    s = run(w, s, input({ flyUp: true }), 30, { canFly: true });
    s = run(w, s, input({ move: [0, 1], sprint: true, flyUp: true }), 30, { canFly: true });
    expect(s.flying).toBe(true);
    expect(s.velocity[1]).toBeGreaterThan(5);
    // Let go of everything: velocity damps to exactly zero within ~1 s (flyAccel 25 m/s^2).
    s = run(w, s, input(), 30, { canFly: true });
    expect(s.velocity).toEqual([0, 0, 0]);
    const hold = s.position;
    // ... and the altitude (and position) then holds over 10 s of idle ticks.
    let maxDev = 0;
    s = run(w, s, input(), 300, { canFly: true }, (c) => {
      maxDev = Math.max(maxDev, Math.abs(c.position[1] - hold[1]), Math.hypot(c.position[0] - hold[0], c.position[2] - hold[2]));
    });
    expect(s.flying).toBe(true);
    expect(s.grounded).toBe(false);
    expect(maxDev).toBeLessThan(0.02);
    // The same holds with the analog axis at 0 even while the legacy flyUp is still pressed.
    const t = run(w, s, input({ flyUp: true, flyVertical: 0 }), 90, { canFly: true });
    expect(Math.abs(t.position[1] - hold[1])).toBeLessThan(0.02);
  });

  it("flyHover brakes a full-speed flyer to a standstill quickly and holds position despite input", async () => {
    const w = await flatWorld();
    let s = settle(w, createCharacterState([0, 0, 0]));
    s = run(w, s, input({ flyUp: true }), 30, { canFly: true });
    s = run(w, s, input({ move: [1, 1], sprint: true, flyUp: true }), 45, { canFly: true });
    expect(Math.hypot(s.velocity[0], s.velocity[2])).toBeGreaterThan(15);
    // Hover (while still pushing every axis): stops within 0.35 s (60 m/s^2 brake from 18 m/s).
    const hov = input({ move: [1, 1], sprint: true, flyUp: true, jump: true, flyHover: true });
    s = run(w, s, hov, 11, { canFly: true });
    expect(s.velocity).toEqual([0, 0, 0]);
    const hold = s.position;
    let maxDev = 0;
    s = run(w, s, hov, 300, { canFly: true }, (c) => {
      maxDev = Math.max(maxDev, Math.hypot(c.position[0] - hold[0], c.position[1] - hold[1], c.position[2] - hold[2]));
    });
    expect(maxDev).toBeLessThan(0.02);
    expect(s.flying).toBe(true);
    // Hover does not start flight on its own, and grounded characters ignore it.
    const g = settle(w, createCharacterState([5, 0, 5]));
    const h = run(w, g, input({ flyHover: true, move: [0, 1] }), 20, { canFly: true });
    expect(h.flying).toBe(false);
    expect(h.grounded).toBe(true);
    expect(h.position[2]).toBeGreaterThan(6);
  });

  it("analog flyVertical climbs / descends proportionally and lands at -1", async () => {
    const w = await flatWorld();
    let s = settle(w, createCharacterState([0, 0, 0]));
    // flyVertical > 0.5 takes off on its own.
    s = run(w, s, input({ flyVertical: 1 }), 30, { canFly: true });
    expect(s.flying).toBe(true);
    const y0 = s.position[1];
    s = run(w, s, input({ flyVertical: 0.5 }), 60, { canFly: true });
    expect(s.velocity[1]).toBeCloseTo(DEFAULT_CHARACTER_PARAMS.flyVerticalSpeed * 0.5, 9);
    expect(s.position[1]).toBeGreaterThan(y0 + 5);
    // Small positive values do not take off from the ground.
    const g = settle(w, createCharacterState([8, 0, 0]));
    expect(run(w, g, input({ flyVertical: 0.4 }), 10, { canFly: true }).flying).toBe(false);
    // -1 descends and lands (leaves flight on touchdown).
    s = run(w, s, input({ flyVertical: -1 }), 150, { canFly: true });
    expect(s.flying).toBe(false);
    expect(s.grounded).toBe(true);
    expect(s.position[1]).toBeLessThan(0.1);
  });

  it("the server input validator rejects malformed / out-of-range flight fields and passes valid ones", () => {
    const v = new InputValidator();
    const base = { ...input(), seq: 1, dt: DT, interact: false };
    let seq = 1;
    const at = () => 1 + seq * DT;
    for (const bad of [{ flyVertical: 1.0001 }, { flyVertical: -2 }, { flyVertical: Number.NaN }, { flyVertical: Number.POSITIVE_INFINITY }, { flyVertical: "1" }, { flyVertical: null }, { flyHover: 1 }, { flyHover: "true" }]) {
      seq++;
      expect(v.accept({ ...base, seq, ...(bad as object) } as typeof base, at())).toEqual({ ok: false, reason: "fly-input-invalid" });
    }
    for (const good of [{}, { flyVertical: 0 }, { flyVertical: -1 }, { flyVertical: 1 }, { flyVertical: 0.3, flyHover: true }, { flyHover: false }]) {
      seq++;
      const r = v.accept({ ...base, seq, ...good }, at() + 1);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.input).toMatchObject(good);
    }
  });
});
