/**
 * `createSandbox`: the offline single-player wiring of every engine seam (WorldSource, EditSink,
 * PlayerSource, InputSink, MeshProvider). Internal dev route only; never presented as multiplayer.
 */
import { type ClientProposal, createId } from "@buildparty/protocol";
import type { EditResult, LocalIdentity } from "../engine/sources";
import { getTerrain } from "../engine/terrainCache";
import { PlaceholderMeshProvider } from "../engine/placeholders";
import { ProcgenMeshProvider, RecipeStore, animationSetOf } from "../engine/procgenMeshes";
import { LocalWorld } from "./localWorld";
import { type DemoBotSpec, LocalPlayers } from "./players";
import { type Fixture, type ShowcaseInfo, buildFixture, showcaseTerrainEdits } from "./fixtures";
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
  meshes: ProcgenMeshProvider;
  recipes: RecipeStore;
  /** Showcase layout (castle entrance, corridor, perch...) when fixtures are on. */
  showcase: ShowcaseInfo | null;
  /** Collision proxy meshes the fixture generated (physics `resolveMesh`). */
  collisionMeshes: Fixture["collisionMeshes"];
  /** Fixture build time in ms (procgen on the main thread). */
  buildMs: number;
  setWeather(kind: "clear" | "rain" | "snow" | "fog", intensity: number): Promise<EditResult>;
  setTimeOfDay(hour: number): Promise<EditResult>;
  /** Collaborator selections shown by the demo bots (their colour outlines). */
  remoteSelections(): { userId: string; colour: string; ids: string[] }[];
  /** Test hook: bring the dragon down to its perch (instant by default). */
  callDragon(instant?: boolean): void;
  /** Lower / raise the castle drawbridge through a normal (undoable) proposal. */
  setDrawbridge(open: boolean): Promise<EditResult>;
  dispose(): void;
}

export function createSandbox(opts: SandboxOptions): Sandbox {
  const withFixtures = opts.fixtures ?? true;
  const world = new LocalWorld({ userId: opts.identity.id, role: opts.identity.role, environment: { timeOfDay: opts.timeOfDay ?? 18.5 } });
  const terrainOf = () => {
    const s = world.worldState;
    return getTerrain(s.terrain.descriptor, s.terrain.edits);
  };
  const recipes = new RecipeStore();
  let fixture: Fixture | null = null;
  const tb = performance.now();
  if (withFixtures) {
    const base = terrainOf();
    world.seedTerrain(showcaseTerrainEdits(base));
    fixture = buildFixture(terrainOf(), recipes, base.landmarks);
    world.seed(fixture.entities, fixture.batches);
  }
  const buildMs = Math.round(performance.now() - tb);
  const t = terrainOf();
  const spawn = fixture?.info.spawn ?? t.landmarks.spawn;
  const spawnYawDeg = fixture?.info.spawnYawDeg ?? (Math.atan2(t.landmarks.villageSite[0] - spawn[0], t.landmarks.villageSite[2] - spawn[2]) * 180) / Math.PI;
  const bots: DemoBotSpec[] = [];
  if (opts.bots ?? withFixtures) {
    const v = world.worldState.entities["ent_village"]?.transform.position ?? t.landmarks.villageSite;
    const castle = world.worldState.entities["ent_castle"]?.transform.position;
    bots.push(
      { id: "bot_mina", name: "Mina (demo bot)", slot: 3, body: "block", hat: "hard", centre: [v[0], v[2]], radius: 13, ...(castle ? { pointAt: [castle[0], castle[1] + 6, castle[2]] as [number, number, number] } : {}) },
      { id: "bot_jonas", name: "Jonas (demo bot)", slot: 6, body: "cone", hat: "wizard", centre: [spawn[0] + 4, spawn[2] + 4], radius: 7, dir: -1 },
    );
  }
  const castlePos = world.worldState.entities["ent_castle"]?.transform.position;
  const players = new LocalPlayers({
    identity: opts.identity,
    spawn: [spawn[0], spawn[1] + 0.05, spawn[2]],
    spawnYawDeg,
    world: () => world.worldState,
    collisionMeshes: fixture?.collisionMeshes ?? new Map(),
    animations: (rootId) => {
      const a = recipes.asset(rootId);
      return a ? animationSetOf(a) : undefined;
    },
    castle: fixture && castlePos ? { id: "ent_castle", centre: [castlePos[0], castlePos[1], castlePos[2]], perch: fixture.info.dragonPerch, perchYawDeg: fixture.info.gateYawDeg } : null,
    bots,
  });
  const setDrawbridge = (open: boolean): Promise<EditResult> => {
    const e = Object.values(world.worldState.entities).find((x) => x.behaviours.some((b) => b.key === "drawbridge"));
    if (!e) return Promise.resolve({ ok: false, kind: "nothing", message: "No drawbridge" });
    const b = e.behaviours.find((x) => x.key === "drawbridge")!;
    const before = (b.params as Record<string, unknown>)["state"] ?? null;
    const ctx = world.context();
    return world.propose({
      schemaVersion: 1,
      operationId: createId("operation"),
      worldId: ctx.worldId,
      branchId: ctx.branchId,
      baseRevision: ctx.baseRevision,
      label: open ? "Lower the drawbridge" : "Raise the drawbridge",
      reads: [],
      changes: [{ op: "set", id: e.id, field: "behaviours.drawbridge.params.state", before: before as never, value: open ? "open" : "closed" }],
    } as ClientProposal);
  };
  return {
    world,
    players,
    meshes: new ProcgenMeshProvider(recipes, new PlaceholderMeshProvider()),
    recipes,
    showcase: fixture?.info ?? null,
    collisionMeshes: fixture?.collisionMeshes ?? new Map(),
    buildMs,
    setWeather: (kind, intensity) => world.setEnvironment("weather", { kind, intensity }, kind === "clear" ? "Clear skies" : `Make it ${kind === "fog" ? "foggy" : kind === "snow" ? "snow" : "rain"}`),
    setTimeOfDay: (hour) => world.setEnvironment("timeOfDay", hour, `Set time to ${Math.floor(hour)}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}`),
    remoteSelections: () => (withFixtures && world.worldState.entities["ent_village-well"] ? [{ userId: "bot_mina", colour: playerColour(DEFAULT_PALETTE, 3).colour, ids: ["ent_village-well"] }] : []),
    callDragon: (instant = true) => players.callDragon(instant),
    setDrawbridge,
    dispose: () => {
      players.dispose();
    },
  };
}
