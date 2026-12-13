import { DEFAULT_TERRAIN, createWorldState, quatFromAxisAngleDeg } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DRAGON_DEF,
  HORSE_DEF,
  KART_DEF,
  type MountDef,
  type MountState,
  type MoveInput,
  PhysicsWorld,
  createCharacterState,
  createFlatHeightfield,
  createMountState,
  deltaDeg,
  dismount,
  heightAt,
  initPhysics,
  mount,
  seatRider,
  stepMount,
  yawFromDir,
} from "../src/index.js";
import { DT, addBox, flatWorld, input, run, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

function drive(w: PhysicsWorld, def: MountDef, s: MountState, inp: MoveInput, n: number, each?: (s: MountState) => void): MountState {
  for (let i = 0; i < n; i++) {
    w.step();
    s = stepMount(w, def, s, inp, DT);
    each?.(s);
  }
  return s;
}

/** Autopilot: steer towards the next waypoint; returns laps completed. */
function lapAround(w: PhysicsWorld, def: MountDef, s: MountState, pts: [number, number][], maxTicks: number, extra: Partial<MoveInput> = {}, each?: (s: MountState) => void) {
  let wp = 0;
  let laps = 0;
  for (let i = 0; i < maxTicks && laps < 2; i++) {
    const t = pts[wp] as [number, number];
    const dx = t[0] - s.position[0];
    const dz = t[1] - s.position[2];
    if (Math.hypot(dx, dz) < 5) {
      wp = (wp + 1) % pts.length;
      if (wp === 0) laps++;
      continue;
    }
    const err = deltaDeg(s.yaw, yawFromDir(dx, dz));
    const steer = Math.max(-1, Math.min(1, -err / 25));
    w.step();
    s = stepMount(w, def, s, input({ move: [steer, Math.abs(err) > 60 ? 0.3 : 1], ...extra }), DT);
    each?.(s);
  }
  return { laps, state: s };
}

describe("dragon (flyer)", () => {
  it("respects the altitude band, auto-levels and lands", async () => {
    const w = await flatWorld(0, 1200, 121);
    let d = createMountState(DRAGON_DEF, [0, 20, 0], 0, true);
    let maxAlt = 0;
    d = drive(w, DRAGON_DEF, d, input({ move: [0.3, 1], flyUp: true }), 30 * 25, (s) => (maxAlt = Math.max(maxAlt, s.position[1])));
    expect(maxAlt).toBeLessThan(DRAGON_DEF.maxAltitude + 1.5);
    expect(maxAlt).toBeGreaterThan(DRAGON_DEF.maxAltitude - 3);
    let minAlt = Infinity;
    d = drive(w, DRAGON_DEF, d, input({ move: [-0.3, 1], flyDown: true }), 30 * 20, (s) => (minAlt = Math.min(minAlt, s.position[1])));
    expect(minAlt).toBeGreaterThan(DRAGON_DEF.minAltitude - 0.75);
    d = drive(w, DRAGON_DEF, d, input(), 60);
    expect(Math.abs(d.pitch)).toBeLessThan(1);
    expect(Math.abs(d.roll)).toBeLessThan(1);
    expect(d.grounded).toBe(false);
    d = drive(w, DRAGON_DEF, d, input({ move: [0, -1], flyDown: true }), 30 * 10);
    expect(d.grounded).toBe(true);
    expect(d.position[1]).toBeLessThan(0.2);
    d = drive(w, DRAGON_DEF, d, input({ jump: true }), 1);
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1], flyUp: true }), 60);
    expect(d.grounded).toBe(false);
    expect(d.position[1]).toBeGreaterThan(DRAGON_DEF.minAltitude);
  });

  it("flyVertical: 0 levels off and holds altitude, +/- climbs / dives, -1 lands; flyHover stops in mid-air", async () => {
    const w = await flatWorld(0, 1200, 121);
    let d = createMountState(DRAGON_DEF, [0, 20, 0], 0, true);
    // Climb with the analog axis.
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1], flyVertical: 1 }), 45);
    expect(d.pitch).toBeGreaterThan(DRAGON_DEF.maxPitchDeg - 1);
    expect(d.position[1]).toBeGreaterThan(25);
    // Axis 0 (even with the legacy flyUp still held): auto-levels within ~1 s, then holds altitude.
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1], flyUp: true, flyVertical: 0 }), 30);
    expect(d.pitch).toBe(0);
    const y0 = d.position[1];
    let dev = 0;
    d = drive(w, DRAGON_DEF, d, input({ move: [0.3, 1], flyVertical: 0 }), 300, (s) => (dev = Math.max(dev, Math.abs(s.position[1] - y0))));
    expect(dev).toBeLessThan(0.01);
    expect(d.grounded).toBe(false);
    // Half axis: half pitch.
    d = drive(w, DRAGON_DEF, d, input({ flyVertical: 0.5 }), 30);
    expect(d.pitch).toBeCloseTo(DRAGON_DEF.maxPitchDeg * 0.5, 6);
    expect(d.position[1]).toBeGreaterThan(y0);
    // Hover: brakes to a standstill and holds position and altitude despite inputs.
    d = drive(w, DRAGON_DEF, d, input({ move: [1, 1], sprint: true, flyVertical: 1, flyHover: true }), 60);
    expect(d.speed).toBe(0);
    expect(d.pitch).toBe(0);
    const hold = d.position;
    let hdev = 0;
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1], flyVertical: -1, flyHover: true }), 300, (s) => {
      hdev = Math.max(hdev, Math.hypot(s.position[0] - hold[0], s.position[1] - hold[1], s.position[2] - hold[2]));
    });
    expect(hdev).toBeLessThan(0.01);
    expect(d.grounded).toBe(false);
    // Release hover and dive with -1: descends, then lands on the ground.
    const yd = d.position[1];
    d = drive(w, DRAGON_DEF, d, input({ flyVertical: -1 }), 60);
    expect(d.position[1]).toBeLessThan(yd - 5);
    d = drive(w, DRAGON_DEF, d, input({ move: [0, -1], flyVertical: -1 }), 30 * 20);
    expect(d.grounded).toBe(true);
    expect(d.position[1]).toBeLessThan(0.2);
    // Takes off again with flyVertical > 0.5 (no flyUp / jump).
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1], flyVertical: 1 }), 60);
    expect(d.grounded).toBe(false);
    expect(d.position[1]).toBeGreaterThan(DRAGON_DEF.minAltitude);
  });

  it("can fly laps around a loop of waypoints and is blocked by solids", async () => {
    const w = await flatWorld();
    addBox(w, "tower", { position: [0, 30, 40], half: [3, 30, 3] });
    const pts: [number, number][] = [[40, 0], [40, 60], [-40, 60], [-40, 0]];
    const r = lapAround(w, DRAGON_DEF, createMountState(DRAGON_DEF, [0, 10, 0], 90, true), pts, 30 * 120);
    expect(r.laps).toBe(2);
    // Fly straight into the tower: never ends up inside it.
    let d = createMountState(DRAGON_DEF, [0, 8, 20], 0, true);
    d = drive(w, DRAGON_DEF, d, input({ move: [0, 1] }), 90);
    expect(d.position[2]).toBeLessThan(37 - DRAGON_DEF.radius + 0.1);
  });
});

