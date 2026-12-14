import {
  type Change,
  DEFAULT_ENVIRONMENT,
  DEFAULT_TERRAIN,
  type Environment,
  type IslandParams,
  type TerrainDescriptor,
  type WorldCreateStep,
} from "@buildparty/protocol";
import { generateTerrain } from "@buildparty/simulation";

/** Warm late-afternoon light: the default look of a new world. */
export const SUNSET_ENVIRONMENT: Environment = {
  ...DEFAULT_ENVIRONMENT,
  timeOfDay: 18.25,
  sun: { azimuthDeg: 250, intensity: 0.85, colour: "#FFB46B" },
  sky: { zenithColour: "#4F6FB3", horizonColour: "#F7B58A" },
  fog: { colour: "#F2C3A0", near: 140, far: 700 },
  weather: { kind: "clear", intensity: 0 },
  wind: { directionDeg: 60, speed: 2.5 },
};

export const SPAWN_ENTITY_ID = "spawn_main";

export interface StarterInput {
  worldId: string;
  /** From the create request (`terrain.kind/seed/params`). */
  terrain?: { kind: "island" | "flat" | "floatingIsland"; seed?: number | undefined; params?: IslandParams | undefined } | undefined;
  /** Seed fallback when the request named none (derived from the world id). */
  seed: number;
}

export interface StarterWorld {
  descriptor: TerrainDescriptor;
  environment: Environment;
  /** Changes for revision 1: environment, spawn entity, rules spawn point. */
  changes: Change[];
  spawn: [number, number, number];
}

/**
 * The deterministic starter world: a seeded island (simulation `generateTerrain`; the baked
 * heightfield is stored as a `terrain/<hash>.bin` blob by the commit service), the default sunset
 * environment, sandbox rules and one spawn point at the terrain's safe meeting point. Nothing else:
 * content generation from the prompt belongs to the orchestrator via {@link onWorldCreated}.
 */
export function generateStarterWorld(input: StarterInput): StarterWorld {
  const kind = input.terrain?.kind ?? "island";
  const descriptor: TerrainDescriptor = {
    ...DEFAULT_TERRAIN,
    seed: (input.terrain?.seed ?? input.seed) >>> 0,
    generator: { kind, version: 1, params: input.terrain?.params ?? {} },
    baked: null,
  };
  const g = generateTerrain(descriptor);
  const s = g.landmarks.spawn;
  const spawn: [number, number, number] = [round(s[0]), round(s[1]), round(s[2])];
  const changes: Change[] = [
    ...envChanges(SUNSET_ENVIRONMENT),
    {
      op: "add",
      entity: {
        id: SPAWN_ENTITY_ID,
        parent: null,
        group: null,
        type: "spawn",
        name: "Spawn point",
        transform: { position: spawn, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        bounds: { min: [-1.5, 0, -1.5], max: [1.5, 0.2, 1.5] },
        tags: ["spawn"],
        material: { baseColour: "#FBC82A", roughness: 0.6, metalness: 0, opacity: 1 },
        assets: {},
        collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 },
        behaviours: [],
        anchors: {},
      },
    },
    { op: "rules.set", field: "spawnPoints", value: [SPAWN_ENTITY_ID] },
  ];
  return { descriptor, environment: SUNSET_ENVIRONMENT, changes, spawn };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function envChanges(target: Environment): Change[] {
  const out: Change[] = [];
  for (const key of Object.keys(target) as (keyof Environment)[]) {
    if (key === "schemaVersion") continue;
    if (JSON.stringify(target[key]) !== JSON.stringify(DEFAULT_ENVIRONMENT[key])) {
      out.push({ op: "env.set", field: key, value: target[key] as never });
    }
  }
  return out;
}

/** Stable 32-bit seed from a world id (FNV-1a). */
export function seedFromId(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Extension point called once revision 1 (the starter world) is durable. The default does nothing;
 * the job orchestrator registers a hook here to turn the creation prompt into content (through the
 * same commit path, attributed to the creator). The prompt is private: never broadcast it.
 */
export type WorldCreatedHook = (
  world: { worldId: string; branchId: string; ownerId: string; revision: number; startEmpty: boolean },
  prompt: string | null,
  /** Optional: extra creation steps (`wake`, `plan`) streamed to the creator while the request is still open. */
  onStep?: (step: WorldCreateStep) => void,
) => void | Promise<void>;
