/**
 * `createSandbox`: the offline single-player wiring of every engine seam (WorldSource, EditSink,
 * PlayerSource, InputSink, MeshProvider). Internal dev route only; never presented as multiplayer.
 */
import { heightAt, isInsideTerrain } from "@buildparty/simulation";
import type { EditResult, LocalIdentity } from "../engine/sources";
import { getTerrain } from "../engine/terrainCache";
import { PlaceholderMeshProvider } from "../engine/placeholders";
import { LocalWorld } from "./localWorld";
import { DemoBots, LocalPlayers } from "./players";
import { buildFixture } from "./fixtures";
import { DEFAULT_PALETTE, playerColour } from "../engine/palette";

export interface SandboxOptions {
  identity: LocalIdentity;
  /** Seed the castle / village / forest fixture (default true). "Start empty" passes false. */
  fixtures?: boolean;
  /** Show the two labelled demo bots (default true when fixtures are on). */
  bots?: boolean;
  timeOfDay?: number;
}

export interface Sandbox {
  world: LocalWorld;
  players: LocalPlayers;
  meshes: PlaceholderMeshProvider;
  setWeather(kind: "clear" | "rain" | "snow" | "fog", intensity: number): Promise<EditResult>;
  setTimeOfDay(hour: number): Promise<EditResult>;
  /** Collaborator selections shown by the demo bots (their colour outlines). */
  remoteSelections(): { userId: string; colour: string; ids: string[] }[];
  dispose(): void;
}

export function createSandbox(opts: SandboxOptions): Sandbox {
  const withFixtures = opts.fixtures ?? true;
  const world = new LocalWorld({ userId: opts.identity.id, role: opts.identity.role, environment: { timeOfDay: opts.timeOfDay ?? 18.5 } });
  const terrainOf = () => {
    const s = world.worldState;
    return getTerrain(s.terrain.descriptor, s.terrain.edits);
  };
  const t = terrainOf();
  if (withFixtures) {
    const f = buildFixture(t);
    world.seed(f.entities, f.batches);
  }
  const hf = () => terrainOf().heightfield;
  const spawn = t.landmarks.spawn;
  const players = new LocalPlayers({
    identity: opts.identity,
    spawn: [spawn[0], spawn[1] + 0.05, spawn[2]],
    // Arrive facing the village (the castle hill sits behind the spawn pad).
    spawnYawDeg: (Math.atan2(t.landmarks.villageSite[0] - spawn[0], t.landmarks.villageSite[2] - spawn[2]) * 180) / Math.PI,
    heightfield: hf,
    waterLevel: () => world.worldState.environment.waterLevel,
    obstacles: () => world.obstacles(),
    flightAllowed: () => world.worldState.rules.flightAllowed,
  });
  if (opts.bots ?? withFixtures) {
    const v = t.landmarks.villageSite;
    const h = t.landmarks.hilltop;
    const ground = (x: number, z: number) => {
      const field = hf();
      return isInsideTerrain(field, x, z) ? Math.max(heightAt(field, x, z), world.worldState.environment.waterLevel - 1.1) : 0;
    };
    players.bots = new DemoBots(
      [
        { id: "bot_mina", name: "Mina (demo bot)", slot: 3, body: "block", hat: "hard", centre: [v[0], v[2]], radius: 13, speed: 2.2, pointAt: [h[0], h[1] + 4, h[2]] },
        { id: "bot_jonas", name: "Jonas (demo bot)", slot: 6, body: "cone", hat: "wizard", centre: [spawn[0] + 4, spawn[2] + 4], radius: 7, speed: 1.6 },
      ],
      ground,
    );
  }
  return {
    world,
    players,
    meshes: new PlaceholderMeshProvider(),
    setWeather: (kind, intensity) => world.setEnvironment("weather", { kind, intensity }, kind === "clear" ? "Clear skies" : `Make it ${kind === "fog" ? "foggy" : kind === "snow" ? "snow" : "rain"}`),
    setTimeOfDay: (hour) => world.setEnvironment("timeOfDay", hour, `Set time to ${Math.floor(hour)}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}`),
    remoteSelections: () => (withFixtures && world.worldState.entities["ent_market"] ? [{ userId: "bot_mina", colour: playerColour(DEFAULT_PALETTE, 3).colour, ids: ["ent_market"] }] : []),
    dispose: () => {
      players.bots = null;
    },
  };
}
