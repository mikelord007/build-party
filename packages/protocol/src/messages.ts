import { z } from "zod";
import { utf8ByteLength } from "./canonical.js";
import { ClientProposal } from "./change.js";
import { GameMode, GameRules } from "./environment.js";
import { ContentHash, EntityId, Id, JobId, NameKey, OperationId, RevisionId, UserId } from "./ids.js";
import { JobError, JobResultBounds, JobStatus, JobStep, Ray } from "./jobs.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { AppliedOperation, ConflictReport, ResolutionChoice, ValidationError } from "./operation.js";
import { AABB, Colour, EpochMs, RevisionNumber, Role, Vec3 } from "./primitives.js";
import { AssetKind } from "./manifests.js";
import { WorldState } from "./world/state.js";
import { GameDiagnostics, GameEvents, GameInventory, GameVisibility, RoundReturnRequest } from "./game.js";
import { AvatarDisplay } from "./api.js";

const Axis = z.number().min(-1).max(1);

// ---------------------------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------------------------

/** Per-tick player input (sent at the client tick rate). */
export const PlayerInput = z.strictObject({
  seq: z.number().int().min(0),
  /** Seconds this input covers. */
  dt: z.number().gt(0).max(0.25),
  /** Move axes in the player's facing frame: x = strafe right, z = forward. */
  move: z.tuple([Axis, Axis]),
  yawDeg: z.number().min(-360).max(360),
  jump: z.boolean(),
  sprint: z.boolean(),
  flyUp: z.boolean(),
  flyDown: z.boolean(),
  interact: z.boolean(),
  /**
   * Optional analog flight climb axis in [-1, 1] (1 = climb at full speed, -1 = descend, 0 = hold
   * altitude). When present it replaces `flyUp` / `flyDown` / `jump` as the vertical flight
   * control (entering flight still needs `flyUp`, or `flyVertical > 0.5`). Omitted = legacy booleans.
   */
  flyVertical: Axis.optional(),
  /**
   * Optional hover brake. While flying, `true` ignores move / vertical input and brakes all
   * velocity to zero quickly so the avatar stops and holds its position in mid-air. Default false.
   */
  flyHover: z.boolean().optional(),
});
export type PlayerInput = z.infer<typeof PlayerInput>;

export const PlayerInteract = z.strictObject({
  targetId: EntityId,
  action: z.enum(["use", "mount", "dismount", "collect", "talk", "open"]),
  seq: z.number().int().min(0),
});
export type PlayerInteract = z.infer<typeof PlayerInteract>;

/** Transient pointing / selection presence (never persisted). */
export const PresencePoint = z.strictObject({
  ray: Ray.nullable(),
  hit: Vec3.nullable(),
  selection: z.array(EntityId).max(64),
  workArea: AABB.nullable(),
});
export type PresencePoint = z.infer<typeof PresencePoint>;

export const EditResolve = z.strictObject({
  /** Operation that came back as `edit.conflict`. */
  operationId: OperationId,
  choice: ResolutionChoice,
  /** Required when choice is `retarget`. */
  retargetId: EntityId.optional(),
  /** Fresh operation id for the re-submitted proposal (idempotency). */
  newOperationId: OperationId.optional(),
});
export type EditResolve = z.infer<typeof EditResolve>;

/** Undo / redo the sender's most recent entry; `operationId` is the id the compensating op will get. */
export const EditUndoRedo = z.strictObject({ operationId: OperationId });
export type EditUndoRedo = z.infer<typeof EditUndoRedo>;

export const ChatTeamSend = z.strictObject({ text: z.string().trim().min(1).max(280) });

export const ReservationTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("entities"), ids: z.array(EntityId).min(1).max(64) }),
  z.strictObject({ kind: z.literal("region"), region: AABB }),
]);
export type ReservationTarget = z.infer<typeof ReservationTarget>;

