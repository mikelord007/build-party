/**
 * Typed contracts of every worker tool: Zod args + result schemas (the same objects the runner
 * validates with), tool versions and JSON Schemas for exposing them to the AI agent.
 *
 * All coordinates are metres, world space, Y-up; ground points are `[x, z]`; yaw is degrees about
 * +Y (0 faces +Z, 90 faces +X). Paths are job-relative (`in/...` inputs, `out/...` outputs).
 */
import { RecipeInput, ShapePart } from "@buildparty/procgen";
import { ContentHash, ENTITY_TYPES, EntityType, Id, TerrainEdit, TerrainEditChange } from "@buildparty/protocol";
import { z } from "zod";
import { JobFilePath, RelPath } from "./runtime/job.js";
import { InlineTerrain } from "./world/world.js";

// ---------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------

const Num = z.number().finite().min(-1_000_000).max(1_000_000);
export const V2 = z.tuple([Num, Num]);
export const V3 = z.tuple([Num, Num, Num]);
export const Quat4 = z.tuple([Num, Num, Num, Num]);
const Aabb = z.strictObject({ min: V3, max: V3 });
const PartKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/, "lowercase key: [a-z0-9-], max 24");
const AnchorName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);

export const KeepOutSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("aabb"), box: Aabb }),
  z.strictObject({ kind: z.literal("circle"), centre: V2, radius: z.number().positive().max(2000) }),
  z.strictObject({ kind: z.literal("polygon"), points: z.array(V2).min(3).max(64) }),
]);
export const CorridorSchema = z.strictObject({ from: V2, to: V2, halfWidth: z.number().positive().max(100) });
export const AreaSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("circle"), centre: V2, radius: z.number().positive().max(2000) }),
  z.strictObject({ kind: z.literal("ring"), centre: V2, inner: z.number().min(0).max(2000), outer: z.number().positive().max(2000) }),
  z.strictObject({ kind: z.literal("polygon"), points: z.array(V2).min(3).max(64) }),
  z.strictObject({ kind: z.literal("rect"), min: V2, max: V2 }),
]);

/** Where a structure goes: ground snapping, foundation report and entrance orientation. */
export const PlacementSchema = z.strictObject({
  /** `[x, z]` or `[x, y, z]` (y is ignored when snapping to the ground). */
  position: z.union([V2, V3]),
  /** Explicit yaw; ignored when `faceToward` is set. */
  yawDeg: Num.optional(),
  /** Rotate so the `anchor` (default `entrance`) faces this ground point. */
  faceToward: V2.optional(),
  anchor: AnchorName.default("entrance"),
  snap: z.enum(["ground", "none"]).default("ground"),
  /** Height difference under the footprint tolerated without levelling (m). */
  foundationTolerance: z.number().min(0).max(10).default(0.35),
  /** Margin around the footprint for the proposed flatten region (m). */
  foundationMargin: z.number().min(0).max(20).default(1.5),
  /**
   * Approach to the `anchor` (entrance): when the ground in front of it is not flush with the
   * placed (levelled) structure, propose a graded `ramp` terrain edit from the entrance down (or up)
   * to walkable ground, plus a `paint` path, and (castles) draw the path ribbon. `false` disables.
   */
  approach: z
    .union([
      z.literal(false),
      z.strictObject({
        /** Max running grade (degrees); characters climb up to 40, horses 42. */
        maxGradeDeg: z.number().min(3).max(30).default(16),
        /** Walkable width (m); default: the recipe's hint (castle: bridge + margin) or 5. */
        width: z.number().min(1.5).max(30).optional(),
        /** Soft side slope width (m). */
        falloff: z.number().min(0.5).max(20).default(3),
        maxLength: z.number().min(5).max(400).default(160),
      }),
    ])
    .default(() => ({ maxGradeDeg: 16, falloff: 3, maxLength: 160 })),
});
export type PlacementArgs = z.input<typeof PlacementSchema>;

