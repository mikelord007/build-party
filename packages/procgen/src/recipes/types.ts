import type { Anchors, BehaviourInstance, Collision, EntityContent, EntityType, Limits, Material } from "@buildparty/protocol";
import type { Corridor, Heightfield, KeepOut } from "@buildparty/simulation";
import type { MeshBuilder } from "../mesh/builder.js";
import type { Bounds, MeshData, V3 } from "../mesh/types.js";
import type { Q } from "../mesh/matrix.js";
import type { AnimationClip } from "./animation.js";

/** Runtime context a build may use besides the recipe itself (all optional, all deterministic). */
export interface BuildContext {
  /** Root entity id; child ids derive from it (default `<kind>_<seed hex>`). */
  rootId?: string;
  /** Parent of the root entity (default null = world root). */
  parent?: string | null;
  /** Root transform (default identity: geometry is authored around the local origin, base on y = 0). */
  position?: V3;
  rotation?: Q;
  /** Heightfield for draping paths/tracks and ground rules in scatters (world space). */
  terrain?: Heightfield;
  /** Extra keep-outs / corridors merged with the recipe's own. */
  keepOut?: readonly KeepOut[];
  corridors?: readonly Corridor[];
  /** Budgets (default protocol DEFAULT_LIMITS). */
  limits?: Limits;
  /** Build LOD meshes (default true). */
  lods?: boolean;
}

/** One node of a recipe's part tree, before ids are assigned. */
export interface PartSpec {
  /** Stable key, unique within the asset (`tower-ne`, `wall-n`, `drawbridge`). Root is `root`. */
  key: string;
  /** Parent part key (default root). */
  parent?: string;
  name: string;
  type: EntityType;
  position?: V3;
  rotation?: Q;
  scale?: V3;
  /** Geometry in the part's local space; `b.detail` < 1 and `b.lod` > 0 for lower LODs. */
  mesh?: (b: MeshBuilder) => void;
  /** Disable / tune the vertical grounding gradient (default on, 3 m). */
  gradient?: { base: number; height: number } | false;
  /** Default: box around the mesh bounds (solid); `none` for decorative parts. */
  collision?: Collision | "auto" | "none" | "trigger";
  anchors?: Anchors;
  tags?: string[];
  behaviours?: BehaviourInstance[];
  /** Entity material overrides (slots are derived from the mesh materials otherwise). */
  material?: Partial<Material>;
  /** Instancing batch id (scatter batches). */
  instancing?: string;
  /** Explicit local bounds (otherwise mesh bounds / union of children). */
  bounds?: Bounds;
  /** Free-form data copied to the GLB node extras (poses, hinge info...). */
  extras?: Record<string, unknown>;
}

export interface InstanceBatch {
  /** Batch id (also the `assets.instancing.batch` of the batch entity). */
  batch: string;
  /** Mesh key in `BuiltAsset.meshes`. */
  mesh: string;
  /** Per instance: position xyz, rotation quat xyzw, uniform scale (8 floats). */
  transforms: Float32Array;
  /** Per instance RGB tint multiplier (u8, 3 per instance). */
  tints: Uint8Array;
  count: number;
}

export interface AssetSpec {
  root: Omit<PartSpec, "key" | "parent">;
  parts: PartSpec[];
  animations?: AnimationClip[];
  instances?: { batch: string; mesh: string; build: (b: MeshBuilder) => void; gradient?: PartSpec["gradient"]; items: { position: V3; rotation: Q; scale: number; tint?: V3 }[] }[];
  /** Extra meshes (e.g. crop growth stages) keyed by name, not attached to an entity. */
  extraMeshes?: Record<string, (b: MeshBuilder) => void>;
  /** Collision proxy meshes (world-space or part-space triangle soups), by key. */
  collisionMeshes?: Record<string, { positions: number[]; indices: number[] }>;
  extras?: Record<string, unknown>;
}

export interface PartInfo {
  key: string;
  entityId: string;
  name: string;
  parent: string | null;
  mesh: string | null;
  triangles: number;
  lodTriangles: number[];
}

export interface CollisionMesh {
  hash: `sha256:${string}`;
  positions: Float32Array;
  indices: Uint32Array;
  /** Encoded bytes (`BPCM` v1: header, f32 xyz, u32 indices), hashed for `meshProxy.mesh`. */
  bytes: Uint8Array;
}

export interface AssetStats {
  triangles: number;
  vertices: number;
  /** Estimated GLB payload bytes (LOD0). */
  bytes: number;
  entities: number;
  parts: number;
  instances: number;
  /**
   * Triangles per shipped LOD level, strictly decreasing ([LOD0] .. [LOD0, LOD1, LOD2]); levels that
   * would not be coarser than the previous one are collapsed. Built with `lods: false`: [LOD0, 0, 0].
   */
  lodTriangles: number[];
  /** Root-local bounds of everything. */
  bounds: Bounds;
  /** Spec 10.5 class this asset is judged against. */
  budgetClass: "prop" | "character" | "building" | "landmark" | "terrain";
  /** Whether the triangle count fits the design budget for its class (protocol limits are hard errors). */
  withinDesignBudget: boolean;
}

export interface BuiltAsset {
  /** Normalised recipe (defaults applied). */
  recipe: { kind: string; version: number; seed: number; params: Record<string, unknown> };
  /** `sha256:` over the canonical recipe JSON. */
  recipeHash: `sha256:${string}`;
  rootId: string;
  /** Root first, parents before children; each parses as protocol `EntityContent`. */
  entities: EntityContent[];
  /** LOD0 mesh per part key (`root` for the root's own mesh). */
  meshes: Record<string, MeshData>;
  /** LOD meshes per mesh key, one per shipped level (`stats.lodTriangles.length`; see `lodMesh`). */
  lods: Record<string, MeshData[]>;
  parts: PartInfo[];
  instances: InstanceBatch[];
  animations: AnimationClip[];
  collisionMeshes: Record<string, CollisionMesh>;
  /** Rest pose of every part (local TRS), used for animation baking and previews. */
  rest: Record<string, { translation: V3; rotation: Q; scale: V3 }>;
  extras: Record<string, unknown>;
  stats: AssetStats;
}
