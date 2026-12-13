import { z } from "zod";
import { Author, AuthorVia, BehaviourInstance, EntityContent, EntityName, Params, Tag } from "./entity.js";
import { BranchId, EntityId, Id, JobId, NameKey, OperationId, SchemaVersion, UserId, WorldId } from "./ids.js";
import { ENVIRONMENT_PATHS, FieldPath, RULES_PATHS, resolveEntityPath } from "./paths.js";
import { AABB, RevisionNumber, Role, Transform } from "./primitives.js";
import { TerrainEdit } from "./terrain.js";

/** Any JSON value (used for `before` / `value` of set-style changes; checked against the path's schema). */
export const JsonValueSchema = z.json();

// ---------------------------------------------------------------------------------------------
// Reads: the assumptions a proposal was made under
// ---------------------------------------------------------------------------------------------

/** "I read field group of `id` at `version`." `field` is a group, a path under one, or a bare anchor name. */
export const FieldRead = z.strictObject({
  id: EntityId,
  field: FieldPath,
  version: z.number().int().min(1),
});
export type FieldRead = z.infer<typeof FieldRead>;

/** "I assumed this world-space region was as it was at `baseRevision` (clear of new things / unedited terrain)." */
export const SpatialRead = z.strictObject({
  region: AABB,
  /** Also treat later terrain edits overlapping the region as conflicts (default true). */
  terrain: z.boolean().optional(),
});
export type SpatialRead = z.infer<typeof SpatialRead>;

export const Read = z.union([FieldRead, SpatialRead]);
export type Read = z.infer<typeof Read>;

export function isSpatialRead(r: Read): r is SpatialRead {
  return "region" in r;
}

// ---------------------------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------------------------

/** Add a fully specified entity. */
export const AddEntityChange = z.strictObject({
  op: z.literal("add"),
  entity: EntityContent,
  /**
   * Bookkeeping to keep when re-creating a deleted entity (undo of delete). Honoured only on
   * server-built compensating proposals (`compensates` set); ignored otherwise.
   */
  restore: z
    .strictObject({ author: Author, createdAt: RevisionNumber, version: z.number().int().min(1) })
    .optional(),
});
export type AddEntityChange = z.infer<typeof AddEntityChange>;

/**
 * Add an instance of a prefab. With `anchor`, the new entity is placed (in the parent's local space)
 * at the parent's named anchor, then offset by `offset` (anchor frame). The server expands the prefab
 * into a full entity via a PrefabResolver; the applied record stores the expanded entity.
 */
export const AddPrefabChange = z
  .strictObject({
    op: z.literal("add"),
    id: EntityId,
    parent: EntityId.nullable(),
    prefab: Id,
    anchor: NameKey.optional(),
    params: Params.optional(),
    name: EntityName.optional(),
    tags: z.array(Tag).max(16).optional(),
    offset: Transform.optional(),
  })
  .superRefine((c, ctx) => {
    if (c.anchor !== undefined && c.parent === null) {
      ctx.addIssue({ code: "custom", path: ["anchor"], message: "anchor placement requires a parent" });
    }
  });
export type AddPrefabChange = z.infer<typeof AddPrefabChange>;

export const SetChange = z
  .strictObject({
    op: z.literal("set"),
    id: EntityId,
    /** Whitelisted dotted path (see `resolveEntityPath`). */
    field: FieldPath,
    /** Value the author saw; `null` = absent. Enables precise per-field conflict detection. */
    before: JsonValueSchema.optional(),
    /** New value; `null` removes an optional member. */
    value: JsonValueSchema,
  })
  .superRefine((c, ctx) => {
    const p = resolveEntityPath(c.field);
    if (!p) {
      ctx.addIssue({ code: "custom", path: ["field"], message: `field path not settable: ${c.field}` });
      return;
    }
    if (c.value === null && p.removable) return;
    const r = p.schema.safeParse(c.value);
    if (!r.success) {
      ctx.addIssue({ code: "custom", path: ["value"], message: `invalid value for ${c.field}: ${r.error.issues[0]?.message ?? "type mismatch"}` });
    }
  });
export type SetChange = z.infer<typeof SetChange>;

export const DeleteChange = z.strictObject({
  op: z.literal("delete"),
  id: EntityId,
  /** Also delete all descendants. Without it, deleting an entity that has children is rejected. */
  cascade: z.boolean().optional(),
});
export type DeleteChange = z.infer<typeof DeleteChange>;

export const MoveChange = z
  .strictObject({
    op: z.literal("move"),
    id: EntityId,
    /** New parent (`null` = world root); omitted = keep current parent. */
    parent: EntityId.nullable().optional(),
    /** New local transform; omitted = keep (or recompute, see `keepWorldTransform`). */
    transform: Transform.optional(),
    /** When reparenting without `transform`, recompute the local transform so the world pose is kept. */
    keepWorldTransform: z.boolean().optional(),
    /** Parent and transform the author saw. */
    before: z.strictObject({ parent: EntityId.nullable(), transform: Transform }).optional(),
  })
  .refine((c) => c.parent !== undefined || c.transform !== undefined, { message: "move needs parent and/or transform" });
export type MoveChange = z.infer<typeof MoveChange>;

export const EnvSetChange = z
  .strictObject({ op: z.literal("env.set"), field: FieldPath, before: JsonValueSchema.optional(), value: JsonValueSchema })
  .superRefine((c, ctx) => checkDocPath(ENVIRONMENT_PATHS, c.field, c.value, ctx));
