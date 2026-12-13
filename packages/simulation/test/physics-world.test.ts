import { DEFAULT_ENVIRONMENT, DEFAULT_TERRAIN, type Entity, type WorldState, createWorldState, quatFromYawDeg } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CHARACTER_PARAMS,
  LAKE_ICE_ID,
  PhysicsWorld,
  TERRAIN_ID,
  createCharacterState,
  heightAt,
  initPhysics,
  isPhysicsReady,
  stepCharacter,
} from "../src/index.js";
import { DT, addBox, boxEntity, flatWorld, input, run, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

function stateWith(entities: Entity[], extra: Partial<WorldState> = {}): WorldState {
  return { ...createWorldState({ worldId: "wld_test", terrain: { ...DEFAULT_TERRAIN, sizeMetres: 128, resolution: 65, generator: { kind: "flat", version: 1, params: {} } }, entities }), ...extra };
}

describe("PhysicsWorld: build and queries", () => {
  it("initialises lazily and idempotently", async () => {
    expect(isPhysicsReady()).toBe(true);
    const [a, b] = await Promise.all([initPhysics(), initPhysics()]);
    expect(a).toBe(b);
  });

  it("terrain heightfield matches the simulation grid (layout verified by raycasts)", async () => {
    const w = await PhysicsWorld.create();
    w.syncFromWorldState(createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN }));
    const hf = w.terrain!;
    let worst = 0;
    for (const [x, z] of [[10, -40], [-60, 25], [33.3, 71.1], [-120, -90], [100, 5]] as const) {
      const hit = w.raycast([x, 300, z], [0, -1, 0], 600)!;
      expect(hit.id).toBe(TERRAIN_ID);
      worst = Math.max(worst, Math.abs(hit.point[1] - heightAt(hf, x, z)));
    }
    expect(worst).toBeLessThan(0.15);
  });

  it("raycast reports entity id, point and normal; reach validation sees walls", async () => {
    const w = await flatWorld();
    addBox(w, "crate", { position: [0, 1, 5], half: [1, 1, 1] });
    const hit = w.raycast([0, 1, 0], [0, 0, 1], 20)!;
    expect(hit.id).toBe("crate");
    expect(hit.point[2]).toBeCloseTo(4, 4);
    expect(hit.normal[2]).toBeCloseTo(-1, 4);
    expect(w.canReach([0, 1, 0], [0, 1, 3.5], 4)).toBe(true);
    expect(w.canReach([0, 1, 0], [0, 1, 7], 8)).toBe(false);
    expect(w.canReach([0, 1, 0], [0, 1, 9], 4)).toBe(false);
  });

  it("overlap, sphere / AABB entity queries, capsule-free and closest walkable point", async () => {
    const w = await flatWorld();
    addBox(w, "a", { position: [0, 1, 0], half: [1, 1, 1] });
    addBox(w, "b", { position: [5, 1, 0], half: [1, 1, 1] });
    addBox(w, "zone", { position: [10, 1, 0], half: [2, 1, 2], mode: "trigger" });
    expect(w.entitiesInSphere([2.5, 1, 0], 2)).toEqual(["a", "b"]);
    expect(w.entitiesInSphere([10, 1, 0], 1)).toEqual([]);
    expect(w.entitiesInSphere([10, 1, 0], 1, { includeTriggers: true })).toEqual(["zone"]);
    expect(w.entitiesInAABB([-3, 0, -3], [3, 3, 3])).toEqual(["a"]);
    expect(w.isCapsuleFree([0, 0, 0])).toBe(false);
    expect(w.isCapsuleFree([0, 2.02, 0])).toBe(true);
    expect(w.isCapsuleFree([10, 0.02, 0])).toBe(true); // triggers never block
    const spot = w.closestWalkablePoint([0, 0, 0])!;
    expect(w.isCapsuleFree(spot)).toBe(true);
    expect(Math.hypot(spot[0], spot[2])).toBeLessThan(3);
  });

  it("syncFromWorldState diffs by version: only changed colliders are rebuilt; ghosts get none", async () => {
    const w = await PhysicsWorld.create();
    const parent = boxEntity("parent", { position: [0, 13, 0], half: [1, 0.2, 1] });
    const child = boxEntity("child", { position: [0, 1, 0], half: [0.5, 0.5, 0.5], parent: "parent" });
    const ghost = boxEntity("ghost", { position: [5, 11, 5], half: [1, 1, 1], tags: ["ghost"] });
    const marker = boxEntity("marker", { position: [8, 1, 5], half: [1, 1, 1], type: "marker" });
    const s1 = stateWith([parent, child, ghost, marker]);
    const r1 = w.syncFromWorldState(s1);
    expect(r1.added).toEqual(["child", "parent"]);
    expect(r1.terrainRebuilt).toBe(true);
    expect(w.hasEntity("ghost")).toBe(false);
    expect(w.hasEntity("marker")).toBe(false);
    expect(w.raycast([0, 40, 0], [0, -1, 0], 60)!.id).toBe("child");
    const r2 = w.syncFromWorldState(s1);
    expect([...r2.added, ...r2.updated, ...r2.moved, ...r2.removed]).toEqual([]);
    expect(r2.terrainRebuilt).toBe(false);
    // Parent moves: the child's world transform changes although its own version did not.
    const p2 = { ...parent, transform: { ...parent.transform, position: [20, 13, 0] as [number, number, number] }, version: 2, fieldVersions: { ...parent.fieldVersions, transform: 2 } };
    const r3 = w.syncFromWorldState(stateWith([p2, child, ghost, marker]));
    expect(r3.moved).toEqual(["child", "parent"]);
    expect(w.raycast([20, 40, 0], [0, -1, 0], 60)!.id).toBe("child");
    // Collision change rebuilds; ghost becomes real; marker removed from the state.
    const c2 = { ...child, collision: { ...child.collision, shape: { kind: "sphere" as const, radius: 0.5 } }, version: 2 };
    const g2 = { ...ghost, tags: [], version: 2 };
    const r4 = w.syncFromWorldState(stateWith([p2, c2, g2]));
    expect(r4.updated).toEqual(["child"]);
    expect(r4.added).toEqual(["ghost"]);
    expect(w.raycast([5, 40, 5], [0, -1, 0], 60)!.id).toBe("ghost");
    const r5 = w.syncFromWorldState(stateWith([p2, c2]));
    expect(r5.removed).toEqual(["ghost"]);
    expect(w.hasEntity("ghost")).toBe(false);
  });

  it("builds every protocol collision shape, mesh proxies via the resolver (box until resolved)", async () => {
    let meshReady = false;
    const w = await PhysicsWorld.create({
      resolveMesh: () =>
        meshReady
          ? { vertices: new Float32Array([-2, 0, -2, 2, 0, -2, 2, 0, 2, -2, 0, 2]), indices: new Uint32Array([0, 2, 1, 0, 3, 2]) }
          : null,
      resolveHeightPatch: () => ({ heights: new Float32Array([0, 0, 0, 0, 2, 0, 0, 0, 0]), resolution: 3 }),
    });
    const mk = (id: string, x: number, collision: Entity["collision"]) => ({ ...boxEntity(id, { position: [x, 10, 0], half: [1, 1, 1] }), collision });
    const hash = `sha256:${"a".repeat(64)}`;
    const ents = [
      mk("cyl", -20, { shape: { kind: "cylinder", radius: 1, height: 2 }, mode: "solid", friction: 0.5 }),
      mk("cap", -10, { shape: { kind: "capsule", radius: 0.5, height: 2 }, mode: "solid", friction: 0.5 }),
      mk("sph", 0, { shape: { kind: "sphere", radius: 1 }, mode: "solid", friction: 0.5 }),
      mk("hfp", 10, { shape: { kind: "heightfieldPatch", heights: hash, size: [4, 4] }, mode: "solid", friction: 0.5 }),
      mk("mesh", 20, { shape: { kind: "meshProxy", mesh: hash }, mode: "solid", friction: 0.5 }),
    ];
    w.syncFromWorldState(stateWith(ents));
    const top = (x: number) => w.raycast([x, 30, 0], [0, -1, 0], 40)!;
    expect(top(-20).point[1]).toBeCloseTo(11, 3);
    expect(top(-10).point[1]).toBeCloseTo(11, 3);
    expect(top(0).point[1]).toBeCloseTo(11, 3);
    expect(top(10).point[1]).toBeCloseTo(12, 3); // patch peak 2 m above the entity origin
    expect(top(20).point[1]).toBeCloseTo(11, 3); // pending mesh: bounds box
    meshReady = true;
    const r = w.syncFromWorldState(stateWith(ents));
    expect(r.updated).toEqual(["mesh"]);
    expect(top(20).point[1]).toBeCloseTo(10, 3); // flat mesh quad at the origin height
  });

  it("surface query: terrain type, entity friction, water and ice", async () => {
    const w = await flatWorld();
    addBox(w, "rink", { position: [0, 0.1, 0], half: [3, 0.1, 3], friction: 0.04 });
    expect(w.surfaceAt([0, 1, 0]).surface).toBe("ice");
    expect(w.surfaceAt([0, 1, 0]).friction).toBeCloseTo(0.04);
    expect(w.surfaceAt([20, 1, 0]).surface).toBe("grass");
    expect(w.surfaceAt([20, 1, 0]).groundId).toBe(TERRAIN_ID);
  });
});

