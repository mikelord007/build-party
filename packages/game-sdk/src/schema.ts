/**
 * The behaviour document: versioned, Zod-validated JSON. Behaviours are DATA — a fixed vocabulary
 * of events, predicates, actions and values; nothing is evaluated as code. Every node is an object
 * discriminated by `type`. See README "Vocabulary".
 */
import { z } from "zod";
import { EntityId, NameKey } from "@buildparty/protocol";

export const BEHAVIOUR_SCHEMA_VERSION = 1 as const;
/** Semver of the vocabulary. Documents declare the SDK version they were written for. */
export const SDK_VERSION = "1.0.0";
export const SDK_MAJOR = 1;

const Num = z.number().finite().min(-1e6).max(1e6);
export const V3 = z.tuple([Num, Num, Num]);
export type V3 = z.infer<typeof V3>;
const Text = z.string().max(200);
const Seconds = z.number().finite().min(0).max(3600);

// ---------------------------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------------------------

/** Which entity / entities an action or predicate refers to. Multi-match selectors act on all (sorted by id). */
export const Target = z.union([
  /** The entity this behaviour is attached to. */
  z.literal("self"),
  /** The entity the triggering event was about (interacted, entered, collected...). */
  z.literal("event"),
  z.strictObject({ id: EntityId }),
  z.strictObject({ tag: NameKey }),
  /** Prefab part of `self` (`<selfId>-<key>`, procgen child id). */
  z.strictObject({ child: NameKey }),
  /** Entity id given by a parameter of type `entity` (or tag param → all tagged). */
  z.strictObject({ param: NameKey }),
  /** Runtime group (filled by `find` / `spawn` / `npcSpawn`). */
  z.strictObject({ group: NameKey }),
  /** Closest entity with the tag to `self`. */
  z.strictObject({ nearest: NameKey }),
]);
export type Target = z.infer<typeof Target>;

/** Which players. */
export const PlayerSel = z.union([
  /** The player who caused the event. */
  z.literal("event"),
  z.literal("all"),
  /** Rider of `self` (mounts / vehicles). */
  z.literal("rider"),
  z.strictObject({ team: NameKey }),
  /** Players within this radius (m) of `self`. */
  z.strictObject({ within: z.number().gt(0).max(500) }),
  /** Leader(s) of the round (highest score). */
  z.literal("leader"),
]);
export type PlayerSel = z.infer<typeof PlayerSel>;

/** A world position. */
export const Pos = z.union([
  V3,
  z.literal("self"),
  /** Position of the event player. */
  z.literal("player"),
  z.strictObject({ at: Target, anchor: NameKey.optional(), offset: V3.optional() }),
  z.strictObject({ param: NameKey }),
]);
export type Pos = z.infer<typeof Pos>;

// ---------------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------------

export const MATH_OPS = ["+", "-", "*", "/", "min", "max", "mod"] as const;
export const EVENT_FIELDS = ["amount", "index", "lap", "rank", "value", "timeMs"] as const;

export type Expr =
  | number
  | boolean
  | string
  | V3
  | { param: string }
  | { var: string; of?: Target | PlayerSel | undefined }
  | { op: (typeof MATH_OPS)[number]; a: Expr; b: Expr }
  | { random: [Expr, Expr] }
  | { event: (typeof EVENT_FIELDS)[number] }
  | { count: CountQuery }
  | { score: PlayerSel }
  | { distance: [Pos, Pos] }
  | { tick: true };

export const CountQuery = z.union([
  z.strictObject({ players: PlayerSel }),
  z.strictObject({ tagged: NameKey }),
  z.strictObject({ group: NameKey }),
  /** Items of a kind held by the event player. */
  z.strictObject({ item: NameKey }),
  /** Entities with the tag claimed (collected) by the event player this round. */
  z.strictObject({ claimed: NameKey }),
]);
export type CountQuery = z.infer<typeof CountQuery>;

