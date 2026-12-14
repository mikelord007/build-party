import { z } from "zod";
import type { GalleryCardDto, LineageNodeDto } from "./branching.js";
import { AuthorVia } from "./entity.js";
import { GameMode } from "./environment.js";
import { BranchId, ContentHash, Id, InviteId, JobId, OperationId, ReleaseId, RevisionId, UserId, WorldId } from "./ids.js";
import { CostCategory, SelectionContext } from "./jobs.js";
import { Checkpoint, Lineage, RemixPermission, Visibility } from "./manifests.js";
import { Colour, EpochMs, InvitableRole, IsoTimestamp, RevisionNumber, Role } from "./primitives.js";
import { IslandParams } from "./terrain.js";

const Title = z.string().trim().min(1).max(80);
const DisplayName = z.string().trim().min(1).max(40);

// ---------------------------------------------------------------------------------------------
// Worlds
// ---------------------------------------------------------------------------------------------

export const CreateWorldRequest = z.strictObject({
  title: Title,
  description: z.string().max(500).optional(),
  /** The prompt the world was created from (private to members; never broadcast). */
  prompt: z.string().trim().min(1).max(2000).optional(),
  /** "Start Empty": skip the generated starter content (terrain + spawn point are still created). */
  startEmpty: z.boolean().optional(),
  terrain: z
    .strictObject({
      kind: z.enum(["island", "flat", "floatingIsland"]),
      seed: z.number().int().min(0).max(0xffffffff).optional(),
      params: IslandParams.optional(),
    })
    .optional(),
});
export type CreateWorldRequest = z.infer<typeof CreateWorldRequest>;

/**
 * One step of world creation, in order: `disk` (world disk created), `seed` (starter island committed
 * as revision 1), `room` (the world can be opened; its live room starts on the first join), `agent`
 * (pending: the creator's agent builds the prompt's pieces as separate jobs). Also streamed as SSE
 * `step` events when POST /api/worlds is called with `Accept: text/event-stream`.
 * Additive (prompted worlds only): `wake` (done: the agents started; the sky piece is already
 * running from the prompt's keywords) and `plan` (pending: the model is planning the pieces).
 */
export const WorldCreateStep = z.strictObject({
  key: z.enum(["disk", "seed", "room", "agent", "wake", "plan"]),
  label: z.string().min(1).max(120),
  status: z.enum(["done", "pending", "failed"]),
  /** Time this step took on the server (null when pending). */
  ms: z.number().int().min(0).nullable(),
  detail: z.string().max(200).nullable(),
});
export type WorldCreateStep = z.infer<typeof WorldCreateStep>;

export const CreateWorldResponse = z.strictObject({
  worldId: WorldId,
  branchId: BranchId,
  revision: RevisionNumber,
  /** Additive: the creation steps (see {@link WorldCreateStep}). */
  steps: z.array(WorldCreateStep).max(8).optional(),
});
export type CreateWorldResponse = z.infer<typeof CreateWorldResponse>;

// ---------------------------------------------------------------------------------------------
// Identity, invites, tickets
// ---------------------------------------------------------------------------------------------

export const GuestSessionRequest = z.strictObject({ displayName: DisplayName, avatarColour: Colour.optional() });
export type GuestSessionRequest = z.infer<typeof GuestSessionRequest>;

/** The eight player colours, in order (apps/web/src/styles/tokens.css `--player-1` .. `--player-8`). */
export const PLAYER_COLOURS = ["#F04C12", "#FBC82A", "#74F2BE", "#0A7C80", "#2FB4F8", "#9866F3", "#F27BB6", "#7F4708"] as const;
export type PlayerColourValue = (typeof PLAYER_COLOURS)[number];
/** A colour from {@link PLAYER_COLOURS} (exact uppercase hex). */
export const PlayerColour = Colour.refine((c) => (PLAYER_COLOURS as readonly string[]).includes(c), {
  message: "colour must be one of the eight player colours",
});

/** Avatar allow-lists; the first value of each list is the default. */
export const AVATAR_OPTIONS = {
  body: ["bean", "block", "cone", "orb"],
  hat: ["none", "partyHat", "hardHat", "crown", "wizardHat", "bucketHat", "antlers", "headphones"],
  face: ["dots", "sleepy", "wide", "visor"],
} as const;
export const AvatarOptions = z.strictObject({
  body: z.enum(AVATAR_OPTIONS.body),
  hat: z.enum(AVATAR_OPTIONS.hat),
  face: z.enum(AVATAR_OPTIONS.face),
});
export type AvatarOptions = z.infer<typeof AvatarOptions>;
export const DEFAULT_AVATAR: AvatarOptions = { body: "bean", hat: "none", face: "dots" };

