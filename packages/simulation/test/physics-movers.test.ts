import { DEFAULT_ENVIRONMENT, DEFAULT_TERRAIN, type Entity, type WorldState, createWorldState, quatFromYawDeg } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DYNAMIC_FLAGS,
  DynamicInterpolator,
  DynamicRegistry,
  PhysicsWorld,
  createCharacterState,
  createDynamicObject,
  hashDynamic,
  hingePose,
  initPhysics,
  packDynamic,
  periodicPose,
  poseAt,
  stepCharacter,
  tweenDone,
  unpackDynamic,
} from "../src/index.js";
import { DT, addBox, boxEntity, flatWorld, input, run, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

function flatState(entities: Entity[], extra: Partial<WorldState> = {}): WorldState {
  return { ...createWorldState({ worldId: "wld_test", terrain: { ...DEFAULT_TERRAIN, sizeMetres: 128, resolution: 65, generator: { kind: "flat", version: 1, params: {} } }, entities }), ...extra };
}

/** Drawbridge-like deck: hinge at the entity origin, deck along +Z, top at y = origin. */
function deck(id: string, position: [number, number, number], len = 8, extra: Partial<Entity> = {}): Entity {
  const e = boxEntity(id, { position, half: [1.5, 0.15, len / 2] });
  return {
    ...e,
    bounds: { min: [-1.5, -0.3, 0], max: [1.5, 0, len] },
    collision: { shape: { kind: "box", halfExtents: [1.5, 0.15, len / 2], centre: [0, -0.15, len / 2] }, mode: "solid", friction: 0.6, kinematic: true },
    ...extra,
  };
}

describe("syncFromWorldState honours pending, collision.kinematic and lakeFrozen", () => {
  it("pending entities (flag or tag) get no collider; kinematic entities are movers from the start", async () => {
    const w = await PhysicsWorld.create();
    const ghost = { ...boxEntity("ghost", { position: [5, 1, 5], half: [1, 1, 1] }), pending: true };
    const bridge = deck("bridge", [0, 0.3, 0]);
    w.syncFromWorldState(flatState([ghost, bridge]));
    expect(w.hasEntity("ghost")).toBe(false);
    expect(w.isKinematic("bridge")).toBe(true);
    // Becoming real adds the collider.
    w.syncFromWorldState(flatState([{ ...ghost, pending: false, version: 2 }, bridge]));
    expect(w.hasEntity("ghost")).toBe(true);
  });

  it("a driven mover keeps its gameplay pose across authored syncs; release returns to the authored pose", async () => {
    const w = await PhysicsWorld.create();
    const b = deck("bridge", [0, 0.3, 0]);
    w.syncFromWorldState(flatState([b]));
    w.step();
    const raised = hingePose(w.getAuthoredPose("bridge")!, [1, 0, 0], -80);
    w.setKinematicTarget("bridge", raised);
    w.step();
    expect(w.isDriven("bridge")).toBe(true);
    // An unrelated authored edit (version bump of the bridge itself, e.g. a colour change).
    w.syncFromWorldState(flatState([{ ...b, version: 2 }]));
    w.step();
    expect(w.getEntityPose("bridge")!.rotation[0]).toBeCloseTo(raised.rotation[0], 6);
    w.releaseKinematic("bridge");
    w.step();
    expect(w.getEntityPose("bridge")!.rotation).toEqual([0, 0, 0, 1]);
  });

  it("lakeFrozen true/false/auto applies from the authored environment; the overlay layers on top and thaws safely", async () => {
    const w = await PhysicsWorld.create();
    const base = createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN });
    w.syncFromWorldState({ ...base, environment: { ...DEFAULT_ENVIRONMENT, lakeFrozen: true } });
    expect(w.isFrozen).toBe(true);
    w.syncFromWorldState({ ...base, environment: { ...DEFAULT_ENVIRONMENT, lakeFrozen: "auto" } });
    expect(w.isFrozen).toBe(false);
    w.syncFromWorldState({ ...base, environment: { ...DEFAULT_ENVIRONMENT, weather: { kind: "snow", intensity: 0.9 }, lakeFrozen: false } });
    expect(w.isFrozen).toBe(false);
    // Transient overlay: freeze for the round, then thaw with a character standing on the ice.
    w.syncFromWorldState({ ...base, environment: DEFAULT_ENVIRONMENT });
    const r = w.setEnvironmentOverlay({ lakeFrozen: true, weather: { kind: "snow", intensity: 1 } });
    expect(r.froze).toBe(true);
    expect(w.effectiveEnvironment.weather.kind).toBe("snow");
    const lake = w.lakeBody!;
    let s = settle(w, createCharacterState([lake.centre[0], lake.level + 0.5, lake.centre[1]]), 30);
    expect(s.surface).toBe("ice");
    w.setCharacter("p1", s);
    // A later authored sync keeps the overlay.
    w.syncFromWorldState({ ...base, environment: { ...DEFAULT_ENVIRONMENT, timeOfDay: 14 } });
    expect(w.isFrozen).toBe(true);
    const thaw = w.setEnvironmentOverlay(null);
    expect(thaw.thawed).toBe(true);
    expect(thaw.relocated).toEqual(["p1"]);
    s = w.getCharacter("p1") as typeof s;
    expect(w.isUnsafe(s.position)).toBe(false);
  });
});

