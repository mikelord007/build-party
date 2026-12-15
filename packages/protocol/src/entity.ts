import { z } from "zod";
import { ContentHash, EntityId, Id, JobId, NameKey, OperationId, UserId } from "./ids.js";
import { AABB, Colour, Quat, RevisionNumber, Transform, Unit, Vec3 } from "./primitives.js";

export const ENTITY_TYPES = [
  "structure",
  "prop",
  "vegetation",
  "terrainFeature",
  "water",
  "character",
  "vehicle",
  "mount",
  "collectible",
  "trigger",
  "spawn",
  "checkpoint",
  "light",
  "marker",
  "group",
] as const;
export const EntityType = z.enum(ENTITY_TYPES);
export type EntityType = z.infer<typeof EntityType>;

/**
 * Field groups: the unit of versioning and conflict detection. Every entity field belongs to exactly
 * one group (see {@link ENTITY_FIELD_GROUP}).
 */
export const FIELD_GROUPS = ["transform", "material", "geometry", "collision", "behaviours", "anchors", "meta"] as const;
export const FieldGroup = z.enum(FIELD_GROUPS);
export type FieldGroup = z.infer<typeof FieldGroup>;

/** Top-level entity key -> owning field group. `id`, versions and stamps are bookkeeping. */
export const ENTITY_FIELD_GROUP = {
  parent: "transform",
  transform: "transform",
  material: "material",
  bounds: "geometry",
  assets: "geometry",
  collision: "collision",
  behaviours: "behaviours",
  anchors: "anchors",
  name: "meta",
  type: "meta",
  group: "meta",
  tags: "meta",
  pending: "meta",
} as const satisfies Record<string, FieldGroup>;

/** JSON-safe scalar parameter for prefabs / behaviours. */
export const ParamValue = z.union([z.string().max(256), z.number(), z.boolean(), Vec3]);
export type ParamValue = z.infer<typeof ParamValue>;
export const Params = z.record(NameKey, ParamValue).refine((r) => Object.keys(r).length <= 32, {
  message: "at most 32 parameters",
});
export type Params = z.infer<typeof Params>;

/**
 * Named colour slots a material may carry in addition to `baseColour`. Slots are addressable as
 * `material.<slot>` in `set` changes. Adding a slot is a protocol change.
 */
export const COLOUR_SLOTS = [
  "wallColour",
  "roofColour",
  "trimColour",
  "doorColour",
  "windowColour",
  "floorColour",
  "accentColour",
  "detailColour",
  "foliageColour",
  "trunkColour",
  "bodyColour",
  "skinColour",
  "hairColour",
  "clothColour",
  "metalColour",
  "glowColour",
] as const;
export type ColourSlot = (typeof COLOUR_SLOTS)[number];

export const Emissive = z.strictObject({
  colour: Colour,
  /** Multiplier, 0 = off. */
  intensity: z.number().min(0).max(20),
});
export type Emissive = z.infer<typeof Emissive>;

const slotShape = Object.fromEntries(COLOUR_SLOTS.map((s) => [s, Colour.optional()])) as {
  [K in ColourSlot]: z.ZodOptional<typeof Colour>;
};

export const Material = z.strictObject({
  baseColour: Colour,
  roughness: Unit,
  metalness: Unit,
  /** 1 = opaque. */
  opacity: Unit,
  emissive: Emissive.optional(),
  ...slotShape,
});
export type Material = z.infer<typeof Material>;

export const InstancingRef = z.strictObject({
  /** Instancing batch id; all members share one draw call. */
  batch: Id,
  /**
   * The batch's instance list (content hash of an `instance-batch` JSON document: per instance
   * position, yaw, scale, tint). Clients fetch it and draw every instance from `assets.model` with
   * hardware instancing; without it the batch cannot be drawn (older scatter batches).
   */
  instances: ContentHash.optional(),
});
export type InstancingRef = z.infer<typeof InstancingRef>;

export const PrefabRef = z.strictObject({
  id: Id,
  params: Params,
});
export type PrefabRef = z.infer<typeof PrefabRef>;

/** Where an entity's visuals come from. Every field is optional; an empty object = no visual. */
export const Assets = z.strictObject({
  /** Baked model blob (glTF/GLB) by content hash. */
  model: ContentHash.optional(),
  /** Procedural recipe document by content hash. */
  recipe: ContentHash.optional(),
  prefab: PrefabRef.optional(),
  instancing: InstancingRef.optional(),
});
export type Assets = z.infer<typeof Assets>;

const Positive = z.number().gt(0).max(10_000);

export const CollisionShape = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  /** Box; `halfExtents` omitted = use the entity's local `bounds`. */
  z.strictObject({ kind: z.literal("box"), halfExtents: Vec3.optional(), centre: Vec3.optional() }),
  z.strictObject({ kind: z.literal("cylinder"), radius: Positive, height: Positive, centre: Vec3.optional() }),
  z.strictObject({ kind: z.literal("capsule"), radius: Positive, height: Positive, centre: Vec3.optional() }),
  z.strictObject({ kind: z.literal("sphere"), radius: Positive, centre: Vec3.optional() }),
  z.strictObject({ kind: z.literal("heightfieldPatch"), heights: ContentHash, size: z.tuple([Positive, Positive]) }),
  z.strictObject({ kind: z.literal("meshProxy"), mesh: ContentHash }),
]);
export type CollisionShape = z.infer<typeof CollisionShape>;