/** Short, renewable soft lock for a drag or a terrain brush stroke. */
export const ReserveAcquire = z.strictObject({
  reservationId: Id,
  purpose: z.enum(["drag", "terrain", "agent"]),
  target: ReservationTarget,
  ttlMs: z.number().int().min(250).max(10_000),
});
export const ReserveRenew = z.strictObject({ reservationId: Id, ttlMs: z.number().int().min(250).max(10_000) });
export const ReserveRelease = z.strictObject({ reservationId: Id });

export const RoundStartRequest = z.strictObject({
  mode: GameMode.optional(),
  countdownSec: z.number().int().min(0).max(30).optional(),
  /**
   * Restart an ACTIVE round (applies rule / behaviour changes queued during it). Without it a
   * start request while a round runs is refused; after results it is a rematch.
   */
  restart: z.boolean().optional(),
});
export const RoundEndRequest = z.strictObject({ reason: z.literal("host").optional() });
export const WorldResyncRequest = z.strictObject({ knownRevision: RevisionNumber.nullable() });

/** Client -> server message map (type -> payload schema). */
export const ClientMessages = {
  "player.input": PlayerInput,
  "player.interact": PlayerInteract,
  "presence.point": PresencePoint,
  "edit.propose": ClientProposal,
  "edit.resolve": EditResolve,
  "edit.undo": EditUndoRedo,
  "edit.redo": EditUndoRedo,
  "chat.team": ChatTeamSend,
  "reserve.acquire": ReserveAcquire,
  "reserve.renew": ReserveRenew,
  "reserve.release": ReserveRelease,
  "round.start": RoundStartRequest,
  "round.end": RoundEndRequest,
  "round.return": RoundReturnRequest,
  "world.resync": WorldResyncRequest,
} as const;
export type ClientMessageType = keyof typeof ClientMessages;
export type ClientMessagePayload<T extends ClientMessageType> = z.infer<(typeof ClientMessages)[T]>;

// ---------------------------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------------------------

export const PresencePointBroadcast = z.strictObject({ ...PresencePoint.shape, userId: UserId });

export const EditCommitted = z.strictObject({
  operation: AppliedOperation,
  /** Hash of the revision manifest this operation produced (durable on disk before broadcast). */
  manifestHash: ContentHash.optional(),
  revisionId: RevisionId.optional(),
});

/** Why an edit was refused without a conflict report. */
export const EDIT_REJECTION_CODES = [
  "invalid",
  "forbidden",
  "reserved",
  "rateLimited",
  "leaseLost",
  "unavailable",
  "nothingToUndo",
  "nothingToRedo",
  "unknownOperation",
] as const;
export const EditRejectionCode = z.enum(EDIT_REJECTION_CODES);
export type EditRejectionCode = z.infer<typeof EditRejectionCode>;

export const EditRejected = z.strictObject({
  operationId: OperationId,
  errors: z.array(ValidationError),
  code: EditRejectionCode.optional(),
  /** Human-readable reason (never contains private prompt text). */
  message: z.string().max(280).optional(),
  /** Set for `reserved`: who holds the blocking reservation. */
  reservedBy: z.strictObject({ userId: UserId, reservationId: Id, expiresAt: EpochMs }).optional(),
});

/** Display info for a person named in a conflict (swatch colour = their player colour). */
export const ConflictPerson = z.strictObject({ displayName: z.string().min(1).max(40), colour: Colour });
export type ConflictPerson = z.infer<typeof ConflictPerson>;

export const EditConflict = z.strictObject({
  operationId: OperationId,
  report: ConflictReport,
  /** Resolutions the UI may offer (retarget only for deleted targets). */
  choices: z.array(ResolutionChoice).min(1),
  /** userId -> display name + player colour for every author named in the report. */
  people: z.record(UserId, ConflictPerson).optional(),
});

export const JobProgress = z.strictObject({
  jobId: JobId,
  creatorId: UserId,
  status: JobStatus,
  progress: z.number().min(0).max(1),
  steps: z.array(JobStep),
  error: JobError.optional(),
  operationIds: z.array(OperationId),
});

