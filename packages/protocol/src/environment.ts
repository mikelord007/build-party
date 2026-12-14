import { z } from "zod";
import { EntityId, Id, NameKey, UserId } from "./ids.js";
import { Colour, Unit } from "./primitives.js";

export const WEATHER_KINDS = ["clear", "rain", "snow", "fog"] as const;
export const WeatherKind = z.enum(WEATHER_KINDS);
export type WeatherKind = z.infer<typeof WeatherKind>;

/** World palette themes (the same ids as @buildparty/procgen `THEMES`). */
export const WORLD_THEMES = ["medieval", "scifi", "underwater", "tropical", "winter"] as const;
export type WorldTheme = (typeof WORLD_THEMES)[number];

export const Environment = z.strictObject({
  schemaVersion: z.literal(1),
  /** Hours in [0, 24). 12 = noon. */
  timeOfDay: z.number().min(0).lt(24),
  /** Advance the clock during play (in-game hours per real minute, 0 = frozen). */
  dayCycleSpeed: z.number().min(0).max(60),
  sun: z.strictObject({
    /** Compass bearing of the sun's path, degrees (0 = +Z, 90 = +X). */
    azimuthDeg: z.number().min(-360).max(360),
    intensity: z.number().min(0).max(10),
    colour: Colour,
  }),
  sky: z.strictObject({ zenithColour: Colour, horizonColour: Colour }),
  fog: z.strictObject({
    colour: Colour,
    /** Distance (m) where fog starts / becomes opaque. */
    near: z.number().min(0).max(10_000),
    far: z.number().min(0).max(10_000),
  }),
  weather: z.strictObject({ kind: WeatherKind, intensity: Unit }),
  wind: z.strictObject({
    /** Bearing the wind blows towards, degrees. */
    directionDeg: z.number().min(-360).max(360),
    /** m/s */
    speed: z.number().min(0).max(60),
  }),
  /** Sea / global water surface height (m). */
  waterLevel: z.number().min(-1000).max(1000),
  ambientAudio: z.strictObject({ track: Id.nullable(), volume: Unit }),
  /**
   * Whether the island lake is frozen (walkable ice). `"auto"` (the default when absent) freezes it
   * while the weather is snow at intensity >= 0.5 (the simulation's rule); `true`/`false` force it.
   */
  lakeFrozen: z.union([z.boolean(), z.literal("auto")]).optional(),
  /**
   * Additive: palette theme of the world (procgen theme ids). Set by world creation and by the agent's
   * `retheme` tool; absent = medieval. Renderers may tint terrain / water by it.
   */
  theme: z.enum(WORLD_THEMES).optional(),
  /** Additive: water surface colour; absent = the renderer's default for the theme. */
  waterColour: Colour.optional(),
});
export type Environment = z.infer<typeof Environment>;

export const DEFAULT_ENVIRONMENT: Environment = {
  schemaVersion: 1,
  timeOfDay: 10,
  dayCycleSpeed: 0,
  sun: { azimuthDeg: 135, intensity: 1, colour: "#FFF4E0" },
  sky: { zenithColour: "#5FA8E8", horizonColour: "#CFE8F7" },
  fog: { colour: "#CFE8F7", near: 120, far: 600 },
  weather: { kind: "clear", intensity: 0 },
  wind: { directionDeg: 45, speed: 2 },
  waterLevel: 0,
  ambientAudio: { track: null, volume: 0.5 },
};

export const GAME_MODES = ["sandbox", "treasureHunt", "race", "obstacleCourse", "farm", "ride", "quest", "custom"] as const;
export const GameMode = z.enum(GAME_MODES);
export type GameMode = z.infer<typeof GameMode>;

export const Team = z.strictObject({ id: NameKey, name: z.string().min(1).max(40), colour: Colour });
export type Team = z.infer<typeof Team>;