describe("PhysicsWorld: moving and changing geometry", () => {
  it("carries a character standing on a rising drawbridge-like kinematic box", async () => {
    const w = await flatWorld();
    const bridge = addBox(w, "bridge", { position: [0, 0.25, 0], half: [2, 0.25, 4] });
    let s = settle(w, createCharacterState([0, 0.52, 0]));
    expect(s.position[1]).toBeCloseTo(0.52, 1);
    for (let i = 1; i <= 60; i++) {
      w.setKinematicTarget("bridge", { position: [0, 0.25 + i * 0.05, 0], rotation: bridge.transform.rotation });
      w.step();
      s = stepCharacter(w, s, input(), DT);
    }
    expect(s.platformId).toBe("bridge");
    expect(s.position[1]).toBeGreaterThan(0.5 + 3 - 0.08);
    expect(s.grounded).toBe(true);
    // Sideways motion carries too.
    for (let i = 1; i <= 30; i++) {
      w.setKinematicTarget("bridge", { position: [i * 0.1, 3.25, 0], rotation: quatFromYawDeg(0) });
      w.step();
      s = stepCharacter(w, s, input(), DT);
    }
    expect(s.position[0]).toBeCloseTo(3, 1);
    expect(s.position[1]).toBeGreaterThan(3.4);
  });

  it("a kinematic wall sweeping into a character pushes it instead of passing through", async () => {
    const w = await flatWorld();
    addBox(w, "pusher", { position: [-3, 1, 0], half: [0.25, 1, 2] });
    let s = settle(w, createCharacterState([0, 0, 0]));
    for (let i = 1; i <= 45; i++) {
      w.setKinematicTarget("pusher", { position: [-3 + i * 0.1, 1, 0], rotation: [0, 0, 0, 1] });
      w.step();
      s = stepCharacter(w, s, input(), DT);
      expect(w.isCapsuleFree(s.position)).toBe(true);
    }
    expect(s.position[0]).toBeGreaterThan(1.5 + 0.25 + DEFAULT_CHARACTER_PARAMS.radius - 0.05);
  });

  it("resolvePenetration frees a character after a big box is added on top of it", async () => {
    const w = await flatWorld();
    const s = settle(w, createCharacterState([0, 0, 0]));
    w.setCharacter("p1", s);
    addBox(w, "boulder", { position: [0.5, 2, 0.3], half: [3, 3, 3] });
    expect(w.isCapsuleFree(s.position)).toBe(false);
    expect(w.resolvePenetration("p1")).toBe(true);
    const after = w.getCharacter("p1")!;
    expect(w.isCapsuleFree(after.position)).toBe(true);
    // And it stays free / grounded when simulated.
    const c = run(w, createCharacterState(after.position), input(), 30);
    expect(w.isCapsuleFree(c.position)).toBe(true);
    expect(c.grounded).toBe(true);
  });

  it("replacing the ground under a character never drops it through", async () => {
    const w = await PhysicsWorld.create();
    const floorA = boxEntity("floorA", { position: [0, 30, 0], half: [4, 0.5, 4] });
    const s0 = stateWith([floorA]);
    w.syncFromWorldState(s0);
    let s = settle(w, createCharacterState([0, 30.6, 0]));
    expect(s.grounded).toBe(true);
    w.setCharacter("p1", s);
    // Same tick: A deleted, a thicker B added whose top is 0.3 m higher (character now inside it).
    const floorB = boxEntity("floorB", { position: [0, 30.15, 0], half: [4, 0.65, 4] });
    const r = w.syncFromWorldState(stateWith([floorB]));
    expect(r.removed).toEqual(["floorA"]);
    expect(r.added).toEqual(["floorB"]);
    expect(r.relocated).toEqual(["p1"]);
    s = w.getCharacter("p1") as typeof s;
    expect(s.position[1]).toBeGreaterThan(30.78);
    s = run(w, s, input(), 60);
    expect(s.position[1]).toBeGreaterThan(30.78);
    expect(s.grounded).toBe(true);
    // Even without the registry, stepCharacter itself depenetrates.
    const floorC = boxEntity("floorC", { position: [0, 30.4, 0], half: [4, 0.9, 4] });
    w.syncFromWorldState(stateWith([floorC]));
    const t = run(w, s, input(), 30);
    expect(t.position[1]).toBeGreaterThan(31.28);
  });

  it("frozen lake is walkable low-friction ice; thawing relocates everyone out of the water", async () => {
    const w = await PhysicsWorld.create();
    const base = createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN });
    const snowy = { ...base, environment: { ...DEFAULT_ENVIRONMENT, weather: { kind: "snow" as const, intensity: 0.8 } } };
    w.syncFromWorldState(snowy);
    expect(w.isFrozen).toBe(true);
    const lake = w.lakeBody!;
    expect(lake).not.toBeNull();
    const ids = ["a", "b", "c"];
    const offsets: [number, number][] = [[0, 0], [lake.radius * 0.4, 0], [0, -lake.radius * 0.5]];
    ids.forEach((id, i) => {
      const [ox, oz] = offsets[i] as [number, number];
      let s = createCharacterState([lake.centre[0] + ox, lake.level + 0.5, lake.centre[1] + oz]);
      s = settle(w, s, 30);
      expect(s.grounded).toBe(true);
      expect(s.surface).toBe("ice");
      expect(Math.abs(s.position[1] - lake.level)).toBeLessThan(0.1);
      w.setCharacter(id, s);
    });
    const hit = w.raycast([lake.centre[0], lake.level + 5, lake.centre[1]], [0, -1, 0], 10)!;
    expect(hit.id).toBe(LAKE_ICE_ID);
    const r = w.syncFromWorldState({ ...snowy, environment: DEFAULT_ENVIRONMENT });
    expect(r.thawed).toBe(true);
    expect(r.relocated).toEqual(ids);
    for (const id of ids) {
      const s = w.getCharacter(id)!;
      expect(w.isUnsafe(s.position)).toBe(false);
      const water = w.liquidLevelAt(s.position[0], s.position[2]);
      expect(water === null || s.position[1] >= water - DEFAULT_CHARACTER_PARAMS.wadeDepth).toBe(true);
      expect(w.isCapsuleFree(s.position)).toBe(true);
    }
    // Swimming in the thawed lake.
    let swimmer = createCharacterState([lake.centre[0], lake.level + 0.5, lake.centre[1]]);
    swimmer = run(w, swimmer, input(), 60);
    expect(swimmer.swimming).toBe(true);
    expect(swimmer.position[1]).toBeLessThan(lake.level);
    expect(swimmer.position[1]).toBeGreaterThan(lake.level - 2);
  });
});
