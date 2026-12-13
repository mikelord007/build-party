import { z } from "zod";
import { Actor, Compensation, JsonValueSchema } from "./change.js";
import { BehaviourInstance, EditStamp, Entity, FieldGroup } from "./entity.js";
import { BranchId, EntityId, Id, JobId, OperationId, SchemaVersion, WorldId } from "./ids.js";
import { AABB, EpochMs, RevisionNumber, Transform } from "./primitives.js";
import { TerrainEditRecord } from "./terrain.js";

// ---------------------------------------------------------------------------------------------
// Applied operations: what actually happened, with exact inverse data
// ---------------------------------------------------------------------------------------------

const Placement = z.strictObject({ parent: EntityId.nullable(), transform: Transform });

export const ChangeRecord = z.discriminatedUnion("op", [
  /** One record per created entity (prefabs are stored expanded). */
  z.strictObject({ op: z.literal("add"), entity: Entity }),
  /** `before`/`after` are `null` when the member was absent. */
  z.strictObject({
    op: z.literal("set"),
    id: EntityId,
    field: z.string(),
    group: FieldGroup,
    before: JsonValueSchema,
    after: JsonValueSchema,
  }),
  /** Removed subtree, parents before children, as it was immediately before deletion. */
  z.strictObject({ op: z.literal("delete"), entities: z.array(Entity).min(1) }),
  z.strictObject({ op: z.literal("move"), id: EntityId, before: Placement, after: Placement }),
  z.strictObject({ op: z.literal("env.set"), field: z.string(), before: JsonValueSchema, after: JsonValueSchema }),
  z.strictObject({ op: z.literal("rules.set"), field: z.string(), before: JsonValueSchema, after: JsonValueSchema }),
  z.strictObject({ op: z.literal("terrain.edit"), record: TerrainEditRecord }),
  z.strictObject({ op: z.literal("terrain.revert"), record: TerrainEditRecord }),
  z.strictObject({ op: z.literal("behaviour.attach"), id: EntityId, behaviour: BehaviourInstance, index: z.number().int().min(0) }),
  z.strictObject({ op: z.literal("behaviour.detach"), id: EntityId, behaviour: BehaviourInstance, index: z.number().int().min(0) }),
]);
export type ChangeRecord = z.infer<typeof ChangeRecord>;

export const AppliedOperation = z.strictObject({
  schemaVersion: SchemaVersion,
  operationId: OperationId,
  worldId: WorldId,
  branchId: BranchId,
  baseRevision: RevisionNumber,
  /** Revision produced by this operation. */
  revision: RevisionNumber,
  label: z.string().max(140),
  jobId: JobId.optional(),
  groupId: Id.optional(),
  compensates: Compensation.optional(),
  actor: Actor,
  /** True when intervening edits to other field groups were merged (rebased) on apply. */
  rebased: z.boolean(),
  records: z.array(ChangeRecord),
  /** Supplied by the caller (engine is clock-free). */
  timestamp: EpochMs.optional(),
});
export type AppliedOperation = z.infer<typeof AppliedOperation>;

// ---------------------------------------------------------------------------------------------
// Validation errors
// ---------------------------------------------------------------------------------------------

export const ReferenceKind = z.enum(["entity", "parent", "anchor", "prefab", "behaviour", "terrainEdit", "path"]);
export type ReferenceKind = z.infer<typeof ReferenceKind>;

export const BudgetKind = z.enum(["entities", "changes", "instances", "payloadBytes", "behaviours", "hierarchyDepth"]);
export type BudgetKind = z.infer<typeof BudgetKind>;

const Ix = z.number().int().min(0);