export const PreviewOptions = z.strictObject({
  size: z.number().int().min(64).max(512).default(256),
  plan: z.boolean().default(true),
  yawDeg: Num.default(35),
  pitchDeg: z.number().min(5).max(89).default(30),
});

const FileRef = z.strictObject({ path: RelPath, sha256: ContentHash, bytes: z.number().int().min(1) });

const FoundationReport = z.strictObject({
  minY: z.number(),
  maxY: z.number(),
  meanY: z.number(),
  step: z.number(),
  samples: z.number().int(),
  needsLevelling: z.boolean(),
  /** Proposed `terrain.edit` (flatten under the footprint) when levelling is needed. */
  flatten: TerrainEditChange.nullable(),
  /** Approximate earthworks if the flatten is applied (m^3). */
  cutM3: z.number(),
  fillM3: z.number(),
});

const ApproachReport = z.strictObject({
  /** Ramp top at the entrance anchor (y = placed height) and foot where it meets the ground. */
  from: V3,
  to: V3,
  /** Horizontal length (m), running grade (degrees) and direction from the entrance. */
  lengthM: z.number(),
  gradeDeg: z.number(),
  direction: z.enum(["down", "up"]),
  /** False when the grade line never met walkable ground within maxLength. */
  landed: z.boolean(),
  width: z.number(),
  /** Steepest terrain slope (degrees) along the ramp centre line with all proposals applied. */
  maxSlopeDeg: z.number(),
  /** Proposed `terrain.edit` with the `ramp` edit kind. */
  ramp: TerrainEditChange,
});

const PlacementResult = z.strictObject({
  groundY: z.number(),
  yawDeg: z.number(),
  facedToward: V2.nullable(),
  /** Unit XZ direction the entrance anchor faces after rotation (null without the anchor). */
  entranceFacing: V2.nullable(),
  foundation: FoundationReport.nullable(),
  /** Graded approach to the entrance (null when the ground is already flush / no anchor / disabled). */
  approach: ApproachReport.nullable(),
  /**
   * Every proposed terrain edit in apply order (foundation flatten, approach ramp, path paint).
   * Apply them (as `terrain.edit` changes, in order, before the structure) to get the site the
   * structure and its approach were built and checked against. Empty when nothing is needed.
   */
  terrainEdits: z.array(TerrainEditChange).max(8),
  /** Existing world entities whose bounds overlap the placed footprint (XZ). */
  overlaps: z.array(z.strictObject({ id: z.string(), name: z.string() })).max(64),
  terrainSource: z.enum(["mount", "inline", "none"]),
});

const TransformOut = z.strictObject({ position: V3, rotation: Quat4, scale: V3 });

// ---------------------------------------------------------------------------------------------
// generateStructure
// ---------------------------------------------------------------------------------------------

export const GenerateStructureArgs = z.strictObject({
  recipe: RecipeInput,
  rootId: Id.optional(),
  placement: PlacementSchema.optional(),
  /** Inline terrain when the job has no world mount. */
  terrain: InlineTerrain.optional(),
  lods: z.boolean().default(true),
  preview: z.union([PreviewOptions, z.literal(false)]).default(() => PreviewOptions.parse({})),
});
export const GenerateStructureResult = z.strictObject({
  kind: z.string(),
  recipeHash: ContentHash,
  rootId: z.string(),
  entityCount: z.number().int(),
  transform: TransformOut,
  anchors: z.record(z.string(), z.strictObject({ position: V3, yawDeg: z.number().nullable() })),
  bounds: z.strictObject({ local: Aabb, world: Aabb }),
  stats: z.strictObject({
    triangles: z.number().int(),
    vertices: z.number().int(),
    lodTriangles: z.array(z.number().int()),
    budgetClass: z.string(),
    withinDesignBudget: z.boolean(),
    glbBytes: z.number().int(),
  }),
  placement: PlacementResult.nullable(),
  files: z.strictObject({
    model: FileRef,
    lods: z.array(FileRef),
    entities: FileRef,
    recipe: FileRef,
    collision: z.array(FileRef),
    behaviours: z.array(FileRef),
    preview: FileRef.nullable(),
    plan: FileRef.nullable(),
  }),
});