/** Avatar as carried in tickets / room state: tolerant of options added later (max 20 chars each). */
export const AvatarDisplay = z.strictObject({ body: z.string().max(20), hat: z.string().max(20), face: z.string().max(20) });
export type AvatarDisplay = z.infer<typeof AvatarDisplay>;

/** `POST /api/auth/guest` body: guest session with optional player colour and avatar. */
export const GuestCreateRequest = GuestSessionRequest.extend({ avatarColour: PlayerColour.optional(), avatar: AvatarOptions.optional() });
export type GuestCreateRequest = z.infer<typeof GuestCreateRequest>;

/** `PATCH /api/me/profile` body (at least one field). */
export const ProfileUpdateRequest = z
  .strictObject({ displayName: DisplayName.optional(), avatarColour: PlayerColour.optional(), avatar: AvatarOptions.optional() })
  .refine((b) => b.displayName !== undefined || b.avatarColour !== undefined || b.avatar !== undefined, { message: "nothing to update" });
export type ProfileUpdateRequest = z.infer<typeof ProfileUpdateRequest>;

/** `POST /api/session/recover` body: a one-time recovery link token. */
export const RecoveryRedeemRequest = z.strictObject({ token: z.string().min(16).max(256) });
export type RecoveryRedeemRequest = z.infer<typeof RecoveryRedeemRequest>;

/** `PATCH /api/worlds/:worldId/members/:userId` body. */
export const MemberRoleChangeRequest = z.strictObject({ role: InvitableRole });
export type MemberRoleChangeRequest = z.infer<typeof MemberRoleChangeRequest>;

/** `POST /api/worlds/:worldId/transfer-ownership` body. */
export const TransferOwnershipRequest = z.strictObject({ userId: UserId });
export type TransferOwnershipRequest = z.infer<typeof TransferOwnershipRequest>;

/** `PATCH /api/worlds/:worldId` body (at least one field). */
export const WorldUpdateRequest = z
  .strictObject({ title: Title.optional(), description: z.string().max(500).optional(), visibility: Visibility.optional() })
  .refine((b) => b.title !== undefined || b.description !== undefined || b.visibility !== undefined, { message: "nothing to update" });
export type WorldUpdateRequest = z.infer<typeof WorldUpdateRequest>;

export const SessionIdentity = z.strictObject({
  userId: UserId,
  displayName: DisplayName,
  kind: z.enum(["guest", "account"]),
  avatarColour: Colour,
  createdAt: IsoTimestamp,
});
export type SessionIdentity = z.infer<typeof SessionIdentity>;

export const InviteCreateRequest = z.strictObject({
  worldId: WorldId,
  role: InvitableRole,
  /** Lifetime in seconds (5 minutes .. 30 days). */
  expiresInSec: z.number().int().min(300).max(30 * 24 * 3600),
  maxUses: z.number().int().min(1).max(1000),
});
export type InviteCreateRequest = z.infer<typeof InviteCreateRequest>;

export const Invite = z.strictObject({
  inviteId: InviteId,
  worldId: WorldId,
  role: InvitableRole,
  createdBy: UserId,
  createdAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  maxUses: z.number().int().min(1),
  uses: z.number().int().min(0),
  revoked: z.boolean(),
});
export type Invite = z.infer<typeof Invite>;

/** Returned once on creation: the secret token is never stored or shown again. */
export const InviteCreateResponse = z.strictObject({ invite: Invite, token: z.string().min(16).max(256), url: z.url() });
export type InviteCreateResponse = z.infer<typeof InviteCreateResponse>;

export const InviteRedeemRequest = z.strictObject({ token: z.string().min(16).max(256) });
export const InviteRedeemResponse = z.strictObject({ worldId: WorldId, role: Role });
export const InviteRevokeRequest = z.strictObject({ inviteId: InviteId });

/** What a room ticket opens: the editable draft branch, or a published release (never the original world). */
export const RoomTicketTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("draft") }),
  z.strictObject({ kind: z.literal("release"), releaseId: ReleaseId }),
]);
export type RoomTicketTarget = z.infer<typeof RoomTicketTarget>;

