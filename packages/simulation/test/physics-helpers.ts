import { type Collision, type Entity, DEFAULT_MATERIAL, quatFromYawDeg } from "@buildparty/protocol";
import { type CharacterState, type MoveInput, PhysicsWorld, createFlatHeightfield, initPhysics, stepCharacter, type StepContext } from "../src/index.js";

const stamp = { revision: 1, operationId: "op_test", userId: "usr_test", via: "manual" as const };

export interface BoxOpts {
  position: [number, number, number];
  half: [number, number, number];
  yaw?: number;
  rotation?: [number, number, number, number];
  friction?: number;
  mode?: "solid" | "trigger";
  collision?: Collision;
  parent?: string | null;
  tags?: string[];
  type?: Entity["type"];
  version?: number;
}

/** A protocol entity whose local bounds are a box of half extents `half` centred on its origin. */
export function boxEntity(id: string, o: BoxOpts): Entity {
  const v = o.version ?? 1;
  return {
    id,
    parent: o.parent ?? null,
    group: null,
    type: o.type ?? "structure",
    name: id,
    transform: { position: o.position, rotation: o.rotation ?? quatFromYawDeg(o.yaw ?? 0), scale: [1, 1, 1] },
    bounds: { min: [-o.half[0], -o.half[1], -o.half[2]], max: [o.half[0], o.half[1], o.half[2]] },
    tags: o.tags ?? [],
    material: DEFAULT_MATERIAL,
    assets: {},
    collision: o.collision ?? { shape: { kind: "box" }, mode: o.mode ?? "solid", friction: o.friction ?? 0.6 },
    behaviours: [],
    anchors: {},
    author: { userId: "usr_test", via: "manual" },
    createdAt: 1,
    updatedAt: 1,
    version: v,
    fieldVersions: { transform: v, material: 1, geometry: 1, collision: v, behaviours: 1, anchors: 1, meta: 1 },
    lastEdits: { transform: stamp, material: stamp, geometry: stamp, collision: stamp, behaviours: stamp, anchors: stamp, meta: stamp },
  };
}

export function addBox(w: PhysicsWorld, id: string, o: BoxOpts): Entity {
  const e = boxEntity(id, o);
  w.upsertEntity(e, e.transform);
  return e;
}

/** Flat ground world: 200 m square at height 0. */
export async function flatWorld(height = 0, size = 200, resolution = 101): Promise<PhysicsWorld> {
  await initPhysics();
  const w = new PhysicsWorld();
  w.setTerrain(createFlatHeightfield(size, resolution, height, height - 2));
  w.setEnvironment({ waterLevel: -50, weather: { kind: "clear", intensity: 0 } });
  w.setSpawnPoint([0, height, 0]);
  return w;
}

export function input(p: Partial<MoveInput> = {}): MoveInput {
  return { move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, ...p };
}

export const DT = 1 / 30;

/** Step a character n ticks with the same input (world.step() first, like the room). */
export function run(w: PhysicsWorld, s: CharacterState, inp: MoveInput, n: number, ctx: StepContext = {}, each?: (s: CharacterState, i: number) => void): CharacterState {
  for (let i = 0; i < n; i++) {
    w.step();
    s = stepCharacter(w, s, inp, DT, ctx);
    each?.(s, i);
  }
  return s;
}

/** Settle a freshly created character onto the ground. */
export function settle(w: PhysicsWorld, s: CharacterState, n = 20, ctx: StepContext = {}): CharacterState {
  return run(w, s, input({ yawDeg: s.yaw }), n, ctx);
}