/** Score line for a user or a team. */
const ScoreLine = z.strictObject({ id: z.string().min(1).max(64), kind: z.enum(["user", "team"]), score: z.number().int() });

export const RoundStart = z.strictObject({
  roundId: Id,
  mode: GameMode,
  startsAt: EpochMs,
  durationSec: z.number().int().min(10).max(3600).nullable(),
  teams: z.array(z.strictObject({ teamId: NameKey, members: z.array(UserId) })),
});
export const RoundEnd = z.strictObject({
  roundId: Id,
  endedAt: EpochMs,
  reason: z.enum(["timeUp", "winCondition", "host", "abandoned"]),
  results: z.array(z.strictObject({ ...ScoreLine.shape, rank: z.number().int().min(1) })),
});
export const RoundState = z.strictObject({
  roundId: Id,
  phase: z.enum(["countdown", "running", "ended"]),
  remainingMs: z.number().int().min(0).nullable(),
  scores: z.array(ScoreLine),
});

/**
 * Game rules in force for the room's round (additive). Authored `state.rules` may hold changes that
 * are QUEUED until the next round; this message carries what the running round actually uses.
 * Sent to every joiner (after `world.snapshot`) and broadcast whenever the active or queued rules
 * change (a round start / return applies the queued rules; safe edits apply at once).
 */
export const RoundRulesUpdate = z.strictObject({
  /** Rules in force now (in the lobby: the rules the next round starts with). */
  rules: GameRules,
  /** Unsafe rule changes waiting for the next round (null = none). */
  queued: GameRules.nullable(),
  /** Round the rules belong to (null when no round has started yet). */
  roundId: Id.nullable(),
});
export type RoundRulesUpdate = z.infer<typeof RoundRulesUpdate>;

/**
 * Round host lock (additive). While `locked`, only `holderId` (the world owner) may start, end,
 * restart or return from rounds. Sent to every joiner and broadcast whenever the lock (or its
 * holder) changes.
 */
export const RoundHostLock = z.strictObject({
  locked: z.boolean(),
  /** Who holds the lock: the world owner's user id while locked; null when unlocked or unknown. */
  holderId: UserId.nullable(),
  /** `rules`: the world's `rules.hostLock`; `session`: a session-level override. */
  source: z.enum(["rules", "session"]),
  /** Server epoch ms of the last lock change (room creation time when it never changed). */
  changedAt: EpochMs,
  /** True in rooms of a published game: while unlocked, any player (not only builders) may run rounds. */
  open: z.boolean().optional(),
});
export type RoundHostLock = z.infer<typeof RoundHostLock>;

export const WorldResync = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("snapshot"), state: WorldState }),
  z.strictObject({ mode: z.literal("operations"), fromRevision: RevisionNumber, toRevision: RevisionNumber, operations: z.array(AppliedOperation) }),
]);

/** Content-addressed blob a snapshot depends on (fetch via the asset gateway). */
export const SnapshotAsset = z.strictObject({ hash: ContentHash, kind: AssetKind, bytes: z.number().int().min(0) });
export type SnapshotAsset = z.infer<typeof SnapshotAsset>;

/**
 * Full authored world at one revision: sent once on join, and again when a client resyncs after a
 * gap too large to fill with operations. Afterwards the client applies `edit.committed` deltas whose
 * `operation.revision` is exactly `revision + 1`, `+ 2`, ...; on a gap it sends `world.resync`.
 */
export const WorldSnapshot = z.strictObject({
  revision: RevisionNumber,
  revisionId: RevisionId.nullable(),
  manifestHash: ContentHash.nullable(),
  state: WorldState,
  /** Baked height grid (generator output + edits) for `state.terrain`, BPHF-encoded; null = regenerate. */
  terrainHeights: ContentHash.nullable(),
  /** Every blob the state references (models, behaviours, terrain, ...). */
  assets: z.array(SnapshotAsset),
  /**
   * The RECEIVING user's undo/redo history on this branch (server-persisted, survives a refresh).
   * Additive: absent from older servers and on release (published) rooms.
   */
  undo: z
    .strictObject({
      undo: z.number().int().min(0),
      redo: z.number().int().min(0),
      /** Label of the entry the next undo / redo would revert / re-apply. */
      undoLabel: z.string().max(200).nullable(),
      redoLabel: z.string().max(200).nullable(),
    })
    .optional(),
});
export type WorldSnapshot = z.infer<typeof WorldSnapshot>;