export const Expr: z.ZodType<Expr> = z.lazy(() =>
  z.union([
    Num,
    z.boolean(),
    Text,
    V3,
    z.strictObject({ param: NameKey }),
    z.strictObject({ var: NameKey, of: z.union([Target, PlayerSel]).optional() }),
    z.strictObject({ op: z.enum(MATH_OPS), a: Expr, b: Expr }),
    z.strictObject({ random: z.tuple([Expr, Expr]) }),
    z.strictObject({ event: z.enum(EVENT_FIELDS) }),
    z.strictObject({ count: CountQuery }),
    z.strictObject({ score: PlayerSel }),
    z.strictObject({ distance: z.tuple([Pos, Pos]) }),
    z.strictObject({ tick: z.literal(true) }),
  ]),
) as z.ZodType<Expr>;

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export const ROUND_PHASES = ["lobby", "countdown", "active", "results"] as const;
export const RoundPhase = z.enum(ROUND_PHASES);
export type RoundPhase = z.infer<typeof RoundPhase>;

const T = <K extends string, S extends z.ZodRawShape>(type: K, shape: S) => z.strictObject({ type: z.literal(type), ...shape });
const TargetOpt = { target: Target.optional() };

export const Event = z.discriminatedUnion("type", [
  /** Instance activated (world load, behaviour attached / edited, round reset). */
  T("start", {}),
  T("interact", TargetOpt),
  T("triggerEnter", TargetOpt),
  T("triggerLeave", TargetOpt),
  /** A player touches (stands on / bumps) the target's solid collider. */
  T("collision", TargetOpt),
  T("playerJoin", {}),
  T("playerLeave", {}),
  T("timer", { name: NameKey }),
  /** Repeating clock (>= 0.1 s). */
  T("every", { seconds: z.number().min(0.1).max(3600) }),
  T("checkpoint", { index: z.number().int().min(0).max(255).optional() }),
  T("finish", {}),
  T("roundStart", {}),
  T("roundEnd", {}),
  T("phase", { phase: RoundPhase }),
  T("proximity", {
    /** Who approaches `self` (or `target`): players or entities with a tag (e.g. a dragon). */
    subject: z.union([z.literal("player"), z.strictObject({ tag: NameKey })]),
    radius: z.number().gt(0).max(200),
    edge: z.enum(["enter", "leave"]),
    target: Target.optional(),
  }),
  T("varChanged", { var: NameKey }),
  T("itemCollected", { item: NameKey.optional() }),
  T("mounted", TargetOpt),
  T("dismounted", TargetOpt),
  T("signal", { name: NameKey }),
]);
export type Event = z.infer<typeof Event>;
export type EventType = Event["type"];

// ---------------------------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------------------------

export const CMP_OPS = ["==", "!=", "<", "<=", ">", ">="] as const;
export type Pred =
  | { type: "compare"; op: (typeof CMP_OPS)[number]; a: Expr; b: Expr }
  | { type: "and"; all: Pred[] }
  | { type: "or"; any: Pred[] }
  | { type: "not"; not: Pred }
  | { type: "hasTag"; target: Target; tag: string }
  | { type: "distance"; from: Pos; to: Pos; op: (typeof CMP_OPS)[number]; value: Expr }
  | { type: "team"; team: string }
  | { type: "role"; role: "owner" | "builder" | "player" | "spectator" }
  | { type: "phase"; phase: RoundPhase | "build" }
  | { type: "hasItem"; item: string; count?: Expr | undefined }
  | { type: "chance"; p: Expr }
  | { type: "isMounted" }
  | { type: "isRider"; target?: Target | undefined }
  | { type: "claimed"; target?: Target | undefined }
  | { type: "hidden"; target: Target };