export const ValidationError = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("schema"), message: z.string(), path: z.array(z.union([z.string(), z.number()])) }),
  z.strictObject({ code: z.literal("wrongWorld"), expected: z.string(), actual: z.string() }),
  z.strictObject({ code: z.literal("futureBaseRevision"), baseRevision: RevisionNumber, revision: RevisionNumber }),
  z.strictObject({ code: z.literal("missingReference"), changeIndex: Ix, kind: ReferenceKind, ref: z.string() }),
  z.strictObject({ code: z.literal("duplicateId"), changeIndex: Ix, id: z.string() }),
  z.strictObject({ code: z.literal("parentCycle"), changeIndex: Ix, id: EntityId, parent: EntityId }),
  z.strictObject({ code: z.literal("hasChildren"), changeIndex: Ix, id: EntityId, children: z.array(EntityId) }),
  z.strictObject({ code: z.literal("outOfBounds"), id: EntityId, bounds: AABB, limit: AABB }),
  z.strictObject({ code: z.literal("budgetExceeded"), budget: BudgetKind, limit: z.number(), actual: z.number(), ref: z.string().optional() }),
  z.strictObject({ code: z.literal("pathNotSettable"), changeIndex: Ix, field: z.string() }),
  z.strictObject({ code: z.literal("typeMismatch"), changeIndex: Ix, field: z.string(), message: z.string() }),
]);
export type ValidationError = z.infer<typeof ValidationError>;

// ---------------------------------------------------------------------------------------------
// Conflict reports
// ---------------------------------------------------------------------------------------------

export const ConflictClass = z.enum(["clean", "rebasable", "conflict:value", "conflict:deleted", "conflict:spatial"]);
export type ConflictClass = z.infer<typeof ConflictClass>;

const assessmentVariants = <S extends z.ZodRawShape>(extra: S) =>
  z.discriminatedUnion("class", [
    z.strictObject({ ...extra, class: z.literal("clean") }),
    z.strictObject({
      ...extra,
      class: z.literal("rebasable"),
      /** Field groups others changed after baseRevision (all different from the ones this change writes). */
      interveningGroups: z.array(FieldGroup),
      interveningAuthors: z.array(EditStamp),
    }),
    z.strictObject({
      ...extra,
      class: z.literal("conflict:value"),
      reason: z.enum(["valueChanged", "modifiedSinceBase", "staleRead", "exists"]),
      id: z.string().optional(),
      field: z.string(),
      /** What the author saw (`before`); absent when unknown. */
      base: JsonValueSchema.optional(),
      current: JsonValueSchema,
      proposed: JsonValueSchema.optional(),
      currentAuthor: EditStamp.nullable(),
      proposedBy: Actor.nullable(),
    }),
    z.strictObject({
      ...extra,
      class: z.literal("conflict:deleted"),
      reason: z.enum(["targetMissing", "parentMissing", "anchorMissing", "terrainEditMissing", "behaviourMissing"]),
      id: z.string(),
      /** Plausible replacement targets (best first) the UI can offer for retargeting. */
      retargetCandidates: z.array(EntityId),
    }),
    z.strictObject({
      ...extra,
      class: z.literal("conflict:spatial"),
      region: AABB,
      /** Entities created/moved/reshaped into the region after baseRevision. */
      occupants: z.array(EntityId),
      /** Terrain edits overlapping the region after baseRevision. */
      terrainEdits: z.array(Id),
    }),
  ]);

/** Classification of one change against the current state. */
export const ChangeAssessment = assessmentVariants({ index: Ix, op: z.string() });
export type ChangeAssessment = z.infer<typeof ChangeAssessment>;
/** Classification of one read (assumption) against the current state. */
export const ReadAssessment = assessmentVariants({ index: Ix });
export type ReadAssessment = z.infer<typeof ReadAssessment>;
export type Assessment = ChangeAssessment | ReadAssessment;

export const ConflictReport = z.strictObject({
  /** `conflict` if any change or read conflicts; else `rebasable` if any is rebasable; else `clean`. */
  status: z.enum(["clean", "rebasable", "conflict"]),
  baseRevision: RevisionNumber,
  currentRevision: RevisionNumber,
  changes: z.array(ChangeAssessment),
  reads: z.array(ReadAssessment),
});
export type ConflictReport = z.infer<typeof ConflictReport>;

export const ResolutionChoice = z.enum(["keepMine", "keepTheirs", "retarget", "cancel"]);
export type ResolutionChoice = z.infer<typeof ResolutionChoice>;