export type EnvSetChange = z.infer<typeof EnvSetChange>;

export const RulesSetChange = z
  .strictObject({ op: z.literal("rules.set"), field: FieldPath, before: JsonValueSchema.optional(), value: JsonValueSchema })
  .superRefine((c, ctx) => checkDocPath(RULES_PATHS, c.field, c.value, ctx));
export type RulesSetChange = z.infer<typeof RulesSetChange>;

function checkDocPath(paths: Readonly<Record<string, { schema: z.ZodType }>>, field: string, value: unknown, ctx: z.RefinementCtx): void {
  const p = paths[field];
  if (!p) {
    ctx.addIssue({ code: "custom", path: ["field"], message: `field path not settable: ${field}` });
    return;
  }
  const r = p.schema.safeParse(value);
  if (!r.success) ctx.addIssue({ code: "custom", path: ["value"], message: `invalid value for ${field}: ${r.error.issues[0]?.message ?? "type mismatch"}` });
}

export const TerrainEditChange = z.strictObject({
  op: z.literal("terrain.edit"),
  edit: TerrainEdit,
  /**
   * Only for undo/redo: re-insert a previously reverted edit with its original id and order.
   * Honoured only on compensating proposals (`compensates` set).
   */
  restore: z.strictObject({ editId: Id, seq: z.number().int().min(0) }).optional(),
});
export type TerrainEditChange = z.infer<typeof TerrainEditChange>;

/** Remove an edit from the terrain edit list (heights are re-derived by replaying the remaining edits). */
export const TerrainRevertChange = z.strictObject({
  op: z.literal("terrain.revert"),
  editId: Id,
});
export type TerrainRevertChange = z.infer<typeof TerrainRevertChange>;

export const BehaviourAttachChange = z.strictObject({
  op: z.literal("behaviour.attach"),
  id: EntityId,
  behaviour: BehaviourInstance,
  /** Insert position (default: append). */
  index: z.number().int().min(0).optional(),
});
export type BehaviourAttachChange = z.infer<typeof BehaviourAttachChange>;

export const BehaviourDetachChange = z.strictObject({
  op: z.literal("behaviour.detach"),
  id: EntityId,
  key: NameKey,
  /** Instance the author saw. */
  before: BehaviourInstance.optional(),
});
export type BehaviourDetachChange = z.infer<typeof BehaviourDetachChange>;

/** Every change op. `add` has two shapes (full entity / prefab); all others are discriminated by `op`. */
export const Change = z.union([
  AddEntityChange,
  AddPrefabChange,
  SetChange,
  DeleteChange,
  MoveChange,
  EnvSetChange,
  RulesSetChange,
  TerrainEditChange,
  TerrainRevertChange,
  BehaviourAttachChange,
  BehaviourDetachChange,
]);
export type Change = z.infer<typeof Change>;
export type ChangeOpName = Change["op"];

export function isAddEntityChange(c: Change): c is AddEntityChange {
  return c.op === "add" && "entity" in c;
}
export function isAddPrefabChange(c: Change): c is AddPrefabChange {
  return c.op === "add" && "prefab" in c;
}

// ---------------------------------------------------------------------------------------------
// Proposal
// ---------------------------------------------------------------------------------------------

export const Compensation = z.strictObject({
  kind: z.enum(["undo", "redo"]),
  /** Operations this proposal compensates (undo) or re-applies (redo). */
  operationIds: z.array(OperationId).min(1).max(256),
});
export type Compensation = z.infer<typeof Compensation>;

const ProposalShape = {
  schemaVersion: SchemaVersion,
  operationId: OperationId,
  worldId: WorldId,
  branchId: BranchId,
  /** Revision the author's view was based on. */
  baseRevision: RevisionNumber,
  jobId: JobId.optional(),
  /** Human summary for the activity feed and undo stack. */
  label: z.string().trim().min(1).max(140).optional(),
  reads: z.array(Read).max(256).default([]),
  changes: z.array(Change).min(1).max(4096),
  /** Several streamed proposals sharing a groupId form one undoable authored request. */
  groupId: Id.optional(),
  /** Set on undo/redo compensating proposals. */
  compensates: Compensation.optional(),
} as const;

/**
 * Proposal as processed by the engine. Strict: an `actor` (or any unknown key) is rejected.
 * Clients send {@link ClientProposal}; `compensates` is only set by the server's undo/redo flow.
 */
export const Proposal = z.strictObject(ProposalShape);
export type Proposal = z.infer<typeof Proposal>;
export type ProposalInput = z.input<typeof Proposal>;

/** What clients may send: a {@link Proposal} without `compensates` (and never an `actor`). */
export const ClientProposal = z.strictObject((({ compensates: _c, ...rest }) => rest)(ProposalShape));
export type ClientProposal = z.infer<typeof ClientProposal>;

/** Identity the trusted server attaches. Never accepted from clients. */
export const Actor = z.strictObject({
  userId: UserId,
  role: Role,
  via: AuthorVia,
  jobId: JobId.optional(),
});
export type Actor = z.infer<typeof Actor>;

/** Server-side proposal with identity attached. */
export const AttributedProposal = z.strictObject({ ...ProposalShape, actor: Actor });
export type AttributedProposal = z.infer<typeof AttributedProposal>;

/** Attach server-verified identity to a client proposal. */
export function attribute(proposal: Proposal, actor: Actor): AttributedProposal {
  return { ...proposal, actor };
}