export const Pred: z.ZodType<Pred> = z.lazy(() =>
  z.discriminatedUnion("type", [
    T("compare", { op: z.enum(CMP_OPS), a: Expr, b: Expr }),
    T("and", { all: z.array(Pred).min(1).max(16) }),
    T("or", { any: z.array(Pred).min(1).max(16) }),
    T("not", { not: Pred }),
    T("hasTag", { target: Target, tag: NameKey }),
    T("distance", { from: Pos, to: Pos, op: z.enum(CMP_OPS), value: Expr }),
    T("team", { team: NameKey }),
    T("role", { role: z.enum(["owner", "builder", "player", "spectator"]) }),
    T("phase", { phase: z.union([RoundPhase, z.literal("build")]) }),
    T("hasItem", { item: NameKey, count: Expr.optional() }),
    T("chance", { p: Expr }),
    T("isMounted", {}),
    T("isRider", TargetOpt),
    T("claimed", TargetOpt),
    T("hidden", { target: Target }),
  ]),
) as z.ZodType<Pred>;

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

/** Item kind: literal name or a string param. */
export const ItemRef = z.union([NameKey, z.strictObject({ param: NameKey })]);
export type ItemRef = z.infer<typeof ItemRef>;

export const EASINGS = ["linear", "easeIn", "easeOut", "easeInOut"] as const;
export const MOUNT_MODELS = ["dragon", "horse", "kart", "hoverKart", "boat", "seat"] as const;
export type MountModel = (typeof MOUNT_MODELS)[number];
export const EFFECTS = ["boost", "slick", "shield", "grow", "magnet"] as const;