describe("horse (ground mount)", () => {
  it("is faster than walking and can jump", async () => {
    const w = await flatWorld();
    let h = createMountState(HORSE_DEF, [0, 0.02, 0], 0);
    h = drive(w, HORSE_DEF, h, input(), 10);
    expect(h.grounded).toBe(true);
    const z0 = h.position[2];
    h = drive(w, HORSE_DEF, h, input({ move: [0, 1], sprint: true }), 90);
    const horseDist = h.position[2] - z0;
    let c = settle(w, createCharacterState([10, 0, 0]));
    const cz = c.position[2];
    c = run(w, c, input({ move: [0, 1], sprint: true }), 90);
    expect(horseDist).toBeGreaterThan((c.position[2] - cz) * 1.4);
    let apex = h.position[1];
    h = drive(w, HORSE_DEF, h, input({ jump: true }), 30, (s) => (apex = Math.max(apex, s.position[1])));
    expect(apex).toBeGreaterThan(HORSE_DEF.jumpHeight - 0.1);
    h = drive(w, HORSE_DEF, h, input(), 30);
    expect(h.grounded).toBe(true);
  });
});

describe("arcade vehicle", () => {
  it("laps a waypoint loop, follows terrain and collides with walls", async () => {
    // Laps on a flat course with a ramp to drive over. The ramp rises along +Z (the driving
    // direction of the second leg): its leading edge is buried, its far end ~1.2 m up. (It used to
    // be tilted about Z, which made its leading face a ~0.9 m wall the kart crawled along for ~40 s
    // of simulated time.)
    const course = await flatWorld();
    addBox(course, "ramp", { position: [30, -0.6, 25], half: [6, 1, 6], rotation: quatFromAxisAngleDeg([1, 0, 0], -8) as [number, number, number, number] });
    const pts: [number, number][] = [[30, 0], [30, 50], [-30, 50], [-30, 0]];
    let rampTop = 0;
    let worstDip = 0;
    let fast = false;
    const lapRun = lapAround(course, KART_DEF, createMountState(KART_DEF, [0, 0.02, 0], 90), pts, 30 * 40, {}, (s) => {
      rampTop = Math.max(rampTop, s.position[1]);
      // On flat straights the kart must not hitch: full throttle keeps it near top speed.
      if (s.speed > 15) fast = true;
      const onStraight = s.grounded && s.position[1] < 0.1 && Math.abs(s.position[2] - 50) < 3 && Math.abs(s.position[0]) < 15;
      if (fast && onStraight) worstDip = Math.max(worstDip, 15 - s.speed);
    });
    expect(lapRun.laps).toBe(2);
    expect(rampTop).toBeGreaterThan(0.8); // drove up the ramp
    expect(worstDip).toBeLessThan(1);
    // Terrain following on the generated island (around the flat spawn area).
    const w = await PhysicsWorld.create();
    w.syncFromWorldState(createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN }));
    const sp = w.safeSpawn();
    let k = drive(w, KART_DEF, createMountState(KART_DEF, sp, 0), input(), 15);
    const hf = w.terrain!;
    let worst = 0;
    let grounded = 0;
    const small: [number, number][] = [[sp[0] + 12, sp[2]], [sp[0] + 12, sp[2] + 12], [sp[0], sp[2] + 12], [sp[0], sp[2]]];
    const r = lapAround(w, KART_DEF, k, small, 30 * 60, { sprint: false });
    k = drive(w, KART_DEF, r.state, input({ move: [0.4, 0.6] }), 60, (s) => {
      if (!s.grounded) return;
      grounded++;
      worst = Math.max(worst, Math.abs(s.position[1] - heightAt(hf, s.position[0], s.position[2])));
    });
    expect(grounded).toBeGreaterThan(50);
    expect(worst).toBeLessThan(0.3);
    // Wall.
    const fw = await flatWorld();
    addBox(fw, "wall", { position: [0, 1, 30], half: [10, 1, 0.5] });
    let c = drive(fw, KART_DEF, createMountState(KART_DEF, [0, 0.02, 0], 0), input({ move: [0, 1] }), 150);
    expect(c.position[2]).toBeLessThan(29.5 - KART_DEF.radius + 0.05);
    expect(Math.abs(c.speed)).toBeLessThan(2);
    c = drive(fw, KART_DEF, c, input({ move: [0, -1] }), 30);
    expect(c.speed).toBeLessThan(0);
  });

  it("grip drops on ice: the same steering bends the path far less (slides)", async () => {
    const w = await flatWorld(-1);
    addBox(w, "asphalt", { position: [-40, -0.5, 0], half: [30, 0.5, 80], friction: 1 });
    addBox(w, "ice", { position: [40, -0.5, 0], half: [30, 0.5, 80], friction: 0.05 });
    const travelTurn = (x: number) => {
      let k = createMountState(KART_DEF, [x, 0.02, -60], 0);
      k = drive(w, KART_DEF, k, input(), 5);
      k = { ...k, velocity: [0, 0, 12], speed: 12 }; // same entry speed on both surfaces
      k = drive(w, KART_DEF, k, input({ move: [1, 0.5] }), 30);
      return { travel: Math.abs((Math.atan2(k.velocity[0], k.velocity[2]) * 180) / Math.PI), heading: Math.abs(k.yaw), surface: k.surface };
    };
    const grip = travelTurn(-40);
    const ice = travelTurn(40);
    expect(grip.surface).toBe("solid");
    expect(ice.surface).toBe("ice");
    expect(grip.travel).toBeGreaterThan(45);
    expect(ice.travel).toBeLessThan(grip.travel * 0.5);
    // On ice the nose turns further than the path: a slide.
    expect(ice.heading - ice.travel).toBeGreaterThan(10);
  });
});