/** Claims inside a signed, short-lived room join ticket (minted by the API, verified by the room). */
export const RoomTicketClaims = z.strictObject({
  /** userId */
  sub: UserId,
  displayName: DisplayName,
  worldId: WorldId,
  branchId: BranchId,
  role: Role,
  /** Issued-at / expiry, seconds since epoch. */
  iat: z.number().int().min(0),
  exp: z.number().int().min(0),
  /** Unique ticket id (replay protection). */
  jti: Id,
  /** Session the ticket was minted for (revoking the session kicks the client). */
  sid: Id.optional(),
  /** What the ticket opens (absent = the draft branch). */
  target: RoomTicketTarget.optional(),
  /** Player colour and avatar shown in the room. */
  avatarColour: Colour.optional(),
  avatar: AvatarDisplay.optional(),
});
export type RoomTicketClaims = z.infer<typeof RoomTicketClaims>;

/** `POST /api/worlds/:worldId/room-ticket` body (`POST /api/releases/:releaseId/room-ticket` takes `{ partyId? }`). */
export const RoomTicketRequest = z.strictObject({
  branchId: BranchId.optional(),
  /** Release rooms only: join a specific party (play session) of the release; absent = the public party. */
  partyId: Id.optional(),
});
export type RoomTicketRequest = z.infer<typeof RoomTicketRequest>;

/**
 * Colyseus seat reservation as produced by the server's matchmaker. Pass it unchanged to
 * `client.consumeSeatReservation(reservation)` (@colyseus/sdk 0.18). Loose: the server may add fields.
 */
export const SeatReservation = z.looseObject({
  name: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(64),
  roomId: z.string().min(1).max(64),
  processId: z.string().max(64).optional(),
  publicAddress: z.string().max(256).optional(),
  reconnectionToken: z.string().max(256).optional(),
  devMode: z.boolean().optional(),
});
export type SeatReservation = z.infer<typeof SeatReservation>;

/**
 * Room-ticket response: the signed ticket plus a seat already reserved in THE room for this
 * draft branch (or release party). The client only consumes the reservation; it never calls
 * `joinOrCreate` itself (the `/matchmake` HTTP routes are not exposed).
 */
export const RoomTicketResponse = z.strictObject({
  ticket: z.string().min(1).max(4096),
  expiresAt: IsoTimestamp,
  worldId: WorldId,
  branchId: BranchId,
  role: Role,
  target: RoomTicketTarget,
  /** Release tickets: the release being played. */
  releaseId: ReleaseId.optional(),
  /** Absent only when the server runs without rooms (API-only mode). */
  reservation: SeatReservation.optional(),
});
export type RoomTicketResponse = z.infer<typeof RoomTicketResponse>;

/**
 * `POST /api/rooms/reconnect` body: manual reconnection inside the grace window (the SDK's
 * `client.reconnect()` needs the unexposed `/matchmake` route). `reconnectionToken` is
 * `room.reconnectionToken` (`<roomId>:<token>`). The SDK's automatic reconnection after a network
 * blip does not need this endpoint (it reconnects over the WebSocket directly).
 */
export const RoomReconnectRequest = z.strictObject({ reconnectionToken: z.string().min(3).max(256) });
export type RoomReconnectRequest = z.infer<typeof RoomReconnectRequest>;
/** Pass `reservation` to `client.consumeSeatReservation(reservation)`. */
export const RoomReconnectResponse = z.strictObject({ reservation: SeatReservation });
export type RoomReconnectResponse = z.infer<typeof RoomReconnectResponse>;

// ---------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------

export const JobSubmitRequest = z.strictObject({
  /** Client-minted id for idempotent submission. */
  jobId: JobId,
  worldId: WorldId,
  branchId: BranchId,
  baseRevision: RevisionNumber,
  prompt: z.string().trim().min(1).max(2000),
  selection: SelectionContext,
  /** Ask for a preview before committing. */
  preview: z.boolean().optional(),
  costHint: CostCategory.optional(),
  /** Continue an earlier request as part of the same undoable group. */
  groupId: Id.optional(),
  /**
   * The user confirmed a high-cost request (many generations / alternatives / expensive asset
   * generation). Without it such a submit is refused with HTTP 402 `highCostConfirmationRequired`
   * and `details.estimate` ({@link HighCostEstimate}); show it, then resubmit with this set.
   */
  confirmHighCost: z.boolean().optional(),
  /**
   * Additive: a picture for image-to-3D, as the `hash` ("sha256:<hex>") returned by
   * `POST /api/worlds/:worldId/branches/:branchId/reference-images` for this world and user.
   * An unknown / foreign hash is refused with 400 `invalidRequest`, `details.reason: "unknownReferenceImage"`.
   */
  referenceImage: z.string().max(80).nullable().optional(),
});
export type JobSubmitRequest = z.infer<typeof JobSubmitRequest>;