// ---------------------------------------------------------------------------------------------
// composeShapes
// ---------------------------------------------------------------------------------------------

/**
 * An arbitrary object modelled from primitive parts (procgen recipe `shapes`): validated part list
 * -> one entity with a merged GLB, LODs and a box-compound collision proxy, placed like a structure.
 * The result is exactly the generateStructure result (the same pipeline builds it).
 */
export const ComposeShapesArgs = z.strictObject({
  name: z.string().trim().min(1).max(80),
  parts: z.array(ShapePart).min(1).max(40),
  scale: z.number().min(0.1).max(10).default(1),
  rootId: Id.optional(),
  placement: PlacementSchema.optional(),
  terrain: InlineTerrain.optional(),
  lods: z.boolean().default(true),
  preview: z.union([PreviewOptions, z.literal(false)]).default(false),
});
export const ComposeShapesResult = GenerateStructureResult;

// ---------------------------------------------------------------------------------------------
// scatterInstances
// ---------------------------------------------------------------------------------------------

export const ScatterPrototype = z.strictObject({
  recipe: RecipeInput,
  weight: z.number().positive().max(1000).default(1),
  /** Uniform scale range. */
  scale: z.tuple([z.number().min(0.05).max(20), z.number().min(0.05).max(20)]).default([0.85, 1.15]),
  /** Footprint radius at scale 1 (m); default: from the prototype bounds. */
  radius: z.number().positive().max(100).optional(),
});
export const AnchorCorridor = z.strictObject({
  entityId: Id,
  anchor: AnchorName.default("entrance"),
  length: z.number().positive().max(500),
  halfWidth: z.number().positive().max(100),
});
export const GroundRulesSchema = z.strictObject({
  maxSlopeDeg: z.number().min(0).max(90).default(30),
  minHeightAboveWater: z.number().min(-100).max(100).default(0.3),
  allowUnderwater: z.boolean().default(false),
});
export const ScatterInstancesArgs = z.strictObject({
  prototypes: z.array(ScatterPrototype).min(1).max(8),
  area: AreaSchema,
  count: z.number().int().min(1).max(20_000),
  minSpacing: z.number().min(0.3).max(100),
  keepOut: z.array(KeepOutSchema).max(64).default([]),
  corridors: z.array(CorridorSchema).max(32).default([]),
  /** Corridors from world entity anchors (e.g. the castle entrance approach). */
  anchorCorridors: z.array(AnchorCorridor).max(16).default([]),
  /** Avoid the bounds of solid world entities. */
  avoidEntities: z.boolean().default(true),
  /** Extra world-space boxes to avoid (e.g. a structure generated by an earlier job). */
  obstacles: z.array(Aabb).max(256).default([]),
  ground: GroundRulesSchema.default(() => GroundRulesSchema.parse({})),
  batchId: Id.optional(),
  groupName: z.string().trim().min(1).max(80).default("Scatter"),
  terrain: InlineTerrain.optional(),
  preview: z.union([PreviewOptions, z.literal(false)]).default(false),
});
const RejectReasons = z.strictObject({
  outsideArea: z.number().int(),
  outsideTerrain: z.number().int(),
  slope: z.number().int(),
  water: z.number().int(),
  keepOut: z.number().int(),
  corridor: z.number().int(),
  obstacle: z.number().int(),
});
export const ScatterInstancesResult = z.strictObject({
  requested: z.number().int(),
  placed: z.number().int(),
  /** How the unconstrained candidate layout fared against each rule (first failing rule per candidate). */
  rejected: z.strictObject({ candidates: z.number().int(), total: z.number().int(), reasons: RejectReasons }),
  /** True when even without rules the area cannot hold `count` items at `minSpacing`. */
  capacityLimited: z.boolean(),
  explanation: z.string(),
  corridors: z.array(CorridorSchema),
  batches: z.array(z.strictObject({ batch: z.string(), prototype: z.string(), count: z.number().int(), model: FileRef, instances: FileRef })),
  entities: FileRef,
  bounds: Aabb.nullable(),
  preview: FileRef.nullable(),
  plan: FileRef.nullable(),
});