export type Action =
  // World
  | { type: "spawn"; prefab: string; at: Pos; yaw?: Expr | undefined; count?: Expr | undefined; spread?: Expr | undefined; group?: string | undefined; tags?: string[] | undefined }
  | { type: "find"; tag?: string | undefined; near?: { at: Pos; radius: Expr } | undefined; into: string }
  | { type: "group"; name: string; target: Target; clear?: boolean | undefined }
  | { type: "moveTo"; target: Target; to?: Pos | undefined; by?: V3 | undefined; seconds: Expr; easing?: (typeof EASINGS)[number] | undefined }
  | { type: "rotateTo"; target: Target; axis: V3 | { param: string }; degrees: Expr; pivot?: V3 | string | undefined; seconds: Expr; easing?: (typeof EASINGS)[number] | undefined }
  | { type: "resetPose"; target: Target; seconds?: Expr | undefined }
  | { type: "motion"; target: Target; kind: "spin" | "swing" | "slide"; axis?: V3 | { param: string } | undefined; period: Expr; degrees?: Expr | undefined; offset?: V3 | { param: string } | undefined }
  | { type: "remove"; target: Target }
  | { type: "restore"; target: Target }
  | { type: "show"; target: Target; players?: PlayerSel | undefined }
  | { type: "hide"; target: Target; players?: PlayerSel | undefined }
  | { type: "setWeather"; kind: "clear" | "rain" | "snow" | "fog"; intensity: Expr }
  | { type: "setTimeOfDay"; hours: Expr }
  | { type: "setLakeFrozen"; frozen: boolean | "auto" }
  | { type: "sound"; name: string; at?: Pos | undefined; volume?: Expr | undefined }
  | { type: "animate"; target: Target; clip: string; loop?: boolean | undefined }
  // Players
  | { type: "allowFlight"; players: PlayerSel; allowed: boolean | null }
  | { type: "giveItem"; players: PlayerSel; item: ItemRef; count?: Expr | undefined }
  | { type: "takeItem"; players: PlayerSel; item: ItemRef; count?: Expr | undefined }
  | { type: "addScore"; players: PlayerSel; amount: Expr }
  | { type: "mount"; players: PlayerSel; target: Target }
  | { type: "dismount"; players: PlayerSel }
  | { type: "teleport"; players: PlayerSel; to: Pos }
  | { type: "respawn"; players: PlayerSel; at?: Pos | undefined }
  | { type: "toast"; players: PlayerSel; text: string; kind?: "info" | "success" | "warning" | undefined }
  | { type: "objective"; players: PlayerSel; text: string }
  | { type: "speed"; players: PlayerSel; multiplier: Expr; seconds: Expr }
  | { type: "launch"; players: PlayerSel; velocity: V3 | { param: string }; away?: boolean | undefined }
  | { type: "effect"; players: PlayerSel; effect: (typeof EFFECTS)[number]; seconds: Expr }
  // Characters
  | { type: "npcSpawn"; prefab: string; at: Pos; group?: string | undefined; hostile?: boolean | undefined; flying?: boolean | undefined }
  | { type: "npcPath"; target: Target; points: Pos[]; loop?: boolean | undefined; speed: Expr }
  | { type: "npcPatrol"; target: Target; points: Pos[]; speed: Expr }
  | { type: "npcOrbit"; target: Target; centre: Pos; radius: Expr; altitude: Expr; speed: Expr; clockwise?: boolean | undefined }
  | { type: "npcFollow"; target: Target; players: PlayerSel; distance: Expr; speed: Expr }
  | { type: "npcIdle"; target: Target }
  | { type: "npcReact"; target: Target; radius: Expr; reaction: "face" | "approach" | "flee" | "none" }
  | { type: "disposition"; target: Target; hostile: boolean }
  | { type: "makeMountable"; target: Target; model: MountModel; seat: string; seats?: Expr | undefined; preset?: Expr | undefined }
  // Rounds
  | { type: "makeCheckpoint"; target: Target; index: Expr; finish?: boolean | undefined }
  | { type: "makeSpawnPoint"; target: Target; anchor?: string | undefined; vehicle?: string | undefined }
  | { type: "makeRespawnPoint"; target: Target }
  | { type: "claim"; target: Target; item?: ItemRef | undefined; amount?: Expr | undefined; policy?: "rules" | "personal" | "contested" | undefined; replace?: boolean | undefined }
  | { type: "assignTeam"; players: PlayerSel; team: string }
  | { type: "checkpoint"; players: PlayerSel; index: Expr }
  | { type: "finish"; players: PlayerSel }
  | { type: "startRound"; countdownSec?: Expr | undefined }
  | { type: "endRound" }
  | { type: "resetRound" }
  | { type: "countdown"; seconds: Expr; text?: string | undefined }
  // Composition / state
  | { type: "seq"; do: Action[] }
  | { type: "parallel"; branches: Action[][] }
  | { type: "wait"; seconds: Expr }
  | { type: "repeat"; times: Expr; do: Action[] }
  | { type: "if"; cond: Pred; then: Action[]; else?: Action[] | undefined }
  | { type: "forEach"; players: PlayerSel; do: Action[] }
  | { type: "cooldown"; seconds: Expr; per?: "global" | "player" | undefined; key?: string | undefined }
  | { type: "setVar"; var: string; of?: Target | PlayerSel | undefined; value?: Expr | undefined; add?: Expr | undefined }
  | { type: "startTimer"; name: string; seconds: Expr; repeat?: boolean | undefined }
  | { type: "stopTimer"; name: string }
  | { type: "emit"; signal: string; target?: Target | undefined }
  | { type: "stop" };

const PS = { players: PlayerSel };
const Easing = z.enum(EASINGS).optional();