/** The receiving client's role changed while connected (takes effect immediately). */
export const RoleUpdate = z.strictObject({ role: Role });

/**
 * Multi-seat (one user, several tabs in one room): the user has ONE player identity; the newest
 * tab controls it. `openedElsewhere`: this tab became a passive viewer (its player entry left
 * `state.players`; inputs / interactions are ignored; edits and chat still work). Rejoin with a
 * fresh ticket to take control back. `seatActive`: this tab controls the player again (the other
 * tab left); its `state.players` entry is back.
 */
export const SERVER_NOTICE_CODES = ["leaseLost", "shuttingDown", "rateLimited", "removed", "resyncRequired", "kicked", "refused", "openedElsewhere", "seatActive"] as const;
export const ServerNotice = z.strictObject({
  code: z.enum(SERVER_NOTICE_CODES),
  message: z.string().max(280),
  /** Client should reconnect (fetch a fresh room ticket) after about this many ms. */
  reconnectAfterMs: z.number().int().min(0).max(600_000).optional(),
});
export type ServerNotice = z.infer<typeof ServerNotice>;

export const ChatTeamBroadcast = z.strictObject({ from: UserId, teamId: NameKey, text: z.string().min(1).max(280), at: EpochMs });

/**
 * A player changed their profile (`PATCH /api/me/profile`) while in the room. Broadcast to everyone
 * in every room the user is in; the synced `players` entries (`name`, `colour`, `body`, `hat`,
 * `face`) are updated in the same patch.
 */
export const PlayerProfileUpdate = z.strictObject({
  userId: UserId,
  displayName: z.string().min(1).max(40),
  avatarColour: Colour,
  avatar: AvatarDisplay,
});
export type PlayerProfileUpdate = z.infer<typeof PlayerProfileUpdate>;

/** Resolved placement of a job step (or a whole job): ground position and placeholder bounds. */
export const JobPlacement = z.strictObject({ position: Vec3, bounds: JobResultBounds, estimated: z.boolean() });
export type JobPlacement = z.infer<typeof JobPlacement>;

/**
 * Private agent focus hint: what the receiving user's own agent job is working on right now
 * (camera / indicator target). Sent ONLY to the job creator's connections, never broadcast.
 */
export const AgentFocus = z.strictObject({
  jobId: JobId,
  /** Plan step the hint belongs to (null = the job as a whole). */
  stepId: z.string().min(1).max(64).nullable(),
  /** Root entities the step produced or is editing (max 32). */
  entityIds: z.array(EntityId).max(32),
  /** World-space region to frame (null = frame `entityIds`). */
  bounds: AABB.nullable(),
  /**
   * Optional (additive): where the step's build will land, resolved BEFORE the worker runs, so the
   * client can draw the placeholder there. `estimated` is true while the size is the planner's
   * estimate (the step's later `focus` carries the real bounds).
   */
  placement: JobPlacement.optional(),
  at: EpochMs,
});
export type AgentFocus = z.infer<typeof AgentFocus>;

export const ReserveState = z.strictObject({
  reservationId: Id,
  status: z.enum(["granted", "denied", "renewed", "expired", "released"]),
  holder: UserId,
  expiresAt: EpochMs.optional(),
  /** The reservation that blocked a denied request. */
  conflictWith: Id.optional(),
});

