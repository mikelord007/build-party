import { z } from "zod";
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
  terrain: z
    .strictObject({
      kind: z.enum(["island", "flat", "floatingIsland"]),
      seed: z.number().int().min(0).max(0xffffffff).optional(),
      params: IslandParams.optional(),
    })
    .optional(),
});
export type CreateWorldRequest = z.infer<typeof CreateWorldRequest>;

export const CreateWorldResponse = z.strictObject({ worldId: WorldId, branchId: BranchId, revision: RevisionNumber });
export type CreateWorldResponse = z.infer<typeof CreateWorldResponse>;

// ---------------------------------------------------------------------------------------------
// Identity, invites, tickets
// ---------------------------------------------------------------------------------------------

export const GuestSessionRequest = z.strictObject({ displayName: DisplayName, avatarColour: Colour.optional() });
export type GuestSessionRequest = z.infer<typeof GuestSessionRequest>;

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
});
export type RoomTicketClaims = z.infer<typeof RoomTicketClaims>;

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
});
export type JobSubmitRequest = z.infer<typeof JobSubmitRequest>;

export const JobCancelRequest = z.strictObject({ jobId: JobId, reason: z.string().max(200).optional() });
export const JobRetryRequest = z.strictObject({ jobId: JobId, rebase: z.boolean().optional() });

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