export const Action: z.ZodType<Action> = z.lazy(() => {
  const Body = z.array(Action).max(64);
  return z.discriminatedUnion("type", [
    T("spawn", { prefab: z.string().min(1).max(64), at: Pos, yaw: Expr.optional(), count: Expr.optional(), spread: Expr.optional(), group: NameKey.optional(), tags: z.array(NameKey).max(8).optional() }),
    T("find", { tag: NameKey.optional(), near: z.strictObject({ at: Pos, radius: Expr }).optional(), into: NameKey }),
    T("group", { name: NameKey, target: Target, clear: z.boolean().optional() }),
    T("moveTo", { target: Target, to: Pos.optional(), by: V3.optional(), seconds: Expr, easing: Easing }),
    T("rotateTo", { target: Target, axis: z.union([V3, z.strictObject({ param: NameKey })]), degrees: Expr, pivot: z.union([V3, NameKey]).optional(), seconds: Expr, easing: Easing }),
    T("resetPose", { target: Target, seconds: Expr.optional() }),
    T("motion", { target: Target, kind: z.enum(["spin", "swing", "slide"]), axis: z.union([V3, z.strictObject({ param: NameKey })]).optional(), period: Expr, degrees: Expr.optional(), offset: z.union([V3, z.strictObject({ param: NameKey })]).optional() }),
    T("remove", { target: Target }),
    T("restore", { target: Target }),
    T("show", { target: Target, players: PlayerSel.optional() }),
    T("hide", { target: Target, players: PlayerSel.optional() }),
    T("setWeather", { kind: z.enum(["clear", "rain", "snow", "fog"]), intensity: Expr }),
    T("setTimeOfDay", { hours: Expr }),
    T("setLakeFrozen", { frozen: z.union([z.boolean(), z.literal("auto")]) }),
    T("sound", { name: NameKey, at: Pos.optional(), volume: Expr.optional() }),
    T("animate", { target: Target, clip: NameKey, loop: z.boolean().optional() }),
    T("allowFlight", { ...PS, allowed: z.boolean().nullable() }),
    T("giveItem", { ...PS, item: ItemRef, count: Expr.optional() }),
    T("takeItem", { ...PS, item: ItemRef, count: Expr.optional() }),
    T("addScore", { ...PS, amount: Expr }),
    T("mount", { ...PS, target: Target }),
    T("dismount", { ...PS }),
    T("teleport", { ...PS, to: Pos }),
    T("respawn", { ...PS, at: Pos.optional() }),
    T("toast", { ...PS, text: Text, kind: z.enum(["info", "success", "warning"]).optional() }),
    T("objective", { ...PS, text: Text }),
    T("speed", { ...PS, multiplier: Expr, seconds: Expr }),
    T("launch", { ...PS, velocity: z.union([V3, z.strictObject({ param: NameKey })]), away: z.boolean().optional() }),
    T("effect", { ...PS, effect: z.enum(EFFECTS), seconds: Expr }),
    T("npcSpawn", { prefab: z.string().min(1).max(64), at: Pos, group: NameKey.optional(), hostile: z.boolean().optional(), flying: z.boolean().optional() }),
    T("npcPath", { target: Target, points: z.array(Pos).min(1).max(32), loop: z.boolean().optional(), speed: Expr }),
    T("npcPatrol", { target: Target, points: z.array(Pos).min(2).max(32), speed: Expr }),
    T("npcOrbit", { target: Target, centre: Pos, radius: Expr, altitude: Expr, speed: Expr, clockwise: z.boolean().optional() }),
    T("npcFollow", { target: Target, ...PS, distance: Expr, speed: Expr }),
    T("npcIdle", { target: Target }),
    T("npcReact", { target: Target, radius: Expr, reaction: z.enum(["face", "approach", "flee", "none"]) }),
    T("disposition", { target: Target, hostile: z.boolean() }),
    T("makeMountable", { target: Target, model: z.enum(MOUNT_MODELS), seat: NameKey, seats: Expr.optional(), preset: Expr.optional() }),
    T("makeCheckpoint", { target: Target, index: Expr, finish: z.boolean().optional() }),
    T("makeSpawnPoint", { target: Target, anchor: NameKey.optional(), vehicle: z.string().min(1).max(64).optional() }),
    T("makeRespawnPoint", { target: Target }),
    T("claim", { target: Target, item: ItemRef.optional(), amount: Expr.optional(), policy: z.enum(["rules", "personal", "contested"]).optional(), replace: z.boolean().optional() }),
    T("assignTeam", { ...PS, team: NameKey }),
    T("checkpoint", { ...PS, index: Expr }),
    T("finish", { ...PS }),
    T("startRound", { countdownSec: Expr.optional() }),
    T("endRound", {}),
    T("resetRound", {}),
    T("countdown", { seconds: Expr, text: Text.optional() }),
    T("seq", { do: Body }),
    T("parallel", { branches: z.array(Body).min(1).max(8) }),
    T("wait", { seconds: Expr }),
    T("repeat", { times: Expr, do: Body }),
    T("if", { cond: Pred, then: Body, else: Body.optional() }),
    T("forEach", { ...PS, do: Body }),
    T("cooldown", { seconds: Expr, per: z.enum(["global", "player"]).optional(), key: NameKey.optional() }),
    T("setVar", { var: NameKey, of: z.union([Target, PlayerSel]).optional(), value: Expr.optional(), add: Expr.optional() }),
    T("startTimer", { name: NameKey, seconds: Expr, repeat: z.boolean().optional() }),
    T("stopTimer", { name: NameKey }),
    T("emit", { signal: NameKey, target: Target.optional() }),
    T("stop", {}),
  ]);
}) as z.ZodType<Action>;
export type ActionType = Action["type"];