export const Objective = z.strictObject({
  id: NameKey,
  kind: z.enum(["collect", "reach", "survive", "score", "custom"]),
  /** Short player-facing text. */
  label: z.string().min(1).max(120),
  /** Target entity id or tag the objective refers to. */
  target: z.union([z.strictObject({ entity: EntityId }), z.strictObject({ tag: NameKey })]).optional(),
  count: z.number().int().min(1).max(10_000).optional(),
});
export type Objective = z.infer<typeof Objective>;

export const WinCondition = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("firstToScore"), score: z.number().int().min(1) }),
  z.strictObject({ kind: z.literal("mostPointsAtTime") }),
  z.strictObject({ kind: z.literal("firstToFinish") }),
  z.strictObject({ kind: z.literal("allObjectives") }),
]);
export type WinCondition = z.infer<typeof WinCondition>;

export const GameRules = z.strictObject({
  schemaVersion: z.literal(1),
  mode: GameMode,
  teams: z.array(Team).max(8),
  /** Entity ids (type `spawn`) players may spawn at; empty = use terrain spawn landmark. */
  spawnPoints: z.array(EntityId).max(64),
  objectives: z.array(Objective).max(32),
  scoring: z.strictObject({
    perCollectible: z.number().int().min(0).max(10_000),
    perCheckpoint: z.number().int().min(0).max(10_000),
    perObjective: z.number().int().min(0).max(10_000),
  }),
  winCondition: WinCondition,
  /** Seconds; null = untimed. */
  roundDurationSec: z.number().int().min(10).max(3600).nullable(),
  /** `personal`: each player has their own copy; `contested`: first to grab wins it. */
  collectibles: z.enum(["personal", "contested"]),
  /** Checkpoint entity ids in the order they must be crossed. */
  checkpointOrder: z.array(EntityId).max(128),
  laps: z.number().int().min(1).max(99),
  flightAllowed: z.boolean(),
  /**
   * Per-player flight grants (userId -> allowed). A grant overrides `flightAllowed` for that player:
   * `true` lets them fly in a no-flight world, `false` grounds them in a flight world. Absent = no
   * overrides. Set one player with `rules.set` field `flightGrants.<userId>` (null removes).
   */
  flightGrants: z
    .record(UserId, z.boolean())
    .refine((r) => Object.keys(r).length <= 256, { message: "at most 256 flight grants" })
    .optional(),
  /** When true only the owner may start rounds or change rules during play. */
  hostLock: z.boolean(),
});
export type GameRules = z.infer<typeof GameRules>;

export const DEFAULT_RULES: GameRules = {
  schemaVersion: 1,
  mode: "sandbox",
  teams: [],
  spawnPoints: [],
  objectives: [],
  scoring: { perCollectible: 1, perCheckpoint: 1, perObjective: 5 },
  winCondition: { kind: "none" },
  roundDurationSec: null,
  collectibles: "personal",
  checkpointOrder: [],
  laps: 1,
  flightAllowed: true,
  hostLock: false,
};

/** Resolve whether the lake is frozen (`"auto"`/absent = snow at intensity >= 0.5). */
export function isLakeFrozen(env: Pick<Environment, "lakeFrozen" | "weather">): boolean {
  const v = env.lakeFrozen ?? "auto";
  return v === "auto" ? env.weather.kind === "snow" && env.weather.intensity >= 0.5 : v;
}

/** `lakeFrozen` as a physics override: true/false force, null = weather rule. */
export function lakeFrozenOverride(env: Pick<Environment, "lakeFrozen">): boolean | null {
  const v = env.lakeFrozen ?? "auto";
  return v === "auto" ? null : v;
}

/** The per-player flight grant for `userId`, or null when there is no override (use `flightAllowed`). */
export function flightGrantFor(rules: Pick<GameRules, "flightGrants">, userId: string): boolean | null {
  const g = rules.flightGrants;
  return g !== undefined && Object.prototype.hasOwnProperty.call(g, userId) ? (g[userId] as boolean) : null;
}