export const Collision = z.strictObject({
  shape: CollisionShape,
  /** `solid` blocks movement; `trigger` only reports overlaps. */
  mode: z.enum(["solid", "trigger"]),
  /** Surface friction coefficient. */
  friction: z.number().min(0).max(2),
  /**
   * Moved by gameplay (drawbridge, moving platform, rotating door) rather than static. The physics
   * world re-poses kinematic colliders every tick and characters standing on them ride along.
   * Absent = static.
   */
  kinematic: z.boolean().optional(),
});
export type Collision = z.infer<typeof Collision>;

/** Reference to an immutable behaviour document plus per-instance parameters. */
export const BehaviourInstance = z.strictObject({
  /** Instance key, unique within the entity (used by attach/detach). */
  key: NameKey,
  ref: ContentHash,
  params: Params,
  enabled: z.boolean(),
});
export type BehaviourInstance = z.infer<typeof BehaviourInstance>;

/** Semantic attachment point in the entity's local space, e.g. `entrance`, `saddle`, `surface`. */
export const Anchor = z.strictObject({
  position: Vec3,
  /** Optional facing; local +Z of the rotated frame is "out of" the anchor. */
  rotation: Quat.optional(),
});
export type Anchor = z.infer<typeof Anchor>;

export const Anchors = z.record(NameKey, Anchor).refine((r) => Object.keys(r).length <= 32, { message: "at most 32 anchors" });
export type Anchors = z.infer<typeof Anchors>;

export const AuthorVia = z.enum(["manual", "agent"]);
export type AuthorVia = z.infer<typeof AuthorVia>;

export const Author = z.strictObject({
  userId: UserId,
  via: AuthorVia,
  jobId: JobId.optional(),
});
export type Author = z.infer<typeof Author>;

/** Who last wrote a field group, and when. */
export const EditStamp = z.strictObject({
  revision: RevisionNumber,
  operationId: OperationId,
  userId: UserId,
  via: AuthorVia,
  jobId: JobId.optional(),
});
export type EditStamp = z.infer<typeof EditStamp>;

const groupRecord = <T extends z.ZodType>(schema: T) =>
  z.strictObject({
    transform: schema,
    material: schema,
    geometry: schema,
    collision: schema,
    behaviours: schema,
    anchors: schema,
    meta: schema,
  });

export const FieldVersions = groupRecord(z.number().int().min(1));
export type FieldVersions = z.infer<typeof FieldVersions>;
export const FieldStamps = groupRecord(EditStamp);
export type FieldStamps = z.infer<typeof FieldStamps>;

export const Tag = NameKey;
export const EntityName = z.string().trim().min(1).max(80);

/** Authored, content-describing part of an entity (what a creator supplies). */
export const EntityContentShape = {
  id: EntityId,
  /** Parent entity id; the transform is local to it. `null` = world root. */
  parent: EntityId.nullable(),
  /** Logical group label (e.g. `village`); not an entity reference. */
  group: Id.nullable(),
  type: EntityType,
  name: EntityName,
  transform: Transform,
  /** Local-space AABB (before the entity's own transform). */
  bounds: AABB,
  tags: z.array(Tag).max(16),
  material: Material,
  assets: Assets,
  collision: Collision,
  behaviours: z.array(BehaviourInstance).max(16),
  anchors: Anchors,
  /**
   * Ghost preview: rendered translucent, never collides, not part of gameplay (e.g. an agent's
   * proposed placement awaiting acceptance). Absent/false = a real entity. The legacy tag convention
   * (`ghost` / `pending` tags) means the same thing; use {@link isPendingEntity} to test either.
   */
  pending: z.boolean().optional(),
} as const;

export const EntityContent = z.strictObject(EntityContentShape).superRefine((e, ctx) => checkEntityInvariants(e, ctx));
export type EntityContent = z.infer<typeof EntityContent>;

/** A world entity: content + bookkeeping maintained by the engine. */
export const Entity = z
  .strictObject({
    ...EntityContentShape,
    author: Author,
    /** Revision that created this entity. */
    createdAt: RevisionNumber,
    /** Revision of the last change to any field. */
    updatedAt: RevisionNumber,
    /** Bumps by one on every operation that changes this entity. */
    version: z.number().int().min(1),
    fieldVersions: FieldVersions,
    /** Last writer per field group (used for conflict reports and rebase decisions). */
    lastEdits: FieldStamps,
  })
  .superRefine((e, ctx) => checkEntityInvariants(e, ctx));
export type Entity = z.infer<typeof Entity>;

function checkEntityInvariants(
  e: { id: string; parent: string | null; tags: readonly string[]; behaviours: readonly { key: string }[] },
  ctx: z.RefinementCtx,
): void {
  if (e.parent === e.id) ctx.addIssue({ code: "custom", path: ["parent"], message: "entity cannot parent itself" });
  if (new Set(e.tags).size !== e.tags.length) ctx.addIssue({ code: "custom", path: ["tags"], message: "duplicate tag" });
  const keys = e.behaviours.map((b) => b.key);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["behaviours"], message: "duplicate behaviour key" });
}

/** Tags that, by convention, also mark an entity as a non-colliding ghost / pending preview. */
export const PENDING_TAGS = ["ghost", "pending"] as const;

/** True for ghost / pending preview entities: the explicit `pending` flag or a `ghost` / `pending` tag. */
export function isPendingEntity(e: { pending?: boolean | undefined; tags: readonly string[] }): boolean {
  return e.pending === true || e.tags.some((t) => (PENDING_TAGS as readonly string[]).includes(t));
}

export const DEFAULT_MATERIAL: Material = { baseColour: "#CCCCCC", roughness: 0.8, metalness: 0, opacity: 1 };
export const DEFAULT_COLLISION: Collision = { shape: { kind: "box" }, mode: "solid", friction: 0.6 };