// ---------------------------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------------------------

export const PARAM_TYPES = ["number", "boolean", "string", "vec3", "entity", "tag", "prefab"] as const;
export const ParamType = z.enum(PARAM_TYPES);
export type ParamType = z.infer<typeof ParamType>;
export const ParamValue = z.union([Num, z.boolean(), z.string().max(256), V3]);
export type ParamValue = z.infer<typeof ParamValue>;

export const ParamDecl = z.strictObject({
  name: NameKey,
  type: ParamType,
  default: ParamValue,
  min: Num.optional(),
  max: Num.optional(),
  description: Text.optional(),
});
export type ParamDecl = z.infer<typeof ParamDecl>;

export const VAR_SCOPES = ["entity", "player", "team", "round", "world"] as const;
export const VarScope = z.enum(VAR_SCOPES);
export type VarScope = z.infer<typeof VarScope>;
export const VarDecl = z.strictObject({
  name: NameKey,
  scope: VarScope,
  type: z.enum(["number", "boolean", "string"]),
  default: z.union([Num, z.boolean(), z.string().max(256)]),
  min: Num.optional(),
  max: Num.optional(),
  /** Replicated to clients (HUD). */
  public: z.boolean().optional(),
});
export type VarDecl = z.infer<typeof VarDecl>;

export const Rule = z.strictObject({
  id: NameKey.optional(),
  on: Event,
  if: Pred.optional(),
  do: z.array(Action).min(1).max(64),
  /** Ignore re-triggers for this long (per triggering player when there is one). */
  cooldownSec: z.number().min(0).max(3600).optional(),
  /** Fire at most once per player / per round / per player per round / ever (session). */
  once: z.enum(["perPlayer", "perRound", "perPlayerRound", "forever"]).optional(),
  /** When the rule may fire: always, only during an active round, or only outside rounds (build / lobby). */
  when: z.enum(["always", "round", "build"]).optional(),
});
export type Rule = z.infer<typeof Rule>;

export const BehaviourDoc = z.strictObject({
  schemaVersion: z.literal(BEHAVIOUR_SCHEMA_VERSION),
  sdkVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  kind: z.literal("behaviour"),
  name: z.string().min(1).max(64),
  description: z.string().max(500).optional(),
  params: z.array(ParamDecl).max(32),
  vars: z.array(VarDecl).max(32),
  timers: z.array(NameKey).max(16),
  rules: z.array(Rule).min(1).max(48),
});
export type BehaviourDoc = z.infer<typeof BehaviourDoc>;

/** Seconds helper type used by the compiler. */
export const SecondsSchema = Seconds;