describe("hinged kinematic movers (drawbridge)", () => {
  it("lowered: a character walks across a gap; raised: the bridge blocks the gateway", async () => {
    const w = await flatWorld(0);
    // A moat: two plateaus 2 m high with a 6 m gap; the bridge spans the gap at plateau height.
    addBox(w, "bankA", { position: [0, 1, -10], half: [4, 1, 6] });
    addBox(w, "bankB", { position: [0, 1, 12], half: [4, 1, 6] });
    // Walls either side of the gateway on bank A so the only way through is the bridge opening.
    addBox(w, "wallL", { position: [-3.25, 4, -4.25], half: [1.75, 2, 0.25] });
    addBox(w, "wallR", { position: [3.25, 4, -4.25], half: [1.75, 2, 0.25] });
    const b = deck("bridge", [0, 2, -4], 10);
    w.upsertEntity(b, b.transform, { kinematic: true });
    w.step();
    let s = settle(w, createCharacterState([0, 2.05, -12]));
    expect(s.grounded).toBe(true);
    // Walk forward (+Z) for 5 s: across the bridge to bank B.
    s = run(w, s, input({ move: [0, 1] }), 150);
    expect(s.position[2]).toBeGreaterThan(7);
    expect(s.position[1]).toBeGreaterThan(1.9);

    // Raise the bridge (82 deg) over 2.5 s, then try to walk back through the gateway.
    const base = w.getAuthoredPose("bridge")!;
    const tween = { startTick: 0, durationTicks: 75, easing: "linear" as const, from: base, to: base, angle: { base, axis: [1, 0, 0] as [number, number, number], pivot: [0, 0, 0] as [number, number, number], fromDeg: 0, toDeg: -82 } };
    for (let t = 1; t <= 75; t++) {
      w.setKinematicTarget("bridge", poseAt(tween, t));
      w.step();
    }
    expect(tweenDone(tween, 75)).toBe(true);
    const top = w.raycast([0, 20, -3], [0, -1, 0], 30)!;
    expect(top.id).toBe("bridge"); // deck now stands up in the gateway
    s = run(w, s, input({ move: [0, 1], yawDeg: 180 }), 150);
    // Blocked: never got back onto bank A (z < -4 at plateau height); stuck in the moat at its wall.
    expect(s.position[2]).toBeGreaterThan(-4);
    expect(s.position[1]).toBeLessThan(1);
    expect(w.isCapsuleFree(s.position)).toBe(true);
    // Lower it again with the character below it in the moat: it is moved out, never left inside.
    for (let t = 1; t <= 75; t++) {
      w.setKinematicTarget("bridge", poseAt({ ...tween, angle: { ...tween.angle, fromDeg: -82, toDeg: 0 } }, t));
      w.step();
      s = stepCharacter(w, s, input(), DT);
      // (isCapsuleFree lifts the probe 1 cm; the hinge corner above the moat wall leaves ~2 cm of headroom.)
      expect(w.isCapsuleFree([s.position[0], s.position[1] - 0.012, s.position[2]]), `t=${t} pos=${s.position.map((x) => x.toFixed(2))}`).toBe(true);
    }
    // Either still in the moat or relocated onto walkable ground: never inside, never below ground.
    expect(s.position[1]).toBeGreaterThan(-0.05);
  });

  it("a character standing on a slowly rotating bridge is carried and never ends up inside it", async () => {
    const w = await flatWorld(0);
    const b = deck("bridge", [0, 3, 0], 10);
    w.upsertEntity(b, b.transform, { kinematic: true });
    w.step();
    let s = settle(w, createCharacterState([0, 3.05, 6]));
    expect(s.grounded).toBe(true);
    expect(s.platformId).toBe("bridge");
    const base = w.getAuthoredPose("bridge")!;
    // Lower the outer end by 12 deg (positive rotation about +X tips +Z downwards).
    for (let t = 1; t <= 60; t++) {
      w.setKinematicTarget("bridge", hingePose(base, [1, 0, 0], (12 * t) / 60));
      w.step();
      s = stepCharacter(w, s, input(), DT);
      expect(w.isCapsuleFree(s.position), `t=${t} pos=${s.position.map((x) => x.toFixed(2))}`).toBe(true);
    }
    // The deck point under the character dropped about 6 * sin(12deg) = 1.25 m; the character rode it down.
    expect(s.position[1]).toBeLessThan(2.3);
    expect(s.position[1]).toBeGreaterThan(1.3);
    expect(s.grounded).toBe(true);
    // Now raise it steeply (to -60 deg): the character slides / is pushed but is never inside the deck
    // and never falls through it.
    for (let t = 1; t <= 90; t++) {
      w.setKinematicTarget("bridge", hingePose(base, [1, 0, 0], 12 - (72 * t) / 90));
      w.step();
      s = stepCharacter(w, s, input(), DT);
      expect(w.isCapsuleFree(s.position), `t=${t} pos=${s.position.map((x) => x.toFixed(2))}`).toBe(true);
    }
    s = run(w, s, input(), 60);
    expect(w.isCapsuleFree(s.position)).toBe(true);
    expect(s.position[1]).toBeGreaterThan(-0.1);
  });

  it("periodic poses (spin / swing / slide) are deterministic and periodic", () => {
    const base = { position: [1, 2, 3] as [number, number, number], rotation: quatFromYawDeg(30) as [number, number, number, number] };
    const a = periodicPose(base, "spin", { axis: [0, 1, 0], periodTicks: 90 }, 17);
    const b = periodicPose(base, "spin", { axis: [0, 1, 0], periodTicks: 90 }, 17 + 90);
    expect(a).toEqual(b);
    const sl = periodicPose(base, "slide", { axis: [0, 1, 0], periodTicks: 60, offset: [4, 0, 0] }, 30);
    expect(Math.hypot(sl.position[0] - base.position[0], sl.position[2] - base.position[2])).toBeCloseTo(4, 6);
  });
});