/** Server -> client message map (type -> payload schema). */
export const ServerMessages = {
  "presence.point": PresencePointBroadcast,
  "edit.committed": EditCommitted,
  "edit.rejected": EditRejected,
  "edit.conflict": EditConflict,
  "job.progress": JobProgress,
  "round.start": RoundStart,
  "round.end": RoundEnd,
  "round.state": RoundState,
  "world.resync": WorldResync,
  "chat.team": ChatTeamBroadcast,
  "reserve.state": ReserveState,
  "world.snapshot": WorldSnapshot,
  "role.update": RoleUpdate,
  "server.notice": ServerNotice,
  "game.event": GameEvents,
  "game.visibility": GameVisibility,
  "game.inventory": GameInventory,
  "game.diagnostics": GameDiagnostics,
  "player.profile": PlayerProfileUpdate,
  "agent.focus": AgentFocus,
  "round.rules": RoundRulesUpdate,
  "round.hostLock": RoundHostLock,
} as const;
export type ServerMessageType = keyof typeof ServerMessages;
export type ServerMessagePayload<T extends ServerMessageType> = z.infer<(typeof ServerMessages)[T]>;

// ---------------------------------------------------------------------------------------------
// Size and rate limits (data, enforced by the server; asserted by tests)
// ---------------------------------------------------------------------------------------------

/**
 * Max encoded payload bytes per client message type, measured as UTF-8 bytes of `JSON.stringify(payload)`
 * (msgpack encodings are no larger for these payloads).
 */
export const CLIENT_MESSAGE_MAX_BYTES: Readonly<Record<ClientMessageType, number>> = {
  "player.input": 256,
  "player.interact": 256,
  "presence.point": 4 * 1024,
  "edit.propose": DEFAULT_LIMITS.maxProposalBytes,
  "edit.resolve": 512,
  "edit.undo": 256,
  "edit.redo": 256,
  "chat.team": 1024,
  "reserve.acquire": 4 * 1024,
  "reserve.renew": 256,
  "reserve.release": 256,
  "round.start": 256,
  "round.end": 256,
  "round.return": 64,
  "world.resync": 256,
};

/** Max encoded bytes per server message type (snapshots are chunked by the transport above this). */
export const SERVER_MESSAGE_MAX_BYTES: Readonly<Record<ServerMessageType, number>> = {
  "presence.point": 4 * 1024,
  "edit.committed": 512 * 1024,
  "edit.rejected": 64 * 1024,
  "edit.conflict": 128 * 1024,
  "job.progress": 16 * 1024,
  "round.start": 16 * 1024,
  "round.end": 32 * 1024,
  "round.state": 16 * 1024,
  "world.resync": 16 * 1024 * 1024,
  "chat.team": 1024,
  "reserve.state": 512,
  "world.snapshot": 16 * 1024 * 1024,
  "role.update": 256,
  "server.notice": 1024,
  "game.event": 64 * 1024,
  "game.visibility": 128 * 1024,
  "game.inventory": 8 * 1024,
  "game.diagnostics": 128 * 1024,
  "player.profile": 512,
  "agent.focus": 4 * 1024,
  "round.rules": 64 * 1024,
  "round.hostLock": 256,
};

export interface RateLimit {
  /** Sustained refill rate. */
  readonly tokensPerSec: number;
  /** Bucket size (max burst). */
  readonly burst: number;
}

/** Token-bucket limits per client message type, per connection. */
export const CLIENT_RATE_LIMITS: Readonly<Record<ClientMessageType, RateLimit>> = {
  "player.input": { tokensPerSec: 60, burst: 90 },
  "player.interact": { tokensPerSec: 5, burst: 10 },
  "presence.point": { tokensPerSec: 15, burst: 20 },
  "edit.propose": { tokensPerSec: 10, burst: 30 },
  "edit.resolve": { tokensPerSec: 2, burst: 5 },
  "edit.undo": { tokensPerSec: 5, burst: 10 },
  "edit.redo": { tokensPerSec: 5, burst: 10 },
  "chat.team": { tokensPerSec: 1, burst: 5 },
  "reserve.acquire": { tokensPerSec: 10, burst: 20 },
  "reserve.renew": { tokensPerSec: 10, burst: 20 },
  "reserve.release": { tokensPerSec: 10, burst: 20 },
  "round.start": { tokensPerSec: 0.2, burst: 2 },
  "round.end": { tokensPerSec: 0.2, burst: 2 },
  "round.return": { tokensPerSec: 0.2, burst: 2 },
  "world.resync": { tokensPerSec: 0.5, burst: 3 },
};

