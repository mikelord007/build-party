import type { GameMode, GameRules, Role, WorldState } from "@buildparty/protocol";
import type { CharacterState, DynamicObject, MoveInput } from "@buildparty/simulation";

/**
 * Seam between the room and game logic (rounds, scoring, interactions, behaviours). The room owns
 * identity, seats, input validation, physics stepping order and replication; a GameplayHost owns
 * the rules. The implementation is `SdkGameplay` (`src/gameplay/`), built on `@buildparty/game-sdk`.
 *
 * Per tick the room calls: `beforePhysics()` -> `physics.step()` -> `stepPlayer()` per simulated
 * input -> trigger events -> `tick()`. Gameplay players are keyed by userId: ONE player identity
 * per user per room. A user with several seats (tabs) plays through its single ACTIVE seat: the
 * newest tab takes over (keeping position, mount, scores, team, round membership), older tabs
 * become passive viewers (no avatar in `state.players`, inputs / interactions ignored) and get
 * `server.notice { code: "openedElsewhere" }`; when the active tab leaves, the newest remaining
 * tab is promoted (`server.notice { code: "seatActive" }`). Scores can therefore never double-count.
 */
export interface RoundView {
  roundId: string;
  /** "idle" | "countdown" | "running" | "ended" */
  phase: "idle" | "countdown" | "running" | "ended";
  /** SDK stage: lobby | countdown | active | results. */
  stage: string;
  mode: string;
  remainingMs: number;
  startsAt: number;
  winner: string;
  hostLocked: boolean;
  queuedChanges: number;
  scores: { id: string; kind: "user" | "team"; score: number; rank: number; lap: number; checkpoint: number; finishedMs: number }[];
}

export interface RoundRecord {
  roundId: string;
  mode: string;
  reason: string;
  winner: string | null;
  durationMs: number;
  results: { id: string; kind: "user" | "team"; score: number; rank: number }[];
}

export interface GameplayRoomApi {
  now(): number;
  broadcast(type: string, payload: unknown): void;
  /** Send to every connected seat of a user. */
  sendToUser(userId: string, type: string, payload: unknown): void;
  /** Send to every connected seat whose role may edit (builders + owner). */
  sendToBuilders(type: string, payload: unknown): void;
  setRound(view: RoundView): void;
  /** Replicated dynamic objects (full list, sorted by id). */
  setDynamic(objects: readonly DynamicObject[]): void;
  /** Effective (authored + gameplay overlay) environment changed. */
  environmentChanged(): void;
  /** Best-effort durable record of a finished round (never per frame). */
  recordRound(r: RoundRecord): void;
  /** The round's active / queued rules changed (round start / return, safe edit). */
  rulesChanged(view: RoundRulesView): void;
  /** The round host lock changed. */
  hostLockChanged(view: HostLockView): void;
}

/** Rules the round uses (authored `state.rules` may hold changes queued for the next round). */
export interface RoundRulesView {
  rules: GameRules;
  queued: GameRules | null;
  roundId: string | null;
}

export interface HostLockView {
  locked: boolean;
  source: "rules" | "session";
}

export type InteractOutcome = { ok: true } | { ok: false; reason: "missing" | "outOfReach" | "cooldown" | "notAllowed" | "alreadyClaimed" };

export interface GameplayHost {
  /** Add / update a gameplay player (seat joined or role changed). */
  addPlayer(userId: string, role: Role, position: readonly number[]): void;
  setRole(userId: string, role: Role): void;
  /** Connection lost (grace) / regained: a lost rider is released safely. */
  setConnected(userId: string, connected: boolean): void;
  /** Player left for good (not a reconnect grace). */
  onPlayerRemoved(userId: string): void;
  /** Authored world changed (after the room synced physics). */
  worldChanged(state: WorldState): void;
  /** Before `physics.step()`: movers, unridden NPCs / mounts. */
  beforePhysics(): void;
  /** Advance one player's character by one validated input (replaces a bare `stepCharacter`). */
  stepPlayer(userId: string, char: CharacterState, input: MoveInput, dt: number, canFly: boolean): CharacterState;
  /** Server-side override (teleport, respawn, mount seat...) for a player who sent no input this tick. */
  takeOverride(userId: string): CharacterState | null;
  /** Triggers entered / left this tick (subject ids are userIds). */
  onTrigger(ev: { type: "enter" | "leave"; subjectId: string; triggerId: string }): void;
  /** Called once per simulation tick after physics, characters and triggers. */
  tick(dtSec: number, state: WorldState): void;
  /** A `player.interact` from a seat whose eye is at `eye` (reach is validated here). */
  interact(userId: string, targetId: string, eye: readonly number[]): InteractOutcome;
  startRound(byUserId: string, req: { mode?: GameMode | undefined; countdownSec?: number | undefined; restart?: boolean | undefined }): { ok: boolean; reason?: string };
  endRound(byUserId: string): { ok: boolean; reason?: string };
  /** Leave results / abort and restore the authored world (build mode). */
  returnToBuild(byUserId: string): { ok: boolean; reason?: string };
  /** Flight permission after gameplay grants (base = rule-derived). */
  canFly(userId: string, base: boolean): boolean;
  /** Team of a player ("" = none). */
  teamOf(userId: string): string;
  /** Things a late joiner needs beyond synced state (visibility, inventory, diagnostics, round rules). */
  sendJoinViews(userId: string, isBuilder: boolean): void;
  /** Rules in force for the current / next round, plus any queued change. */
  roundRules(): RoundRulesView;
  /** Current host lock state. */
  hostLock(): HostLockView;
  dispose(): void;
}