describe("dynamic object registry and interpolation", () => {
  it("packs compactly, diffs by version and hashes deterministically", () => {
    const reg = new DynamicRegistry();
    const v0 = reg.currentVersion;
    const d = createDynamicObject("dragon", "mount", [1, 2, 3]);
    reg.upsert(d);
    reg.upsert(createDynamicObject("bridge", "mover", [0, 0, 0]));
    expect(reg.list().map((o) => o.id)).toEqual(["bridge", "dragon"]);
    const v1 = reg.currentVersion;
    reg.update("dragon", (o) => {
      o.riderId = "s1";
      o.flags |= DYNAMIC_FLAGS.ridden;
    });
    expect(reg.changedSince(v1)).toEqual({ changed: ["dragon"], removed: [] });
    reg.remove("bridge");
    expect(reg.changedSince(v0).removed).toEqual(["bridge"]);
    const packed = packDynamic(reg.get("dragon")!);
    expect(packed).toHaveLength(16);
    expect(JSON.stringify(packed).length).toBeLessThan(120);
    const back = unpackDynamic(packed);
    expect(hashDynamic(back)).toBe(hashDynamic(reg.get("dragon")!));
  });

  it("interpolates position and rotation between snapshots and snaps on teleports", () => {
    const it2 = new DynamicInterpolator(0.1);
    it2.push({ time: 1, position: [0, 0, 0], rotation: [0, 0, 0, 1], teleports: 0 });
    it2.push({ time: 1.1, position: [1, 0, 0], rotation: quatFromYawDeg(90) as [number, number, number, number], teleports: 0 });
    const mid = it2.sample(1.15)!;
    expect(mid.position[0]).toBeCloseTo(0.5, 6);
    expect(mid.rotation[1]).toBeGreaterThan(0.3);
    expect(mid.rotation[1]).toBeLessThan(0.45);
    it2.push({ time: 1.2, position: [50, 0, 0], rotation: [0, 0, 0, 1], teleports: 1 });
    const t = it2.sample(1.28)!;
    expect(t.teleported).toBe(true);
  });
});