/** UTF-8 bytes of `JSON.stringify(payload)`; Infinity for unserialisable payloads. */
export function encodedSize(payload: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    return Infinity;
  }
  return json === undefined ? Infinity : utf8ByteLength(json);
}

export type MessageParseResult<T> =
  | { ok: true; payload: T }
  | { ok: false; error: "unknownType" }
  | { ok: false; error: "tooLarge"; bytes: number; limit: number }
  | { ok: false; error: "invalid"; issues: z.core.$ZodIssue[] };

function isClientType(type: string): type is ClientMessageType {
  return Object.prototype.hasOwnProperty.call(ClientMessages, type);
}

/** Size-check then strictly parse a client message. Use on every inbound message. */
export function parseClientMessage<T extends ClientMessageType>(type: T, payload: unknown): MessageParseResult<ClientMessagePayload<T>>;
export function parseClientMessage(type: string, payload: unknown): MessageParseResult<unknown>;
export function parseClientMessage(type: string, payload: unknown): MessageParseResult<unknown> {
  if (!isClientType(type)) return { ok: false, error: "unknownType" };
  const limit = CLIENT_MESSAGE_MAX_BYTES[type];
  // Iterative depth guard BEFORE any recursive walk (JSON.stringify, Zod): a deeply nested
  // `before` / `value` would otherwise overflow the stack inside the parser.
  if (nestingDepthExceeds(payload, CLIENT_MESSAGE_MAX_DEPTH)) return invalidIssue(payload, `message nests deeper than ${CLIENT_MESSAGE_MAX_DEPTH} levels`);
  const bytes = encodedSize(payload);
  if (bytes > limit) return { ok: false, error: "tooLarge", bytes, limit };
  try {
    const r = (ClientMessages[type] as z.ZodType).safeParse(payload);
    return r.success ? { ok: true, payload: r.data } : { ok: false, error: "invalid", issues: r.error.issues };
  } catch {
    // A schema refinement must never take the caller down: hostile input is just invalid.
    return invalidIssue(payload, "message could not be validated");
  }
}

/** Max nesting of arrays / objects in a client message (real messages stay well under 16). */
export const CLIENT_MESSAGE_MAX_DEPTH = 32;

function invalidIssue(payload: unknown, message: string): MessageParseResult<unknown> {
  return { ok: false, error: "invalid", issues: [{ code: "custom", message, path: [], input: payload } as unknown as z.core.$ZodIssue] };
}

/** True when `value` nests arrays / objects deeper than `max` (iterative: never recurses). */
export function nestingDepthExceeds(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop() as [unknown, number];
    if (v === null || typeof v !== "object" || ArrayBuffer.isView(v)) continue;
    if (d + 1 > max) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) {
      if (child !== null && typeof child === "object") stack.push([child, d + 1]);
    }
  }
  return false;
}

/** Strictly parse a server message (clients validate what they receive, too). */
export function parseServerMessage<T extends ServerMessageType>(type: T, payload: unknown): MessageParseResult<ServerMessagePayload<T>>;
export function parseServerMessage(type: string, payload: unknown): MessageParseResult<unknown>;
export function parseServerMessage(type: string, payload: unknown): MessageParseResult<unknown> {
  if (!Object.prototype.hasOwnProperty.call(ServerMessages, type)) return { ok: false, error: "unknownType" };
  const t = type as ServerMessageType;
  const r = (ServerMessages[t] as z.ZodType).safeParse(payload);
  return r.success ? { ok: true, payload: r.data } : { ok: false, error: "invalid", issues: r.error.issues };
}