// ---------------------------------------------------------------------------------------------
// composePrefab
// ---------------------------------------------------------------------------------------------

export const ComposePart = z
  .strictObject({
    key: PartKey,
    /** Library prefab id (`tower`, `gate`, `castle`, `kart`...). */
    prefab: z.string().min(1).max(64).optional(),
    overrides: z.record(z.string(), z.unknown()).default({}),
    recipe: RecipeInput.optional(),
    /** Relative to the group origin. */
    position: V3.default([0, 0, 0]),
    yawDeg: Num.default(0),
  })
  .refine((p) => (p.prefab === undefined) !== (p.recipe === undefined), "exactly one of prefab / recipe");
export const GapCheck = z.strictObject({
  a: PartKey,
  b: PartKey,
  /** Required clear gap between the parts' bounds (m). */
  minGap: z.number().min(0).max(1000),
  axis: z.enum(["auto", "x", "z"]).default("auto"),
});
export const ComposePrefabArgs = z.strictObject({
  name: z.string().trim().min(1).max(80),
  rootId: Id.optional(),
  parts: z.array(ComposePart).min(1).max(16),
  gaps: z.array(GapCheck).max(32).default([]),
  /** Fail (gapViolation) when a gap check does not hold. */
  enforceGaps: z.boolean().default(true),
  placement: PlacementSchema.optional(),
  terrain: InlineTerrain.optional(),
  preview: z.union([PreviewOptions, z.literal(false)]).default(() => PreviewOptions.parse({})),
});
export const ComposePrefabResult = z.strictObject({
  rootId: z.string(),
  ok: z.boolean(),
  parts: z.array(z.strictObject({ key: z.string(), kind: z.string(), rootEntityId: z.string(), model: FileRef, bounds: Aabb, triangles: z.number().int() })),
  gaps: z.array(z.strictObject({ a: z.string(), b: z.string(), axis: z.enum(["x", "z"]), gap: z.number(), minGap: z.number(), overlapOnOtherAxis: z.boolean(), ok: z.boolean() })),
  bounds: Aabb,
  transform: TransformOut,
  placement: PlacementResult.nullable(),
  entityCount: z.number().int(),
  files: z.strictObject({ entities: FileRef, preview: FileRef.nullable(), plan: FileRef.nullable() }),
});

// ---------------------------------------------------------------------------------------------
// optimiseModel
// ---------------------------------------------------------------------------------------------

