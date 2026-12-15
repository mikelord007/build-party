/**
 * Seam interfaces between the renderer and whatever feeds it.
 *
 * The sandbox route implements all of them in memory (`src/sandbox`). The networking phase
 * implements WorldSource / PlayerSource / InputSink / EditSink on top of the Colyseus room, and
 * procgen replaces the placeholder MeshProvider. The engine only ever talks to these interfaces.
 */
import type {
  AABB,
  Assets,
  ClientProposal,
  Entity,
  EntityType,
  Environment,
  Material,
  PlayerInput,
  Role,
  TerrainDescriptor,
  TerrainEditRecord,
} from "@buildparty/protocol";

export type Unsubscribe = () => void;
export type Vec3 = [number, number, number];

// ---------------------------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------------------------

/** A batch of identical renderables drawn with hardware instancing (forests, rock fields, fences). */
export interface InstanceBatch {
  readonly batchId: string;
  readonly entityType: EntityType;
  /** What one instance looks like; resolved through the MeshProvider. */
  readonly assets: Assets;
  readonly material: Material;
  /** Local bounds of one instance before its matrix (used for culling and picking). */
  readonly bounds: AABB;
  /** One column-major 4x4 world matrix per instance (16 floats each). */
  readonly matrices: Float32Array;
  readonly castShadows?: boolean;
  /** Human name for hover tooltips ("Pine"). */
  readonly name?: string;
  /** Optional per-instance RGB tint multiplier (u8, 3 per instance; 255 = no tint). */
  readonly tints?: Uint8Array;
  /** Entity id the batch's mesh belongs to (procgen scatter batch entity), passed to the MeshProvider. */
  readonly entityId?: string;
  /** Per-instance RGB tint multipliers as floats (1 = none; may exceed 1). Takes precedence over `tints`. */
  readonly tintsF?: Float32Array;
  /** Instances are not hover / click targets (scenery). Default true. */
  readonly pickable?: boolean;
  /** Not drawn beyond this camera distance (m); null / absent = always (LODs only). */
  readonly cullDistance?: number | null;
  /** Spatial tile size for culling (m); default 96. */
  readonly tileSize?: number;
}

export interface WorldSnapshot {
  readonly worldId: string;
  readonly branchId: string;
  readonly revision: number;
  readonly terrain: { readonly descriptor: TerrainDescriptor; readonly edits: readonly TerrainEditRecord[] };
  readonly environment: Environment;
  readonly entities: readonly Entity[];
  readonly instanceBatches: readonly InstanceBatch[];
}

/** XZ rectangle `[minX, minZ, maxX, maxZ]` whose terrain must be rebuilt. */
export type DirtyRect = readonly [number, number, number, number];

export type WorldEvent =
  | { type: "entity.add"; entity: Entity }
  | { type: "entity.update"; entity: Entity; previous: Entity }
  | { type: "entity.remove"; id: string; previous: Entity }
  | { type: "environment"; environment: Environment }
  /** The terrain edit list changed; `dirty` lists the affected XZ rectangles (null = everything). */
  | { type: "terrain"; edits: readonly TerrainEditRecord[]; dirty: readonly DirtyRect[] | null }
  | { type: "instances.set"; batch: InstanceBatch }
  | { type: "instances.remove"; batchId: string }
  | { type: "revision"; revision: number };

