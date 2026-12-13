import { DEFAULT_TERRAIN, type Entity, type WorldState, createWorldState } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CharacterState,
  DRAGON_DEF,
  KART_DEF,
  type MountState,
  type MoveInput,
  PhysicsWorld,
  TriggerTracker,
  createCharacterState,
  createMountState,
  createRng,
  hashCharacterState,
  hashMountState,
  heightAt,
  initPhysics,
  stepCharacter,
  stepMount,
} from "../src/index.js";
import { DT, boxEntity, input } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

function islandWithBoxes(count: number, seed: number): WorldState {
  const base = createWorldState({ worldId: "wld_test", terrain: DEFAULT_TERRAIN });
  const probe = new PhysicsWorld();
  probe.syncFromWorldState(base);
  const hf = probe.terrain!;
  probe.dispose();
  const rng = createRng(seed);
  const ents: Entity[] = [];
  for (let i = 0; i < count; i++) {
    const x = rng.range(-150, 150);
    const z = rng.range(-150, 150);
    const h: [number, number, number] = [rng.range(0.3, 2), rng.range(0.3, 2), rng.range(0.3, 2)];
    const trigger = i % 25 === 0;
    ents.push(boxEntity(`box_${String(i).padStart(4, "0")}`, { position: [x, heightAt(hf, x, z) + h[1] - 0.2, z], half: h, yaw: rng.range(0, 360), mode: trigger ? "trigger" : "solid" }));
  }
  ents.push(boxEntity("platform", { position: [0, 30, 0], half: [3, 0.25, 3] }));
  return { ...base, entities: Object.fromEntries(ents.map((e) => [e.id, e])) };
}

function randomInput(rng: ReturnType<typeof createRng>, tick: number): MoveInput {
  return input({
    move: [rng.range(-1, 1), rng.range(-0.3, 1)],
    yawDeg: rng.range(-180, 180),
    jump: rng.int(0, 9) === 0,
    sprint: rng.bool(),
    flyUp: tick % 97 < 10,
    flyDown: tick % 97 > 80,
  });
}

interface Sim {
  world: PhysicsWorld;
  chars: CharacterState[];
  kart: MountState;
  dragon: MountState;
}

function makeSim(state: WorldState): Sim {
  const world = new PhysicsWorld();
  world.syncFromWorldState(state);
  const spawn = world.safeSpawn();
  const chars = Array.from({ length: 8 }, (_, i) => createCharacterState([spawn[0] + (i % 4) * 2, spawn[1] + 0.5, spawn[2] + Math.floor(i / 4) * 2], i * 45));
  return { world, chars, kart: createMountState(KART_DEF, [spawn[0] - 6, spawn[1] + 0.3, spawn[2]], 0), dragon: createMountState(DRAGON_DEF, [spawn[0], spawn[1] + 15, spawn[2]], 0, true) };
}

function tickSim(sim: Sim, tick: number, rngs: ReturnType<typeof createRng>[]): string {
  sim.world.setKinematicTarget("platform", { position: [Math.round(tick / 3) * 0.1, 30 + (tick % 60) * 0.05, 0], rotation: [0, 0, 0, 1] });
  sim.world.step();
  const hashes: string[] = [];
  for (let i = 0; i < sim.chars.length; i++) {
    const inp = randomInput(rngs[i] as ReturnType<typeof createRng>, tick);
    sim.chars[i] = stepCharacter(sim.world, sim.chars[i] as CharacterState, inp, DT, { canFly: i % 3 === 0 });
    hashes.push(hashCharacterState(sim.chars[i] as CharacterState));
  }
  sim.kart = stepMount(sim.world, KART_DEF, sim.kart, input({ move: [Math.sin(tick / 20), 1] }), DT);
  sim.dragon = stepMount(sim.world, DRAGON_DEF, sim.dragon, input({ move: [0.4, 0.5], flyUp: tick % 50 < 20 }), DT);
  hashes.push(hashMountState(sim.kart), hashMountState(sim.dragon));
  return hashes.join("|");
}

describe("determinism", () => {
  it("same inputs give identical state hashes in two fresh worlds", () => {
    const state = islandWithBoxes(120, 3);
    const a = makeSim(state);
    const b = makeSim(state);
    const ra = Array.from({ length: 8 }, (_, i) => createRng(100 + i));
    const rb = Array.from({ length: 8 }, (_, i) => createRng(100 + i));
    let moved = 0;
    for (let t = 0; t < 300; t++) {
      const ha = tickSim(a, t, ra);
      const hb = tickSim(b, t, rb);
      expect(hb).toBe(ha);
    }
    for (const c of a.chars) if (Math.hypot(c.position[0] - a.world.spawnPoint[0], c.position[2] - a.world.spawnPoint[2]) > 3) moved++;
    expect(moved).toBeGreaterThan(4);
    a.world.dispose();
    b.world.dispose();
  });
});