export const OptimiseModelArgs = z.strictObject({
  input: JobFilePath,
  /** Final height (m). Mutually optional with targetMaxExtent; neither = keep size (after unit guess). */
  targetHeight: z.number().min(0.01).max(500).optional(),
  targetMaxExtent: z.number().min(0.01).max(1000).optional(),
  sourceUnits: z.enum(["auto", "m", "cm", "mm"]).default("auto"),
  upAxis: z.enum(["y", "z"]).default("y"),
  triangleBudget: z.number().int().min(12).max(1_000_000).default(2000),
  maxTextureSize: z.number().int().min(16).max(16384).optional(),
  collision: z.enum(["convex", "box"]).default("convex"),
  /** Weld distance in metres (after scaling). */
  weldTolerance: z.number().min(0).max(1).default(0.0005),
  useBlender: z.enum(["auto", "never", "require"]).default("auto"),
  name: z.string().trim().min(1).max(80).default("Imported model"),
  type: EntityType.default("prop"),
  preview: z.boolean().default(true),
  /**
   * `generated`: the pipeline for AI-generated models (one dense, indexed, textured mesh, e.g. 1.5M
   * triangles): meshoptimizer simplification, base-colour texture baked into vertex colours or kept
   * (resized, JPEG), input textures up to 8192 px. `legacy` (default): vertex clustering / Blender.
   */
  pipeline: z.enum(["legacy", "generated"]).default("legacy"),
  /** generated pipeline: `bake` = texture -> vertex colours (what the client renders today); `keep` = resized JPEG + UVs. */
  textures: z.enum(["bake", "keep"]).default("bake"),
  /** generated pipeline: yaw 90 deg when needed so the longest horizontal axis runs along z (vehicles drive along +z). */
  alignLongestAxis: z.enum(["none", "z"]).default("none"),
});
const ModelStats = z.strictObject({
  bytes: z.number().int(),
  triangles: z.number().int(),
  vertices: z.number().int(),
  meshes: z.number().int(),
  materials: z.number().int(),
  bounds: Aabb.nullable(),
});
export const OptimiseModelResult = z.strictObject({
  before: ModelStats.extend({
    textures: z.array(z.strictObject({ index: z.number().int(), mime: z.string().nullable(), width: z.number().nullable(), height: z.number().nullable() })),
    extensionsUsed: z.array(z.string()),
    extensionsRequired: z.array(z.string()),
  }),
  after: ModelStats,
  transform: z.strictObject({ scale: z.number(), unitsGuess: z.string(), upAxisConverted: z.boolean(), pivotOffset: V3 }),
  weld: z.strictObject({ verticesBefore: z.number().int(), verticesAfter: z.number().int(), degenerateRemoved: z.number().int(), duplicateRemoved: z.number().int() }),
  decimation: z.strictObject({ method: z.enum(["none", "vertex-clustering", "blender", "meshoptimizer", "meshoptimizer-sloppy"]), gridCells: z.number().int().nullable(), trianglesBefore: z.number().int(), trianglesAfter: z.number().int() }),
  droppedExtensions: z.array(z.string()),
  droppedTextures: z.number().int(),
  collision: z.strictObject({ kind: z.enum(["convex", "box"]), triangles: z.number().int(), file: FileRef.nullable() }),
  /** generated pipeline only: texture handling, the yaw applied by alignLongestAxis, simplifier error. */
  generated: z.strictObject({ textures: z.enum(["bake", "keep", "none"]), textureWidth: z.number().int().nullable(), textureBytes: z.number().int(), rotatedYawDeg: z.number(), simplifyError: z.number() }).optional(),
  warnings: z.array(z.string()).max(32),
  files: z.strictObject({ model: FileRef, entities: FileRef, preview: FileRef.nullable() }),
});

// ---------------------------------------------------------------------------------------------
// validateAsset
// ---------------------------------------------------------------------------------------------

export const ValidateAssetArgs = z
  .strictObject({
    glb: JobFilePath.optional(),
    entities: JobFilePath.optional(),
    budgets: z.strictObject({ maxTriangles: z.number().int().min(1).optional(), maxBytes: z.number().int().min(1).optional(), maxTextureSize: z.number().int().min(1).optional() }).default({}),
    /** Check model / recipe / behaviour / meshProxy hashes against files in this job. */
    checkReferences: z.boolean().default(true),
  })
  .refine((a) => a.glb !== undefined || a.entities !== undefined, "give glb and/or entities");
export const Finding = z.strictObject({
  severity: z.enum(["error", "warning"]),
  code: z.string().max(60),
  message: z.string().max(300),
  where: z.string().max(120).optional(),
});
export type Finding = z.infer<typeof Finding>;
export const ValidateAssetResult = z.strictObject({
  ok: z.boolean(),
  errors: z.number().int(),
  warnings: z.number().int(),
  findings: z.array(Finding).max(200),
  stats: z.strictObject({
    glb: z.strictObject({ bytes: z.number().int(), triangles: z.number().int(), vertices: z.number().int(), meshes: z.number().int(), nodes: z.number().int(), textures: z.number().int(), bounds: Aabb.nullable() }).nullable(),
    entities: z.strictObject({ count: z.number().int(), roots: z.number().int(), maxDepth: z.number().int() }).nullable(),
  }),
});

// ---------------------------------------------------------------------------------------------
// renderPreview
// ---------------------------------------------------------------------------------------------