describe("gameplay overlay hooks and ice momentum", () => {
  it("suppressed colliders stop blocking and runtime records survive authored syncs", async () => {
    const w = await PhysicsWorld.create();
    const wall = boxEntity("wall", { position: [0, 0, 3], half: [3, 2, 0.3] });
    const st = flatState([wall]);
    w.syncFromWorldState(st);
    const hit = () => w.raycast([0, 1, 0], [0, 0, 1], 10)?.id ?? null;
    expect(hit()).toBe("wall");
    w.setSuppressed("wall", true);
    expect(w.isSuppressed("wall")).toBe(true);
    expect(hit()).toBeNull();
    // A re-sync (e.g. unrelated commit) keeps it suppressed until released.
    w.syncFromWorldState(flatState([{ ...wall, version: 2 }]));
    expect(hit()).toBeNull();
    w.setSuppressed("wall", false);
    expect(hit()).toBe("wall");
    // Runtime (gameplay-spawned) entities are not removed by syncFromWorldState.
    const rt = boxEntity("rt-1", { position: [0, 0, 6], half: [1, 1, 0.3] });
    w.upsertEntity(rt, rt.transform, { runtime: true });
    w.syncFromWorldState(st);
    w.setSuppressed("wall", true);
    expect(hit()).toBe("rt-1");
    w.removeEntity("rt-1");
    expect(hit()).toBeNull();
  });

  it("characters keep their momentum across the frozen lake (no snagging on the ice collider)", async () => {
    const w = await PhysicsWorld.create();
    w.syncFromWorldState({ ...createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN }), environment: { ...DEFAULT_ENVIRONMENT, lakeFrozen: true } });
    const lake = w.lakeBody!;
    let s = settle(w, createCharacterState([lake.centre[0] - lake.radius * 0.5, lake.level + 0.3, lake.centre[1]]), 20);
    expect(s.surface).toBe("ice");
    let minAfterTopSpeed = Infinity;
    let top = false;
    s = run(w, s, input({ move: [0, 1], yawDeg: 90 }), 150, {}, (c) => {
      const v = Math.hypot(c.velocity[0], c.velocity[2]);
      if (v > 4) top = true;
      if (top) minAfterTopSpeed = Math.min(minAfterTopSpeed, v);
    });
    expect(top).toBe(true);
    expect(minAfterTopSpeed).toBeGreaterThan(4);
    // Released: slides a long way on low-friction ice.
    const x0 = s.position[0];
    s = run(w, s, input({ yawDeg: 90 }), 60);
    expect(s.position[0] - x0).toBeGreaterThan(2);
  });
});
