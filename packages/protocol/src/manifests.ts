import { z } from "zod";
import { AuthorVia } from "./entity.js";
import { BranchId, ContentHash, Id, OperationId, ReleaseId, RevisionId, SchemaVersion, UserId, WorldId } from "./ids.js";
import { AppliedOperation } from "./operation.js";
import { IsoTimestamp, RevisionNumber } from "./primitives.js";

export const ASSET_KINDS = [
  "model",
  "texture",
  "recipe",
  "prefab",
  "behaviour",
  "heightfield",
  "audio",
  "snapshot",
  "thumbnail",
  "other",
] as const;
export const AssetKind = z.enum(ASSET_KINDS);
export type AssetKind = z.infer<typeof AssetKind>;

/** Node of the asset dependency graph (content-addressed blob). */
export const AssetNode = z.strictObject({
  hash: ContentHash,
  kind: AssetKind,
  bytes: z.number().int().min(0),
  mime: z.string().min(1).max(100),
  dependsOn: z.array(ContentHash).max(256),
});
export type AssetNode = z.infer<typeof AssetNode>;

/** Where a forked / remixed world came from. */
export const Lineage = z.strictObject({
  kind: z.enum(["fork", "remix"]),
  source: z.strictObject({
    worldId: WorldId,
    branchId: BranchId,
    revision: RevisionNumber,
    revisionId: RevisionId,
    /** Set when remixed from a published release. */
    releaseId: ReleaseId.optional(),
  }),
  createdBy: UserId,
  createdAt: IsoTimestamp,
});
export type Lineage = z.infer<typeof Lineage>;

export const Contributor = z.strictObject({
  userId: UserId,
  displayName: z.string().min(1).max(40),
  manualOperations: z.number().int().min(0),
  agentOperations: z.number().int().min(0),
});
export type Contributor = z.infer<typeof Contributor>;

/** Immutable description of one published revision on the world disk. */
export const RevisionManifest = z.strictObject({
  schemaVersion: SchemaVersion,
  kind: z.literal("revision"),
  worldId: WorldId,
  branchId: BranchId,
  revisionId: RevisionId,
  revision: RevisionNumber,
  parentRevisionId: RevisionId.nullable(),
  /** Operations folded into this revision since the parent, in apply order. */
  operationIds: z.array(OperationId),
  snapshots: z.strictObject({
    /** Canonical JSON of the entity map (or chunk list) by hash. */
    entities: z.array(z.strictObject({ hash: ContentHash, count: z.number().int().min(0) })),
    environment: ContentHash,
    rules: ContentHash,
  }),
  terrain: z.strictObject({
    descriptor: ContentHash,
    /** Encoded baked height grid (generator + edits). */
    heights: ContentHash,
  }),
  assets: z.array(AssetNode),
  /** Named generator seeds used (terrain, scatter, ...). */
  generatorSeeds: z.record(z.string().max(64), z.number().int().min(0).max(0xffffffff)),
  /** Credit for upstream sources (remix lineage). */
  attribution: z.array(z.strictObject({ worldId: WorldId, title: z.string().max(80), authorName: z.string().max(40) })),
  /** Who contributed to this world so far. */
  authorship: z.array(Contributor),
  createdAt: IsoTimestamp,
  /** Content hashes of the sibling files written with this revision, by relative path. */
  checksums: z.record(z.string().max(200), ContentHash),
});
export type RevisionManifest = z.infer<typeof RevisionManifest>;

/** Append-only operations file covering (fromRevision, toRevision]. */
export const OperationsFile = z.strictObject({
  schemaVersion: SchemaVersion,
  kind: z.literal("operations"),
  worldId: WorldId,
  branchId: BranchId,
  fromRevision: RevisionNumber,
  toRevision: RevisionNumber,
  operations: z.array(AppliedOperation),
});
export type OperationsFile = z.infer<typeof OperationsFile>;

export const BranchHead = z.strictObject({
  branchId: BranchId,
  head: z.strictObject({ revision: RevisionNumber, revisionId: RevisionId.nullable() }),
  createdFrom: z.strictObject({ branchId: BranchId, revision: RevisionNumber }).nullable(),
});
export type BranchHead = z.infer<typeof BranchHead>;

/** `world.json`: the world's root index. */
export const WorldIndex = z.strictObject({
  schemaVersion: SchemaVersion,
  kind: z.literal("world"),
  worldId: WorldId,
  title: z.string().trim().min(1).max(80),
  description: z.string().max(500),
  ownerId: UserId,
  createdAt: IsoTimestamp,
  defaultBranch: BranchId,
  branches: z.array(BranchHead).min(1),
  lineage: Lineage.nullable(),
});
export type WorldIndex = z.infer<typeof WorldIndex>;

export const Visibility = z.enum(["private", "link", "public"]);
export type Visibility = z.infer<typeof Visibility>;

export const RemixPermission = z.enum(["none", "withAttribution", "open"]);
export type RemixPermission = z.infer<typeof RemixPermission>;

/**
 * Published release. Scrubbed: contains no invites, emails, prompts, job records or other private
 * fields (strict schema rejects them).
 */
export const ReleaseManifest = z.strictObject({
  schemaVersion: SchemaVersion,
  kind: z.literal("release"),
  releaseId: ReleaseId,
  worldId: WorldId,
  revisionId: RevisionId,
  revision: RevisionNumber,
  title: z.string().trim().min(1).max(80),
  description: z.string().max(500),
  visibility: Visibility,
  remix: RemixPermission,
  /** Public display names only. */
  creators: z.array(z.strictObject({ displayName: z.string().min(1).max(40), role: z.enum(["owner", "builder"]) })),
  thumbnail: ContentHash.nullable(),
  lineage: Lineage.omit({ createdBy: true }).nullable(),
  publishedAt: IsoTimestamp,
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

/** Named save / checkpoint pointing at a revision. */
export const Checkpoint = z.strictObject({
  schemaVersion: SchemaVersion,
  kind: z.literal("checkpoint"),
  checkpointId: Id,
  worldId: WorldId,
  branchId: BranchId,
  revision: RevisionNumber,
  revisionId: RevisionId,
  name: z.string().trim().min(1).max(80),
  note: z.string().max(500).optional(),
  createdBy: UserId,
  createdVia: AuthorVia,
  createdAt: IsoTimestamp,
});
export type Checkpoint = z.infer<typeof Checkpoint>;
