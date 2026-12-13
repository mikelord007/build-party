import { type BehaviourInstance, type Entity, type GameRules, DEFAULT_ENVIRONMENT, DEFAULT_MATERIAL, DEFAULT_RULES, createWorldState, quatFromYawDeg, type WorldState } from "@buildparty/protocol";
import { createFlatHeightfield, type PhysicsWorld } from "@buildparty/simulation";
import { BehaviourLibrary, type BehaviourDoc, HeadlessGame, type HeadlessOptions, contentHashOfJson, builtinRef, type BuiltinName } from "../src/index.js";

const stamp = { revision: 1, operationId: "op_test", userId: "usr_test", via: "manual" as const };

export interface EntOpts {
  position?: [number, number, number];
  yaw?: number;
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  half?: [number, number, number];
  /** Box centre offset (local). */
  centre?: [number, number, number];
  mode?: "solid" | "trigger";
  collision?: Entity["collision"] | "none";
  kinematic?: boolean;
  parent?: string | null;
  tags?: string[];
  type?: Entity["type"];
  anchors?: Entity["anchors"];
  behaviours?: BehaviourInstance[];
  prefab?: string;
}

export function ent(id: string, o: EntOpts = {}): Entity {
  const h = o.half ?? [0.5, 0.5, 0.5];
  const c = o.centre ?? [0, h[1], 0];
  const collision: Entity["collision"] =
    o.collision === "none" ? { shape: { kind: "none" }, mode: "solid", friction: 0.6 } : (o.collision ?? { shape: { kind: "box", halfExtents: h, centre: c }, mode: o.mode ?? "solid", friction: 0.6, ...(o.kinematic ? { kinematic: true } : {}) });
  return {
    id,
    parent: o.parent ?? null,
    group: null,
    type: o.type ?? "prop",
    name: id,
    transform: { position: o.position ?? [0, 0, 0], rotation: o.rotation ?? quatFromYawDeg(o.yaw ?? 0), scale: o.scale ?? [1, 1, 1] },
    bounds: { min: [c[0] - h[0], c[1] - h[1], c[2] - h[2]], max: [c[0] + h[0], c[1] + h[1], c[2] + h[2]] },
    tags: o.tags ?? [],
    material: DEFAULT_MATERIAL,
    assets: o.prefab ? { prefab: { id: o.prefab, params: {} } } : {},
    collision,
    behaviours: o.behaviours ?? [],
    anchors: o.anchors ?? {},
    author: { userId: "usr_test", via: "manual" },
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    fieldVersions: { transform: 1, material: 1, geometry: 1, collision: 1, behaviours: 1, anchors: 1, meta: 1 },
    lastEdits: { transform: stamp, material: stamp, geometry: stamp, collision: stamp, behaviours: stamp, anchors: stamp, meta: stamp },
  };
}

export function inst(key: string, docOrBuiltin: BehaviourDoc | BuiltinName, params: Record<string, unknown> = {}): BehaviourInstance {
  const ref = typeof docOrBuiltin === "string" ? builtinRef(docOrBuiltin) : contentHashOfJson(docOrBuiltin);
  return { key, ref, params: params as BehaviourInstance["params"], enabled: true };
}

export function world(entities: Entity[], rules: Partial<GameRules> = {}): WorldState {
  return createWorldState({ worldId: "wld_test", entities, rules: { ...DEFAULT_RULES, ...rules }, environment: { ...DEFAULT_ENVIRONMENT, waterLevel: -50 } });
}

/** Flat ground at y = 0, no lake. */
export function flat(p: PhysicsWorld): void {
  p.setTerrain(createFlatHeightfield(400, 201, 0, -2), null);
  p.setEnvironment({ waterLevel: -50, weather: { kind: "clear", intensity: 0 } });
  p.setSpawnPoint([0, 0, 0]);
}

export async function game(state: WorldState, docs: BehaviourDoc[] = [], o: { seed?: number; flat?: boolean; session?: HeadlessOptions["session"] } = {}): Promise<HeadlessGame> {
  const library = new BehaviourLibrary();
  for (const d of docs) library.register(d);
  return HeadlessGame.create({ state, library, seed: o.seed ?? 1, ...(o.flat === false ? {} : { setup: flat }), ...(o.session ? { session: o.session } : {}) });
}

export function dist(a: readonly number[], b: readonly number[]): number {
  return Math.hypot((a[0] as number) - (b[0] as number), (a[1] as number) - (b[1] as number), (a[2] as number) - (b[2] as number));
}
