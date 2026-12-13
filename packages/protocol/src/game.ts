/**
 * Gameplay wire messages (server -> client cues and per-client views) used by the behaviour system
 * (`@buildparty/game-sdk`) and the room's gameplay host. Additive to the core message maps.
 */
import { z } from "zod";
import { ContentHash, EntityId, NameKey, UserId } from "./ids.js";
import { Vec3 } from "./primitives.js";

const Text = z.string().min(1).max(160);
const ShortId = z.string().min(1).max(64);

/** One gameplay cue. Positional cues carry a world position; entity cues an entity / dynamic object id. */
export const GameEvent = z.discriminatedUnion("type", [
  /** Positional one-shot sound (client resolves `name` from its sound bank). */
  z.strictObject({ type: z.literal("sound"), name: NameKey, position: Vec3, volume: z.number().min(0).max(1) }),
  /** Play an animation clip on an entity or dynamic object (`loop` false = one-shot). */
  z.strictObject({ type: z.literal("anim"), entityId: ShortId, clip: z.string().min(1).max(64), loop: z.boolean() }),
  /** Short on-screen message. `userId` null = everyone who received it. */
  z.strictObject({ type: z.literal("toast"), text: Text, kind: z.enum(["info", "success", "warning"]), userId: UserId.nullable() }),
  /** Current objective line for a player (empty text clears). */
  z.strictObject({ type: z.literal("objective"), text: z.string().max(160), userId: UserId.nullable() }),
  /** A collectible / chest was claimed (server-validated). */
  z.strictObject({ type: z.literal("collected"), entityId: ShortId, userId: UserId, item: NameKey, amount: z.number().int() }),
  /** A player passed a checkpoint in order. */
  z.strictObject({ type: z.literal("checkpoint"), userId: UserId, index: z.number().int().min(0), lap: z.number().int().min(0) }),
  /** A player finished (race / course) with rank and elapsed round time. */
  z.strictObject({ type: z.literal("finish"), userId: UserId, rank: z.number().int().min(1), timeMs: z.number().int().min(0) }),
  /** Mount / vehicle seat changes (`riderId` = the rider's session id). */
  z.strictObject({ type: z.literal("mount"), entityId: ShortId, riderId: z.string().min(1).max(64), userId: UserId }),
  z.strictObject({ type: z.literal("dismount"), entityId: ShortId, riderId: z.string().min(1).max(64), userId: UserId, reason: z.enum(["player", "disconnect", "round", "safety"]) }),
  /** Score change (already reflected in room state). */
  z.strictObject({ type: z.literal("score"), id: z.string().min(1).max(64), kind: z.enum(["user", "team"]), delta: z.number().int(), score: z.number().int() }),
  /** An interaction was refused (e.g. occupied mount, cooldown, out of reach, wrong order). */
  z.strictObject({ type: z.literal("refused"), targetId: ShortId, reason: z.enum(["occupied", "cooldown", "outOfReach", "notAllowed", "alreadyClaimed", "wrongOrder", "noRound", "locked", "tooFast"]), userId: UserId }),
  /** Round phase changed (`lobby` | `countdown` | `active` | `results`). */
  z.strictObject({ type: z.literal("phase"), phase: z.enum(["lobby", "countdown", "active", "results"]), roundId: z.string().max(64) }),
  /** Power-up / status effect applied to a player for `durationMs` (0 = until removed). */
  z.strictObject({ type: z.literal("effect"), userId: UserId, effect: NameKey, durationMs: z.number().int().min(0) }),
  /** Free-form behaviour signal for client-side presentation (`name` from the behaviour's `emit`). */
  z.strictObject({ type: z.literal("signal"), name: NameKey, entityId: ShortId.nullable() }),
]);
export type GameEvent = z.infer<typeof GameEvent>;

/** Batch of gameplay cues produced in one tick. */
export const GameEvents = z.strictObject({ tick: z.number().int().min(0), events: z.array(GameEvent).max(256) });
export type GameEvents = z.infer<typeof GameEvents>;

/**
 * Per-client view of round-scoped visibility: entity / dynamic ids hidden FOR THIS CLIENT (personal
 * collectibles it already claimed plus everything hidden for everyone). Sent whole on change and on
 * join; an empty list means nothing is hidden. Authored entities are never deleted by gameplay.
 */
export const GameVisibility = z.strictObject({ hidden: z.array(ShortId).max(2048) });
export type GameVisibility = z.infer<typeof GameVisibility>;

/** The receiving player's inventory (server-authoritative). */
export const GameInventory = z.strictObject({ items: z.array(z.strictObject({ item: NameKey, count: z.number().int().min(0) })).max(64) });
export type GameInventory = z.infer<typeof GameInventory>;

export const BehaviourDiagnostic = z.strictObject({
  /** Entity the behaviour instance is attached to (null = world-level). */
  entityId: EntityId.nullable(),
  /** Behaviour instance key on that entity. */
  key: z.string().max(32),
  ref: ContentHash.nullable(),
  severity: z.enum(["error", "warning"]),
  /** Stable machine code (e.g. `unknownEntity`, `budget.instructions`, `suspended`). */
  code: z.string().min(1).max(64),
  message: z.string().max(280),
  /** JSON path inside the behaviour document, when applicable. */
  path: z.string().max(200),
});
export type BehaviourDiagnostic = z.infer<typeof BehaviourDiagnostic>;

/** Behaviour problems (invalid / disabled / suspended instances), sent to builders. */
export const GameDiagnostics = z.strictObject({ diagnostics: z.array(BehaviourDiagnostic).max(256) });
export type GameDiagnostics = z.infer<typeof GameDiagnostics>;

/** Client -> server: leave the results screen and return to build mode (restores the authored world). */
export const RoundReturnRequest = z.strictObject({});
