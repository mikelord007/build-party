import { schema, type SchemaType, t } from "@colyseus/schema";

/**
 * Compact synced room state (Colyseus schema v5 builder). Authored entities are deliberately NOT in
 * here: clients receive them as a `world.snapshot` message at join plus ordered `edit.committed`
 * deltas. Everything below is small, high-frequency or presence-like.
 *
 * Clients do not need these classes (the SDK rebuilds state by reflection); field names are the wire
 * contract documented in the server README / report.
 */

/** Character flag bits in `Player.flags`. */
export const PLAYER_FLAGS = { grounded: 1, flying: 2, swimming: 4, wading: 8, sliding: 16, mounted: 32 } as const;

export const PlayerState = schema(
  {
    userId: t.string(),
    name: t.string(),
    colour: t.string(),
    body: t.string(),
    hat: t.string(),
    face: t.string(),
    role: t.string(),
    /** Feet position (m), velocity (m/s) and facing (degrees, 0 = +Z). */
    x: t.float32(),
    y: t.float32(),
    z: t.float32(),
    vx: t.float32(),
    vy: t.float32(),
    vz: t.float32(),
    yaw: t.float32(),
    /** {@link PLAYER_FLAGS} bit set. */
    flags: t.uint8(),
    /** Surface under the feet (grass, sand, ice, water, solid, air...). */
    surface: t.string(),
    /** Entity id of the mount being ridden, "" = none. */
    mountId: t.string(),
    /** Increments on teleport / respawn / safe relocation (clients snap instead of interpolating). */
    teleports: t.uint16(),
    /** Last `player.input.seq` the server simulated (client reconciliation). */
    lastSeq: t.uint32(),
    connected: t.boolean().default(true),
  },
  "Player",
);
export type PlayerState = SchemaType<typeof PlayerState>;

/** Server-simulated moving object (kinematic movers, mounts, NPCs). */
export const DynamicObjectState = schema(
  {
    id: t.string(),
    kind: t.string(),
    x: t.float32(),
    y: t.float32(),
    z: t.float32(),
    qx: t.float32(),
    qy: t.float32(),
    qz: t.float32(),
    qw: t.float32(),
  },
  "DynamicObject",
);
export type DynamicObjectState = SchemaType<typeof DynamicObjectState>;

export const EnvironmentSummary = schema(
  {
    timeOfDay: t.float32(),
    weather: t.string(),
    weatherIntensity: t.float32(),
    waterLevel: t.float32(),
    lakeFrozen: t.boolean(),
    flightAllowed: t.boolean(),
    mode: t.string(),
  },
  "EnvironmentSummary",
);

export const ScoreState = schema({ id: t.string(), kind: t.string(), score: t.int32() }, "Score");

export const RoundSummary = schema(
  {
    roundId: t.string(),
    /** "idle" | "countdown" | "running" | "ended" */
    phase: t.string().default("idle"),
    mode: t.string(),
    remainingMs: t.int32().default(-1),
    scores: t.map(ScoreState),
  },
  "RoundSummary",
);

export const ReservationState = schema(
  {
    reservationId: t.string(),
    holder: t.string(),
    purpose: t.string(),
    /** Reserved entity ids (empty for a region reservation). */
    ids: t.array("string"),
    /** Region reservation as [minX, minY, minZ, maxX, maxY, maxZ] (empty for entity reservations). */
    region: t.array("float32"),
    expiresAt: t.float64(),
  },
  "Reservation",
);
export type ReservationState = SchemaType<typeof ReservationState>;

/** Prompt-free job summary (the prompt text is private to its author and never synced). */
export const JobSummaryState = schema(
  {
    jobId: t.string(),
    creatorId: t.string(),
    status: t.string(),
    progress: t.float32(),
    label: t.string(),
  },
  "JobSummary",
);

export const RoomState = schema(
  {
    worldId: t.string(),
    branchId: t.string(),
    /** "draft" | "release" */
    target: t.string(),
    /** Head revision the authored snapshot + deltas have reached on the server. */
    revision: t.uint32(),
    revisionId: t.string(),
    manifestHash: t.string(),
    /** Server tick counter (30 Hz by default). */
    tick: t.uint32(),
    players: t.map(PlayerState),
    dynamic: t.map(DynamicObjectState),
    environment: t.ref(EnvironmentSummary),
    round: t.ref(RoundSummary),
    reservations: t.map(ReservationState),
    jobs: t.map(JobSummaryState),
  },
  "RoomState",
);
export type RoomState = SchemaType<typeof RoomState>;