export const PreviewItemSchema = z
  .strictObject({
    glb: JobFilePath.optional(),
    recipe: RecipeInput.optional(),
    /** Instances JSON from scatterInstances (its model must be given as `glb`). */
    instances: JobFilePath.optional(),
    position: V3.default([0, 0, 0]),
    yawDeg: Num.default(0),
    scale: z.number().positive().max(1000).default(1),
  })
  .refine((i) => i.glb !== undefined || i.recipe !== undefined, "give glb or recipe")
  .refine((i) => i.instances === undefined || i.glb !== undefined, "instances need their model as glb");
export const RenderPreviewArgs = z.strictObject({
  items: z.array(PreviewItemSchema).max(32).default([]),
  terrain: z
    .strictObject({
      include: z.boolean().default(true),
      region: z.strictObject({ centre: V2, radius: z.number().positive().max(2000) }).optional(),
      resolution: z.number().int().min(8).max(96).default(48),
    })
    .default(() => ({ include: true, resolution: 48 })),
  inlineTerrain: InlineTerrain.optional(),
  views: z
    .array(z.strictObject({ name: z.string().regex(/^[a-z0-9-]{1,24}$/), kind: z.enum(["iso", "plan"]), yawDeg: Num.default(35), pitchDeg: z.number().min(5).max(89).default(30) }))
    .min(1)
    .max(4)
    .default(() => [
      { name: "iso", kind: "iso" as const, yawDeg: 35, pitchDeg: 30 },
      { name: "plan", kind: "plan" as const, yawDeg: 0, pitchDeg: 89 },
    ]),
  size: z.number().int().min(64).max(768).default(256),
});
export const RenderPreviewResult = z.strictObject({
  images: z.array(z.strictObject({ name: z.string(), kind: z.enum(["iso", "plan"]), file: FileRef, width: z.number().int(), height: z.number().int() })),
  triangles: z.number().int(),
  items: z.number().int(),
  terrainIncluded: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// simulate
// ---------------------------------------------------------------------------------------------

export const SceneRecipe = z.strictObject({
  recipe: RecipeInput,
  rootId: Id.optional(),
  /** `[x, z]` snaps to the ground, `[x, y, z]` is used as given. */
  position: z.union([V2, V3]).default([0, 0]),
  yawDeg: Num.default(0),
  /** Pose hinged parts (drawbridges): part key -> open | closed. */
  poses: z.record(PartKey, z.enum(["open", "closed"])).default({}),
});
export const SceneSchema = z.strictObject({
  recipes: z.array(SceneRecipe).max(16).default([]),
  /** EntityContent[] JSON files (e.g. out/entities.json of an earlier job copied into in/). */
  entityFiles: z.array(JobFilePath).max(16).default([]),
  /** scatterInstances instance files; each instance is a cylinder of `radius` x `height`. */
  instanceFiles: z.array(z.strictObject({ path: JobFilePath, radius: z.number().positive().max(50).default(0.6), height: z.number().positive().max(100).default(4) })).max(16).default([]),
  includeWorld: z.boolean().default(true),
  /**
   * Inline terrain. Without a world mount it is the scene's terrain. With a world mount it applies
   * on top of the pinned world: if `descriptor` equals the world's descriptor, its `edits` are
   * replayed after the world's own edit list (edits whose `editId` is already in the world's list
   * are skipped, so "world edits + pending edits" works too); otherwise the descriptor (with its
   * edits) overrides the world's terrain. World entities are still included per `includeWorld`.
   */
  terrain: InlineTerrain.optional(),
  /**
   * Extra terrain edits applied last, in order (e.g. a generateStructure result's
   * `placement.terrainEdits`: proposed flatten / approach ramp / path paint). Accepts bare
   * `TerrainEdit`s or `terrain.edit` changes.
   */
  terrainEdits: z.array(z.union([TerrainEditChange, TerrainEdit])).max(64).default([]),
});
const SceneDefault = () => SceneSchema.parse({});

export const SimulateArgs = z.discriminatedUnion("test", [
  z.strictObject({
    test: z.literal("bridgeClearance"),
    scene: SceneSchema.default(SceneDefault),
    from: V3,
    to: V3,
    waypoints: z.array(V3).max(32).default([]),
    maxSeconds: z.number().positive().max(300).default(30),
    arriveRadius: z.number().positive().max(10).default(1),
    /** Fail if the walker ever drops this far below the lower of from/to (fell off / into a gap). */
    maxDrop: z.number().positive().max(100).default(1.5),
  }),
  z.strictObject({
    test: z.literal("reachability"),
    scene: SceneSchema.default(SceneDefault),
    spawn: V3.optional(),
    targets: z.array(z.strictObject({ id: z.string().max(64).optional(), position: V3 })).max(64).optional(),
    targetTypes: z.array(z.enum(ENTITY_TYPES)).max(8).default(["collectible", "checkpoint"]),
    targetTags: z.array(z.string().max(32)).max(8).default(["chest", "treasure"]),
    gridStep: z.number().min(0.5).max(4).default(1),
    maxRadius: z.number().min(5).max(400).default(120),
    /** Interaction reach: a target counts when the walker gets this close (m). */
    reach: z.number().positive().max(10).default(2.5),
    maxSecondsPerTarget: z.number().positive().max(600).default(90),
    simulate: z.boolean().default(true),
  }),
  z.strictObject({
    test: z.literal("trackDriveable"),
    scene: SceneSchema.default(SceneDefault),
    /** Root entity id of the track (default: the first race-track recipe in the scene). */
    trackId: z.string().max(64).optional(),
    laps: z.number().int().min(1).max(3).default(1),
    maxSeconds: z.number().positive().max(900).default(240),
    startSlot: z.number().int().min(1).max(16).default(1),
  }),
  z.strictObject({
    test: z.literal("spawnSafe"),
    scene: SceneSchema.default(SceneDefault),
    points: z.array(V3).max(64).optional(),
    settleSeconds: z.number().positive().max(30).default(2),
  }),
  z.strictObject({
    test: z.literal("entranceUsable"),
    scene: SceneSchema.default(SceneDefault),
    /** Root entity id that owns the anchor (default: the first scene recipe). */
    structureId: z.string().max(64).optional(),
    anchor: AnchorName.default("entrance"),
    length: z.number().positive().max(500).default(20),
    halfWidth: z.number().positive().max(50).default(2.5),
    /**
     * After reaching the anchor, keep walking through these anchors of the structure (its own
     * parts collide: a raised drawbridge or a closed portcullis blocks). `auto` = whichever of
     * `gateInside`, `inside`, `courtyard` the structure has; `none` = stop at the anchor.
     */
    through: z.union([z.literal("auto"), z.literal("none"), z.array(AnchorName).min(1).max(8)]).default("auto"),
  }),
]);
export type SimulateArgs = z.output<typeof SimulateArgs>;

export const SimulateResult = z.strictObject({
  test: z.enum(["bridgeClearance", "reachability", "trackDriveable", "spawnSafe", "entranceUsable"]),
  pass: z.boolean(),
  reason: z.string().max(300),
  metrics: z.record(z.string(), z.union([z.number(), z.boolean(), z.string(), z.null()])),
  details: z.unknown(),
});

// ---------------------------------------------------------------------------------------------
// inspectWorld
// ---------------------------------------------------------------------------------------------

const Region = z.union([z.strictObject({ centre: V2, radius: z.number().positive().max(5000) }), z.strictObject({ min: V2, max: V2 })]);
export const InspectWorldArgs = z.discriminatedUnion("query", [
  z.strictObject({ query: z.literal("summary") }),
  z.strictObject({ query: z.literal("entitiesInRegion"), region: Region, types: z.array(z.enum(ENTITY_TYPES)).max(16).optional(), tags: z.array(z.string().max(32)).max(16).optional(), limit: z.number().int().min(1).max(500).default(100) }),
  z.strictObject({ query: z.literal("terrainSamples"), points: z.array(V2).min(1).max(1024) }),
  z.strictObject({ query: z.literal("terrainGrid"), min: V2, max: V2, step: z.number().min(0.25).max(256) }),
  z.strictObject({ query: z.literal("landmarks") }),
]);
export const InspectWorldResult = z.strictObject({ query: z.string(), revisionId: z.string().nullable(), data: z.unknown() });

// ---------------------------------------------------------------------------------------------
// Registry metadata
// ---------------------------------------------------------------------------------------------

export const TOOL_CONTRACTS = {
  generateStructure: { version: 1, args: GenerateStructureArgs, result: GenerateStructureResult, description: "Build a procgen recipe (castle, tower, house, village, track, obstacle, farm, ride, floating island, ...) into GLB + LODs, collision meshes, an entity tree, recipe JSON and previews; optionally place it on the pinned terrain (ground snap, foundation levelling proposal, entrance facing a target)." },
  scatterInstances: { version: 1, args: ScatterInstancesArgs, result: ScatterInstancesResult, description: "Seeded scatter of prototype meshes (trees, flowers, rocks) over real terrain, avoiding entities, keep-outs and corridors; reports placed vs requested and why candidates were rejected." },
  composeShapes: { version: 1, args: ComposeShapesArgs, result: ComposeShapesResult, description: "Model an arbitrary object from up to 40 primitive parts (box, roundedBox, sphere, cylinder, cone, capsule, torus, wedge; size, position, rotation, colour, material) into one entity: GLB + LODs, box-compound collision, entity tree, recipe JSON; placed on the pinned terrain like a structure." },
  composePrefab: { version: 1, args: ComposePrefabArgs, result: ComposePrefabResult, description: "Combine library prefabs / recipes with relative transforms into one grouped entity tree; verifies required gaps between parts with bounds maths." },
  optimiseModel: { version: 1, args: OptimiseModelArgs, result: OptimiseModelResult, description: "Strictly validate an input GLB (in/...), normalise units/pivot/up-axis, weld, decimate to a triangle budget, build a convex/box collision proxy and re-export." },
  validateAsset: { version: 1, args: ValidateAssetArgs, result: ValidateAssetResult, description: "Strict GLB + entity-tree + budget validation with typed findings." },
  renderPreview: { version: 1, args: RenderPreviewArgs, result: RenderPreviewResult, description: "CPU-only preview PNGs (iso and top-down plan) of assets over the terrain." },
  simulate: { version: 1, args: SimulateArgs, result: SimulateResult, description: "Headless physics checks: bridgeClearance, reachability, trackDriveable, spawnSafe, entranceUsable. Returns pass/fail with numbers; walker tests add stuck-point diagnostics (endX/Y/Z, endSlopeDeg, maxSlopeDeg, heightGap, blockedBy/blockedByType, outcome). Scene terrain/terrainEdits apply on top of (or, with a different descriptor, override) a world mount." },
  inspectWorld: { version: 1, args: InspectWorldArgs, result: InspectWorldResult, description: "Read-only queries over the pinned world revision: summary, entities in a region, terrain samples/grid, landmarks." },
} as const;
export type ToolName = keyof typeof TOOL_CONTRACTS;
export const TOOL_NAMES = Object.keys(TOOL_CONTRACTS) as ToolName[];

export type ToolArgs<T extends ToolName> = z.input<(typeof TOOL_CONTRACTS)[T]["args"]>;
export type ToolResult<T extends ToolName> = z.output<(typeof TOOL_CONTRACTS)[T]["result"]>;

/** JSON Schemas (input side) of each tool's args, for agent tool definitions. */
export function toolJsonSchemas(): Record<ToolName, { version: number; description: string; args: unknown }> {
  const out = {} as Record<ToolName, { version: number; description: string; args: unknown }>;
  for (const name of TOOL_NAMES) {
    const c = TOOL_CONTRACTS[name];
    out[name] = { version: c.version, description: c.description, args: z.toJSONSchema(c.args, { io: "input", unrepresentable: "any" }) };
  }
  return out;
}

export { ContentHash };