describe("mount / dismount", () => {
  it("enforces one rider, seats the rider and dismounts to a safe adjacent spot", async () => {
    const w = await flatWorld();
    addBox(w, "fence", { position: [-1.3, 1, 0], half: [0.2, 1, 3] }); // blocks the right side (yaw 0 → right is -X)
    const c = settle(w, createCharacterState([3, 0, 0]));
    const h = drive(w, HORSE_DEF, createMountState(HORSE_DEF, [0, 0.02, 0], 0), input(), 10);
    const m1 = mount(c, h, [0, 1.6, 0], "alice", "horse1");
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    expect(m1.character.mountId).toBe("horse1");
    expect(m1.mount.riderId).toBe("alice");
    expect(mount(createCharacterState([0, 0, 0]), m1.mount, [0, 1.6, 0], "bob", "horse1")).toEqual({ ok: false, reason: "occupied" });
    const seated = seatRider(m1.character, m1.mount, [0, 1.6, 0]);
    expect(seated.position).toEqual([0, 1.6, 0]);
    const off = dismount(w, seated, m1.mount, { def: HORSE_DEF });
    expect(off.spot).toBe("side");
    expect(off.character.mountId).toBeNull();
    expect(off.mount.riderId).toBeNull();
    expect(off.character.position[0]).toBeGreaterThan(0.5); // left side (+X), the fence side was blocked
    expect(w.isCapsuleFree(off.character.position)).toBe(true);
  });

  it("airborne dismount drops straight down when safe, else to the nearest dry walkable point", async () => {
    await initPhysics();
    const w = new PhysicsWorld();
    const hf = createFlatHeightfield(200, 101, 2, 0);
    // A 30 m wide water basin around x = 40.
    for (let j = 0; j < 101; j++) for (let i = 60; i < 81; i++) (hf.heights as Float32Array)[j * 101 + i] = -6;
    w.setTerrain(hf);
    w.setEnvironment({ waterLevel: 0, weather: { kind: "clear", intensity: 0 } });
    const rider = { ...createCharacterState([0, 0, 0]), mountId: "dragon1" };
    const overLand = { ...createMountState(DRAGON_DEF, [-20, 25, 0], 0, true), riderId: "alice" };
    const a = dismount(w, rider, overLand, { def: DRAGON_DEF });
    expect(a.spot).toBe("below");
    expect(a.character.position[0]).toBeCloseTo(-20, 5);
    expect(a.character.position[1]).toBeCloseTo(2.02, 2);
    const overWater = { ...createMountState(DRAGON_DEF, [40, 25, 0], 0, true), riderId: "alice" };
    expect(w.liquidLevelAt(40, 0)).toBe(0);
    const b = dismount(w, rider, overWater, { def: DRAGON_DEF });
    expect(b.spot).toBe("nearest");
    expect(w.liquidLevelAt(b.character.position[0], b.character.position[2])).toBeNull();
    expect(w.isUnsafe(b.character.position)).toBe(false);
  });
});