/** `details` of a `highCostConfirmationRequired` error: what the server expects the request to cost. */
export const HighCostEstimate = z.strictObject({
  costCategory: CostCategory,
  /** Expensive asset generations (text-to-3D models, alternatives) the request is expected to start. */
  generations: z.number().int().min(0),
  /** Rough upper estimate in USD (planning + generations). */
  estimatedUsd: z.number().min(0),
  /** Thresholds that triggered the confirmation. */
  thresholdUsd: z.number().min(0),
  thresholdGenerations: z.number().int().min(0),
  /**
   * Requested alternatives fan-out (variants generated side by side). Additive; absent = 1. Any
   * fan-out above 1 always needs the explicit confirmation, whatever the thresholds.
   */
  alternatives: z.number().int().min(1).max(100).optional(),
});
export type HighCostEstimate = z.infer<typeof HighCostEstimate>;

/**
 * Machine-readable `error.code` values of HTTP API errors (`{ error: { code, message, details? } }`).
 * Additive: clients must treat unknown codes as generic failures.
 * - `agentUnavailable` (503): the AI provider is not configured, down, overloaded or failing.
 *   `details.reason`: `providerNotConfigured` | `providerFailing`, `details.provider`.
 * - `highCostConfirmationRequired` (402): resubmit with `confirmHighCost: true`; `details.estimate`
 *   is a {@link HighCostEstimate}.
 * - `rateLimited` (429): includes agent quotas; `details.reason` names the quota.
 */
export const API_ERROR_CODES = [
  "invalidRequest",
  "invalidJson",
  "unsupportedMediaType",
  "payloadTooLarge",
  "unauthenticated",
  "sessionExpired",
  "forbidden",
  "notFound",
  "worldNotFound",
  "releaseNotFound",
  "memberNotFound",
  "inviteNotFound",
  "inviteExpired",
  "inviteRevoked",
  "inviteUsedUp",
  "recoveryLinkInvalid",
  "recoveryLinkUsed",
  "recoveryLinkExpired",
  "notAnOwner",
  "ownerCannotBeChanged",
  "conflict",
  "originNotAllowed",
  "csrfOriginRequired",
  "rateLimited",
  "guestsDisabled",
  "storageUnavailable",
  "worldBusy",
  "roomUnavailable",
  "revisionNotFound",
  "integrityError",
  "internal",
  "agentUnavailable",
  "highCostConfirmationRequired",
  /** 403: restoring a past revision is owner-only (builders can still save and visit versions). */
  "restoreOwnerOnly",
] as const;
export const ApiErrorCode = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

/** `JobError.code` used when a job failed because the AI provider was unavailable (retryable unless not configured). */
export const AGENT_UNAVAILABLE = "agentUnavailable" as const;

export const JobCancelRequest = z.strictObject({ jobId: JobId, reason: z.string().max(200).optional() });
export const JobRetryRequest = z.strictObject({
  jobId: JobId,
  rebase: z.boolean().optional(),
  /** Confirms a plan that stopped with JobError code `highCostConfirmationRequired`. */
  confirmHighCost: z.boolean().optional(),
});

// ---------------------------------------------------------------------------------------------
// History, saves, forks, publishing
// ---------------------------------------------------------------------------------------------