function stats(xs: number[]) {
  const s = [...xs].sort((p, q) => p - q);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))] as number;
  return { mean: xs.reduce((p, q) => p + q, 0) / xs.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s[s.length - 1] as number };
}
const fmt = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v.toFixed(3)}ms`).join(" ");

describe("micro-benchmark", () => {
  it("30 Hz tick with 8 characters + ~500 colliders, and incremental collider upserts", () => {
    const state = islandWithBoxes(500, 9);
    const sim = makeSim(state);
    const rngs = Array.from({ length: 8 }, (_, i) => createRng(500 + i));
    const tracker = new TriggerTracker();
    for (let t = 0; t < 60; t++) tickSim(sim, t, rngs); // warm-up
    const times: number[] = [];
    for (let t = 60; t < 960; t++) {
      const t0 = performance.now();
      tickSim(sim, t, rngs);
      tracker.update(sim.world, sim.chars.map((c, i) => ({ id: `p${i}`, position: c.position, shape: { kind: "capsule" as const, radius: 0.35, halfHeight: 0.55 } })));
      times.push(performance.now() - t0);
    }
    const tick = stats(times);
    // Incremental upserts: pose-only move vs shape rebuild vs a world-state diff with one change.
    const ids = Object.keys(state.entities).filter((id) => id.startsWith("box_")).slice(0, 200);
    const moveT: number[] = [];
    const rebuildT: number[] = [];
    for (const id of ids) {
      const e = state.entities[id] as Entity;
      let t0 = performance.now();
      sim.world.upsertEntity(e, { ...e.transform, position: [e.transform.position[0] + 0.5, e.transform.position[1], e.transform.position[2]] });
      sim.world.flush();
      moveT.push(performance.now() - t0);
      const grown = { ...e, collision: { ...e.collision, friction: 0.7 } };
      t0 = performance.now();
      sim.world.upsertEntity(grown, grown.transform);
      sim.world.flush();
      rebuildT.push(performance.now() - t0);
    }
    sim.world.syncFromWorldState(state); // restore the 200 manually edited colliders
    const syncT: number[] = [];
    let cur = state;
    for (let k = 0; k < 50; k++) {
      const id = ids[k] as string;
      const e = cur.entities[id] as Entity;
      const e2 = { ...e, version: e.version + 1 + k, fieldVersions: { ...e.fieldVersions, transform: e.fieldVersions.transform + 1 + k }, transform: { ...e.transform, position: [e.transform.position[0], e.transform.position[1] + 0.1, e.transform.position[2]] as [number, number, number] } };
      cur = { ...cur, entities: { ...cur.entities, [id]: e2 } };
      const t0 = performance.now();
      const r = sim.world.syncFromWorldState(cur);
      sim.world.flush();
      syncT.push(performance.now() - t0);
      expect([...r.moved, ...r.updated]).toEqual([id]);
    }
    const line = [
      `[physics bench] colliders=${sim.world.entityIds().length}+terrain chars=8 (+kart, dragon, triggers) ticks=${times.length}`,
      `  tick:         ${fmt(stats(times))} (${((tick.mean / (1000 / 30)) * 100).toFixed(2)}% of the 33.3 ms budget)`,
      `  upsert move:  ${fmt(stats(moveT))}`,
      `  upsert rebuild: ${fmt(stats(rebuildT))}`,
      `  sync diff (1 changed of ${Object.keys(cur.entities).length}): ${fmt(stats(syncT))}`,
    ].join("\n");
    process.stdout.write(`${line}\n`);
    // Wall-clock budgets are only enforced on request (a quiet machine): BP_BENCH_STRICT=1. By
    // default the timings are reported, never asserted, so CPU contention cannot fail the suite.
    if (process.env.BP_BENCH_STRICT === "1") expect(tick.mean).toBeLessThan(10);
    // What the run must always show (simulated state, not time): every tick advanced the world.
    expect(times.length).toBe(900);
    expect(sim.world.tick).toBeGreaterThanOrEqual(960);
    sim.world.dispose();
  });
});