export interface WorldSource {
  /** Current full state (called once on attach, and again after a resync). */
  snapshot(): WorldSnapshot;
  /** Incremental changes in apply order. */
  subscribe(listener: (event: WorldEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------------------------------

export type BodyShape = "bean" | "block" | "cone" | "orb";
export type HatKind = "none" | "party" | "hard" | "crown" | "wizard" | "bucket" | "antlers" | "headphones";
export type FaceKind = "dots" | "sleepy" | "wide" | "visor";

export interface AvatarLook {
  body: BodyShape;
  hat: HatKind;
  face: FaceKind;
  /** Player colour slot 1..8. */
  colourSlot: number;
}

export interface LocalPlayerPose {
  position: Vec3;
  yawDeg: number;
  velocity: Vec3;
  grounded: boolean;
  flying: boolean;
  sprinting: boolean;
}

export interface RemoteAvatar {
  id: string;
  name: string;
  look: AvatarLook;
  role: Role;
  position: Vec3;
  yawDeg: number;
  /** Horizontal speed in m/s (drives the walk animation). */
  speed: number;
  grounded: boolean;
  typing: boolean;
  /** World point they are pointing at, if any. */
  pointing: Vec3 | null;
  /** Shown as "(reconnecting)" and desaturated. */
  disconnected?: boolean;
}

export interface LocalIdentity {
  id: string;
  name: string;
  look: AvatarLook;
  role: Role;
}

/**
 * Local player state (predicted) and remote avatars (interpolated snapshots).
 * `local(alpha)` blends the last two simulation states by `alpha` in [0, 1].
 */
export interface PlayerSource {
  identity(): LocalIdentity;
  local(alpha: number): LocalPlayerPose;
  /** Remote avatars sampled at render time `nowMs` (the source handles its own interpolation delay). */
  remotes(nowMs: number): readonly RemoteAvatar[];
  subscribe(listener: (event: { type: "identity" } | { type: "teleport" }) => void): Unsubscribe;
  /** Place the local player (spawn, "Go to", respawn). */
  teleport(position: Vec3, yawDeg?: number): void;
  /**
   * Ask to toggle flight (F). Returns the new state; the authority may refuse (rules.flightAllowed).
   * There is no flight bit in `player.input`, so this travels separately.
   */
  requestFlight(on: boolean): boolean;
  /**
   * Optional runtime entity state the authority owns but the document does not (mount / vehicle
   * poses, a lowering drawbridge, which clip a creature plays). Sampled once per rendered frame;
   * entities not in the map render their document transform and default clip.
   */
  entityStates?(nowMs: number): ReadonlyMap<string, EntityRuntimeState>;
  /** Optional physics raycast (camera collision against props and structures). */
  raycast?(origin: Vec3, dir: Vec3, maxDist: number): { distance: number; id: string | null } | null;
  /** Optional "use" key (E): mount / dismount / open. Returns a short status for the HUD, or null. */
  interact?(): string | null;
  /** What the local player is riding, if anything (camera framing). */
  riding?(): { id: string; kind: "flyer" | "ground" | "vehicle" } | null;
}

/** Runtime overrides for one entity (see {@link PlayerSource.entityStates}). */
export interface EntityRuntimeState {
  /** Replaces the document transform (parent-local position, rotation quaternion xyzw). */
  transform?: { position: Vec3; rotation: [number, number, number, number] };
  /** Clip to play by name; `time` pins the clip time (seconds) instead of free-running. */
  clip?: { name: string; speed?: number; time?: number } | null;
  /** Round-scoped hide for this viewer (a chest you already opened, a collected pickup). */
  hidden?: boolean;
}

/** Receives `player.input` frames at the simulation rate with increasing `seq`. */
export interface InputSink {
  /** Fixed simulation step in seconds (e.g. 1/30). */
  readonly stepSeconds: number;
  send(frame: PlayerInput): void;
}

// ---------------------------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------------------------

export type EditResult =
  | { ok: true; revision: number; operationId: string; label: string }
  | { ok: false; kind: "invalid" | "conflict" | "unavailable" | "nothing"; message: string; detail?: unknown };

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

/** Where direct-manipulation proposals go. Always include `before` values in set/move changes. */
export interface EditSink {
  context(): { worldId: string; branchId: string; baseRevision: number; userId: string };
  propose(proposal: ClientProposal): Promise<EditResult>;
  undo(): Promise<EditResult>;
  redo(): Promise<EditResult>;
  undoState(): UndoState;
  subscribeUndo(listener: (state: UndoState) => void): Unsubscribe;
  /** Live permission (a shared world's role can change mid-session). Absent = always. */
  canEdit?(): boolean;
  /** A direct-manipulation drag of `ids` started (shared worlds take a short soft lock). */
  beginDrag?(ids: readonly string[]): void;
  /** The drag ended (committed or cancelled). */
  endDrag?(): void;
}

// ---------------------------------------------------------------------------------------------
// Meshes
// ---------------------------------------------------------------------------------------------

/** Finish of a mesh part (10.5). */
export type Finish = "matte" | "shiny" | "glowing";

/**
 * One drawable part. Vertex colours are an RGBA8 multiplier (facet shading, baked AO); the part's
 * `slot` selects which material colour tints it, so recolouring never needs new geometry.
 */
export interface MeshPart {
  name: string;
  positions: Float32Array;
  /** Per-vertex normals; omit for flat shading from face normals (positions must be unindexed). */
  normals?: Float32Array;
  /** RGBA 0..255 per vertex. */
  colors?: Uint8Array;
  indices?: Uint16Array | Uint32Array;
  /** `baseColour` or a material colour slot such as `roofColour`. Unset slots fall back to baseColour. */
  slot: string;
  /** When true the vertex colour is used as-is (slot colour ignored). */
  vertexColourOnly?: boolean;
  finish?: Finish;
  /** Slot colour to use when the entity's material does not set `slot` (procgen material default). */
  defaultColour?: string;
  /** Part opacity (water, glass); multiplied with the entity opacity. */
  opacity?: number;
  /** Colour space of `colors` (default "srgb": decoded to linear on the GPU). */
  colourSpace?: "srgb" | "linear";
}

export interface MeshData {
  parts: MeshPart[];
  /** Local bounds of all parts. */
  bounds: { min: Vec3; max: Vec3 };
}

export interface MeshRequest {
  /** Entity (or instance-batch entity) the mesh is for; lets a provider find context-built assets. */
  entityId?: string;
  entityType: EntityType;
  name: string;
  assets: Assets;
  bounds: AABB;
  material: Material;
  tags: readonly string[];
  /**
   * The instanced renderer asks for the prototype mesh of an instancing batch. Without it, an entity
   * carrying `assets.instancing` draws nothing itself (its instances are drawn by InstanceView).
   */
  instancePrototype?: boolean;
}

/** Procedural clips of an asset, evaluated on the client (procgen `AnimationClip` shape). */
export interface AnimationSet {
  /** Clips by name; tracks address part keys. */
  clips: readonly AnimationClipData[];
  /** Rest pose (local TRS) per part key. */
  rest: Readonly<Record<string, { translation: Vec3; rotation: [number, number, number, number]; scale: Vec3 }>>;
  /** Part key → entity id. */
  partIds: Readonly<Record<string, string>>;
  /** Clip that plays when nothing else is asked for (looping idle, sails, bob), if any. */
  defaultClip: string | null;
}

export interface AnimationClipData {
  name: string;
  duration: number;
  loop: boolean;
  tracks: readonly unknown[];
}

export type ResolvedMesh =
  /**
   * Typed-array mesh. `lods` are lower levels of detail ([LOD1, LOD2, ...]) switched by camera
   * distance; `animations` is set on the asset root and drives its part entities.
   */
  | { kind: "mesh"; cacheKey: string; data: MeshData; lods?: readonly { cacheKey: string; data: MeshData }[]; animations?: AnimationSet }
  /**
   * Binary glTF; COLOR_0 is honoured. `fitToBounds` scales the model into the request bounds.
   * `colourSpace` says how COLOR_0 is stored: "linear" (glTF spec, procgen GLB writer; the GLB's own
   * baseColorFactor is kept) or "srgb" (legacy placeholder bytes; recoloured from the entity slot).
   */
  | {
      kind: "glb";
      cacheKey: string;
      bytes: ArrayBuffer;
      fitToBounds?: boolean;
      colourSpace?: "linear" | "srgb";
      /**
       * Procgen part tree GLBs (one GLB per prefab, nodes named by part key): `node` = draw only this
       * node's own mesh (a part entity; its child parts are entities of their own). `tree` = this is
       * the root of such a GLB: nodes that part entities draw themselves are hidden from it.
       */
      node?: string;
      tree?: boolean;
    }
  /** Nothing to draw for this entity (a group root, or an instancing batch drawn by InstanceView). */
  | { kind: "none"; cacheKey: string; animations?: AnimationSet };

export interface MeshProvider {
  /** Stable key so identical requests share GPU meshes. */
  keyFor(request: MeshRequest): string;
  resolve(request: MeshRequest): Promise<ResolvedMesh>;
  /** Called when the renderer drops its last GPU copy of `cacheKey` (lets the provider free CPU data). */
  release?(cacheKey: string): void;
  /**
   * The request names model bytes that are still downloading (a re-theme swapped `assets.model`).
   * The renderer keeps the entity's current visual until they arrive instead of showing a stand-in.
   */
  pending?(request: MeshRequest): boolean;
}