export const HistoryListRequest = z.strictObject({
  worldId: WorldId,
  branchId: BranchId,
  /** Return entries with revision < before (pagination). */
  before: RevisionNumber.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const HistoryEntry = z.strictObject({
  operationId: OperationId,
  revision: RevisionNumber,
  label: z.string().max(140),
  userId: UserId,
  displayName: DisplayName,
  via: AuthorVia,
  jobId: JobId.optional(),
  groupId: Id.optional(),
  kind: z.enum(["edit", "undo", "redo"]),
  at: EpochMs,
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const HistoryListResponse = z.strictObject({
  entries: z.array(HistoryEntry),
  checkpoints: z.array(Checkpoint),
  nextBefore: RevisionNumber.nullable(),
});

export const NamedSaveRequest = z.strictObject({
  worldId: WorldId,
  branchId: BranchId,
  revision: RevisionNumber.optional(),
  name: Title,
  note: z.string().max(500).optional(),
});
export const NamedSaveResponse = z.strictObject({ checkpoint: Checkpoint });

export const ForkRequest = z.strictObject({
  source: z.union([
    z.strictObject({ worldId: WorldId, branchId: BranchId, revision: RevisionNumber.optional() }),
    z.strictObject({ releaseId: ReleaseId }),
  ]),
  title: Title,
  /** `branch` forks inside the same world; `world` creates a new world (remix). */
  as: z.enum(["branch", "world"]),
  branchId: BranchId.optional(),
});
export const ForkResponse = z.strictObject({ worldId: WorldId, branchId: BranchId, revision: RevisionNumber, lineage: Lineage });

export const PublishRequest = z.strictObject({
  worldId: WorldId,
  branchId: BranchId,
  revision: RevisionNumber.optional(),
  title: Title,
  description: z.string().max(500),
  visibility: Visibility,
  remix: RemixPermission,
  /** Show a "Behind the world" page with prompt highlights (opt-in, owner only). */
  showBehindTheWorld: z.boolean(),
});
export const PublishResponse = z.strictObject({ releaseId: ReleaseId, revisionId: RevisionId, url: z.url() });

export const GalleryCard = z.strictObject({
  releaseId: ReleaseId,
  worldId: WorldId,
  title: Title,
  thumbnail: ContentHash.nullable(),
  creatorNames: z.array(DisplayName).max(16),
  mode: GameMode,
  playCount: z.number().int().min(0),
  remixCount: z.number().int().min(0),
  remix: RemixPermission,
  publishedAt: IsoTimestamp,
  remixedFrom: z.strictObject({ releaseId: ReleaseId, title: Title }).nullable(),
});
export type GalleryCard = z.infer<typeof GalleryCard>;

export interface LineageTreeNode {
  worldId: string;
  releaseId?: string | undefined;
  title: string;
  creatorNames: string[];
  kind: "origin" | "fork" | "remix";
  publishedAt?: string | undefined;
  children: LineageTreeNode[];
}

/** Recursive lineage tree node (remix family tree). */
export const LineageTreeNode: z.ZodType<LineageTreeNode> = z.strictObject({
  worldId: WorldId,
  releaseId: ReleaseId.optional(),
  title: Title,
  creatorNames: z.array(DisplayName).max(16),
  kind: z.enum(["origin", "fork", "remix"]),
  publishedAt: IsoTimestamp.optional(),
  get children(): z.ZodArray<z.ZodType<LineageTreeNode>> {
    return z.array(LineageTreeNode).max(200);
  },
});

/** Public "Behind the world" page for a release (only opted-in, scrubbed content). */
export const BehindTheWorldSnapshot = z.strictObject({
  releaseId: ReleaseId,
  title: Title,
  contributors: z.array(
    z.strictObject({ displayName: DisplayName, manualEdits: z.number().int().min(0), agentEdits: z.number().int().min(0) }),
  ),
  promptHighlights: z
    .array(z.strictObject({ displayName: DisplayName, prompt: z.string().max(2000), revision: RevisionNumber, thumbnail: ContentHash.nullable() }))
    .max(50),
  timeline: z.array(z.strictObject({ revision: RevisionNumber, label: z.string().max(140), at: IsoTimestamp })).max(500),
  stats: z.strictObject({
    entities: z.number().int().min(0),
    operations: z.number().int().min(0),
    jobs: z.number().int().min(0),
    contributors: z.number().int().min(0),
  }),
});
export type BehindTheWorldSnapshot = z.infer<typeof BehindTheWorldSnapshot>;

// ---------------------------------------------------------------------------------------------
// History / publish UI additions (all ADDITIVE: new fields on existing responses, new endpoints)
// ---------------------------------------------------------------------------------------------

/** How a revision was made: directly by a person (`human`) or by their agent (`agent`). */
export const RevisionVia = z.enum(["agent", "human"]);
export type RevisionVia = z.infer<typeof RevisionVia>;

/**
 * `author` of a revision in `GET /api/worlds/:worldId/branches/:branchId/revisions[/:revision]`
 * (and `revision` of `GET /behind`). `via` is additive: `agent` when any operation in the revision
 * was submitted by an agent, otherwise `human` (forks, starter worlds and restores are `human`).
 */
export const RevisionAuthor = z.strictObject({
  userId: UserId,
  displayName: z.string().min(1).max(40),
  colour: z.string().max(16).nullable(),
  via: RevisionVia,
});
export type RevisionAuthor = z.infer<typeof RevisionAuthor>;

/**
 * Per-entity import attribution ("Bring to my world"), persisted when an import is APPLIED and
 * removed when it is reverted. `entityId` is the id in the TARGET world (descendants included).
 * `sourceWorldId` is null unless the caller can open the source world (release sources from a
 * world you cannot open show only `sourceReleaseId`).
 */
export const EntityImportAttribution = z.strictObject({
  entityId: Id,
  importId: Id,
  sourceWorldId: WorldId.nullable(),
  sourceReleaseId: ReleaseId.nullable(),
  /** null when the caller cannot open the source world and the source is not a live public release. */
  sourceTitle: z.string().max(80).nullable(),
  sourceRevision: z.number().int().min(0),
  importedBy: z.strictObject({ userId: UserId, displayName: z.string().max(40) }).nullable(),
  at: IsoTimestamp,
});
export type EntityImportAttribution = z.infer<typeof EntityImportAttribution>;

/** `GET /api/worlds/:worldId/imports[?branchId=]` (observe). Newest first, max 2000 rows. */
export const WorldImportsResponse = z.strictObject({
  worldId: WorldId,
  branchId: BranchId,
  imports: z.array(EntityImportAttribution).max(2000),
});
export type WorldImportsResponse = z.infer<typeof WorldImportsResponse>;

/**
 * `GET /api/releases/:releaseId/state` (signed in; release visibility rules, 404 otherwise):
 * the read-only (scrubbed) state of a published release. Blobs are served by
 * `GET /api/assets/releases/:releaseId/:kind/:hash`. Import from it with
 * `POST /api/worlds/:worldId/import { source: { releaseId } }` when `canImport`.
 */
export const ReleaseStateResponse = z.strictObject({
  releaseId: ReleaseId,
  worldId: WorldId,
  revision: z.number().int().min(0),
  title: z.string().max(80),
  readOnly: z.literal(true),
  /** The release allows remixing (and therefore importing) by anyone who can see it. */
  remixAllowed: z.boolean(),
  /** remixAllowed, or the caller is a member of the source world. */
  canImport: z.boolean(),
  /** The served manifest is the scrubbed release copy (false only for legacy releases). */
  scrubbed: z.boolean(),
  /** WorldState (see `world/`); kept loose here. */
  state: z.unknown(),
  terrainHeights: z.string().nullable(),
  assets: z.array(z.strictObject({ hash: z.string(), kind: z.string(), bytes: z.number().int().min(0) })),
});
export type ReleaseStateResponse = z.infer<typeof ReleaseStateResponse>;

/** `GET /api/gallery` card: {@link GalleryCardDto} plus additive remix fields. */
export interface GalleryCardExtDto extends GalleryCardDto {
  /** Live (non-deleted) worlds remixed from this release. */
  remixCount: number;
  /** Where this release's world was remixed/forked from (null for an origin world). `worldId` is null unless the caller can open that world. */
  remixedFrom: { releaseId: string | null; worldId: string | null; title: string } | null;
}
export interface GalleryPageExt {
  cards: GalleryCardExtDto[];
  nextCursor: string | null;
}

/** Lineage node with additive fields: `releases[].remixAllowed` and `createdAt` (null when redacted). */
export interface LineageNodeExtDto extends Omit<LineageNodeDto, "releases" | "children"> {
  releases: { releaseId: string; revision: number; title: string; remixAllowed: boolean }[];
  createdAt: string | null;
  children: LineageNodeExtDto[];
}

/** One entry of `GET /api/worlds` (`{ worlds: WorldSummaryDto[] }`); `thumbnail` and `currentPlayers` are additive. */
export interface WorldSummaryDto {
  worldId: string;
  title: string;
  role: Role;
  visibility: "private" | "link" | "public";
  ownerName: string;
  headRevision: number;
  lastOpenedAt: string | null;
  updatedAt: string;
  /** Newest revision thumbnail of the default branch (served by the revision thumbnail route), or null. */
  thumbnail: { hash: string; url: string } | null;
  /** Connected players in this process's live draft rooms of the world (0 when the server runs without rooms or another process hosts it). */
  currentPlayers: number;
}
