/**
 * PhysicsWorld: the authoritative static/kinematic collision world (Rapier 0.21) built from the
 * protocol world state, plus the scene queries the room, the client and agent tools need.
 *
 * - Characters are NOT rigid bodies here. Their movement is a pure function (`stepCharacter`) that
 *   drives Rapier's KinematicCharacterController with a scratch capsule; the world only holds
 *   terrain, entity colliders, kinematic movers and ice. That keeps prediction replayable.
 * - Collision groups: world geometry is membership 1; scratch capsules are membership 2 with an
 *   empty filter, so no query or contact ever sees them. Every query passes {@link QUERY_GROUPS}.
 * - Adding / reshaping colliders only becomes visible to queries after a broad-phase update, so
 *   structural edits mark the world dirty and the next query or step runs `world.step()` first
 *   (there are no dynamic bodies, so an extra step has no side effects).
 */
import type * as R from "@dimforge/rapier3d-compat";
import { type Entity, type Environment, type WorldState, isPendingEntity, lakeFrozenOverride, worldTransform } from "@buildparty/protocol";
import { type Heightfield, type WaterBody, buildTerrain, heightAt, isInsideTerrain, surfaceAt as terrainSurfaceAt } from "../terrain.js";
import { type V3, DEG2RAD, dcos, dsin, qrot } from "./dmath.js";
import { type Rapier, getRapier, initPhysics } from "./rapier.js";
import {
  type CharacterParams,
  type PhysicsSurface,
  DEFAULT_CHARACTER_PARAMS,
  DEFAULT_TIMESTEP,
  ICE_FRICTION,
  ICE_FRICTION_THRESHOLD,
  KCC_OFFSET,
  KILL_PLANE_MARGIN,
  SAFE_SEARCH_MAX_SAMPLES,
  SAFE_SEARCH_RADIUS,
  SAFE_SEARCH_STEP,
  SURFACE_FRICTION,
} from "./tuning.js";

export type Q4 = [number, number, number, number];
export interface Pose {
  position: V3;
  rotation: Q4;
}
/** Minimal transform input (protocol `TransformLike` fits). */
export interface TransformInput {
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
  readonly scale?: readonly [number, number, number];
}

/** Triangle mesh for `meshProxy` collision, in the entity's local (unscaled) space. */
export interface MeshData {
  vertices: Float32Array;
  indices: Uint32Array;
}
/** Height grid for `heightfieldPatch` collision: `resolution`² samples, index = j * resolution + i (i along x). */
export interface HeightPatchData {
  heights: Float32Array;
  resolution: number;
}

export interface PhysicsWorldOptions {
  /** Fixed step in seconds (default 1/30). */
  timestep?: number;
  /** Resolve a `meshProxy` content hash to triangles; null = not loaded yet (a bounds box is used meanwhile). */
  resolveMesh?: (hash: string) => MeshData | null;
  /** Resolve a `heightfieldPatch` content hash to a height grid; null = not loaded yet. */
  resolveHeightPatch?: (hash: string) => HeightPatchData | null;
  /** Pending / ghost entities get no collider. Default: protocol `isPendingEntity` (`pending: true` or a `ghost` / `pending` tag). */
  isGhost?: (e: Entity) => boolean;
  /** Entity types that never collide (default: group, light, marker, spawn). */
  nonCollidingTypes?: readonly string[];
}

/** Pseudo ids returned by queries for non-entity geometry. */
export const TERRAIN_ID = "@terrain";
export const LAKE_ICE_ID = "@ice:lake";
export const SEA_ICE_ID = "@ice:sea";

const GROUP_WORLD = (0x0001 << 16) | 0xffff;
const GROUP_SCRATCH = (0x0002 << 16) | 0x0000;
/** Interaction groups every query uses: sees world geometry, never scratch capsules. */
export const QUERY_GROUPS = (0xffff << 16) | 0x0001;
const FLAG_EXCLUDE_SENSORS = 8;
const FLAG_EXCLUDE_SOLIDS = 16;

interface OwnerInfo {
  id: string;
  kind: "terrain" | "entity" | "ice";
  sensor: boolean;
  friction: number;
  /** Fixed surface for ice / entity; null = classify terrain at the point. */
  surface: PhysicsSurface | null;
}

interface EntityRecord {
  id: string;
  collider: R.Collider;
  sig: string;
  shapeKey: string;
  kinematic: boolean;
  pose: Pose;
  prevPose: Pose;
  /** Collider offset from the entity origin (scaled, entity-local). */
  offset: V3;
  target: Pose | null;
  pending: boolean;
  sensor: boolean;
  /** Pose from the authored world state (what {@link PhysicsWorld.releaseKinematic} returns to). */
  authored: Pose;
  /** Gameplay drives this collider: authored-state syncs update `authored` but never the live pose. */
  driven: boolean;
  /** Created by gameplay (not in the authored world state): {@link PhysicsWorld.syncFromWorldState} never removes it. */
  runtime: boolean;
}

/**
 * Transient environment layered over the authored one (round effects such as "freeze the lake"
 * or "make it snow"): fields present here win over the authored environment until cleared.
 */
export interface EnvironmentOverlay {
  weather?: Environment["weather"];
  waterLevel?: number;
  lakeFrozen?: boolean | "auto";
}

export interface RaycastHit {
  /** Entity id, {@link TERRAIN_ID} or an ice id. */
  id: string;
  kind: "terrain" | "entity" | "ice";
  point: V3;
  normal: V3;
  distance: number;
}

export type QueryShape =
  | { kind: "sphere"; radius: number }
  | { kind: "box"; halfExtents: readonly [number, number, number] }
  | { kind: "capsule"; radius: number; halfHeight: number };

export interface QueryOptions {
  /** Include trigger (sensor) colliders. Default false. */
  includeTriggers?: boolean;
  /** Only trigger colliders. */
  onlyTriggers?: boolean;
  /** Include terrain / ice pseudo ids in overlap results. Default false. */
  includeStatic?: boolean;
  excludeIds?: readonly string[];
}

export interface SurfaceInfo {
  surface: PhysicsSurface;
  friction: number;
  /** Entity / pseudo id of the ground, null when nothing is below within range. */
  groundId: string | null;
  groundY: number | null;
  normal: V3 | null;
  /** Unfrozen water surface height at (x, z) or null. */
  waterLevel: number | null;
  frozen: boolean;
}

export interface GroundProbe {
  id: string;
  kind: "terrain" | "entity" | "ice";
  normal: V3;
  /** Gap between the capsule bottom and the ground. */
  distance: number;
  /**
   * Signed gap: negative when the feet have sunk below the ground surface (by up to ~6 cm; deeper
   * sinks start the probe inside the ground and read as `-Infinity`).
   */
  signedDistance?: number;
  point: V3;
  friction: number;
  surface: PhysicsSurface;
  kinematic: boolean;
}

export interface SyncResult {
  added: string[];
  updated: string[];
  moved: string[];
  removed: string[];
  terrainRebuilt: boolean;
  thawed: boolean;
  /** Registered characters relocated or pushed out after geometry changes. */
  relocated: string[];
}

export interface CapsuleSize {
  radius: number;
  halfHeight: number;
}

/** Registered character (used by the convenience registry helpers). */
export interface RegisteredCharacter<S extends { position: V3; velocity: V3; teleports: number } = { position: V3; velocity: V3; teleports: number }> {
  state: S;
  params: CharacterParams;
}

const IDENTITY_Q: Q4 = [0, 0, 0, 1];

function defaultGhost(e: Entity): boolean {
  return isPendingEntity(e);
}

function poseOf(t: TransformInput): Pose {
  return { position: [t.position[0], t.position[1], t.position[2]], rotation: [t.rotation[0], t.rotation[1], t.rotation[2], t.rotation[3]] };
}

export class PhysicsWorld {
  readonly R: Rapier;
  readonly world: R.World;
  readonly timestep: number;
  /** Number of completed {@link step} calls. */
  tick = 0;

  private readonly opts: PhysicsWorldOptions;
  private readonly owners = new Map<number, OwnerInfo>();
  private readonly records = new Map<string, EntityRecord>();
  private readonly kcc: R.KinematicCharacterController;
  private readonly scratch = new Map<string, R.Collider>();
  private dirty = true;

  private hf: Heightfield | null = null;
  private terrainCollider: R.Collider | null = null;
  private terrainKey = "";
  private terrainMin = 0;
  private lake: WaterBody | null = null;
  private seaLevel = 0;
  private envKey = "";
  private weather: Environment["weather"] | undefined;
  private frozenOverride: boolean | null = null;
  private frozen = false;
  private iceColliders: R.Collider[] = [];
  private spawn: V3 = [0, 0, 0];
  /** Last authored environment seen by {@link syncFromWorldState} and the transient overlay on top. */
  private authoredEnv: Pick<Environment, "waterLevel" | "weather" | "lakeFrozen"> | null = null;
  private overlay: EnvironmentOverlay | null = null;
  private readonly suppressed = new Set<string>();

  /** Optional character registry (room convenience; the step function does not need it). */
  readonly characters = new Map<string, RegisteredCharacter>();

  /** Create after loading the WASM (`await initPhysics()` is done for you). */
  static async create(opts: PhysicsWorldOptions = {}): Promise<PhysicsWorld> {
    await initPhysics();
    return new PhysicsWorld(opts);
  }

  /** Requires {@link initPhysics} to have completed. */
  constructor(opts: PhysicsWorldOptions = {}) {
    this.R = getRapier();
    this.opts = opts;
    this.timestep = opts.timestep ?? DEFAULT_TIMESTEP;
    this.world = new this.R.World({ x: 0, y: 0, z: 0 });
    this.world.timestep = this.timestep;
    this.kcc = this.world.createCharacterController(KCC_OFFSET);
    this.kcc.setUp({ x: 0, y: 1, z: 0 });
    this.kcc.setSlideEnabled(true);
    this.kcc.setApplyImpulsesToDynamicBodies(false);
  }

  /** Free the WASM memory. The instance is unusable afterwards. */
  dispose(): void {
    this.world.free();
  }

  // -------------------------------------------------------------------------------------------
  // Terrain, water, environment
  // -------------------------------------------------------------------------------------------

  /** The current terrain heightfield (null before {@link setTerrain}). */
  get terrain(): Heightfield | null {
    return this.hf;
  }
  get lakeBody(): WaterBody | null {
    return this.lake;
  }
  get isFrozen(): boolean {
    return this.frozen;
  }
  /** Feet below this height respawn. */
  get killPlaneY(): number {
    return this.terrainMin - KILL_PLANE_MARGIN;
  }
  get spawnPoint(): V3 {
    return [this.spawn[0], this.spawn[1], this.spawn[2]];
  }
  setSpawnPoint(p: readonly [number, number, number]): void {
    this.spawn = [p[0], p[1], p[2]];
  }

  /**
   * Build or rebuild (in place: same collider handle when the grid size is unchanged) the terrain
   * heightfield collider. `lake` is the inland water body (from terrain landmarks).
   */
  setTerrain(hf: Heightfield, lake: WaterBody | null = null): void {
    const R = this.R;
    const n = hf.resolution;
    // Rapier: heights[ix * (ncols + 1) + iz] (consecutive entries along Z); ours: heights[j * n + i].
    const hs = new Float32Array(n * n);
    let min = Infinity;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const h = hf.heights[j * n + i] as number;
        hs[i * n + j] = h;
        if (h < min) min = h;
      }
    }
    const scale = { x: hf.size, y: 1, z: hf.size };
    const prev = this.hf;
    if (this.terrainCollider && prev && prev.resolution === n && prev.size === hf.size) {
      this.terrainCollider.setShape(new R.Heightfield(n - 1, n - 1, hs, scale, R.HeightFieldFlags.FIX_INTERNAL_EDGES));
    } else {
      if (this.terrainCollider) {
        this.owners.delete(this.terrainCollider.handle);
        this.world.removeCollider(this.terrainCollider, false);
      }
      const desc = R.ColliderDesc.heightfield(n - 1, n - 1, hs, scale, R.HeightFieldFlags.FIX_INTERNAL_EDGES).setCollisionGroups(GROUP_WORLD).setFriction(SURFACE_FRICTION.grass);
      this.terrainCollider = this.world.createCollider(desc);
      this.owners.set(this.terrainCollider.handle, { id: TERRAIN_ID, kind: "terrain", sensor: false, friction: SURFACE_FRICTION.grass, surface: null });
    }
    this.hf = hf;
    this.terrainMin = min;
    this.lake = lake;
    if (this.envKey === "") this.seaLevel = hf.seaLevel;
    this.dirty = true;
    this.rebuildIce();
  }

  /**
   * Apply environment: water level and lake ice. Frozen = weather snow at intensity >= 0.5 (the same
   * rule as `surfaceAt`) unless `frozenOverride` is set. Thawing relocates registered characters
   * that would end up in deep water or inside geometry.
   */
  setEnvironment(env: Pick<Environment, "waterLevel" | "weather">, frozenOverride?: boolean | null): { froze: boolean; thawed: boolean; relocated: string[] } {
    if (frozenOverride !== undefined) this.frozenOverride = frozenOverride;
    return this.applyEnvironment(env);
  }

  /**
   * Apply an authored environment (incl. its `lakeFrozen` setting) with the transient
   * {@link EnvironmentOverlay} on top. {@link syncFromWorldState} calls this; rooms do not need a
   * separate `setFrozen` call any more.
   */
  setAuthoredEnvironment(env: Pick<Environment, "waterLevel" | "weather" | "lakeFrozen">): { froze: boolean; thawed: boolean; relocated: string[] } {
    this.authoredEnv = { waterLevel: env.waterLevel, weather: env.weather, ...(env.lakeFrozen !== undefined ? { lakeFrozen: env.lakeFrozen } : {}) };
    return this.applyLayeredEnvironment();
  }

  /**
   * Set (or clear with null) the transient overlay: round effects that change the weather, water
   * level or lake ice without touching the authored world. Thawing relocates registered characters.
   */
  setEnvironmentOverlay(overlay: EnvironmentOverlay | null): { froze: boolean; thawed: boolean; relocated: string[] } {
    this.overlay = overlay && Object.keys(overlay).length > 0 ? { ...overlay } : null;
    return this.applyLayeredEnvironment();
  }

  get environmentOverlay(): EnvironmentOverlay | null {
    return this.overlay ? { ...this.overlay } : null;
  }

  /** The environment in effect (authored + overlay). */
  get effectiveEnvironment(): { waterLevel: number; weather: Environment["weather"]; lakeFrozen: boolean | "auto" } {
    const a = this.authoredEnv ?? { waterLevel: this.seaLevel, weather: this.weather ?? { kind: "clear" as const, intensity: 0 } };
    const o = this.overlay ?? {};
    return {
      waterLevel: o.waterLevel ?? a.waterLevel,
      weather: o.weather ?? a.weather,
      lakeFrozen: o.lakeFrozen ?? ("lakeFrozen" in a && a.lakeFrozen !== undefined ? a.lakeFrozen : "auto"),
    };
  }

  private applyLayeredEnvironment(): { froze: boolean; thawed: boolean; relocated: string[] } {
    const eff = this.effectiveEnvironment;
    this.frozenOverride = lakeFrozenOverride({ lakeFrozen: eff.lakeFrozen });
    return this.applyEnvironment({ waterLevel: eff.waterLevel, weather: eff.weather });
  }

  private applyEnvironment(env: Pick<Environment, "waterLevel" | "weather">): { froze: boolean; thawed: boolean; relocated: string[] } {
    const key = `${env.waterLevel}|${env.weather.kind}|${env.weather.intensity}|${this.frozenOverride}`;
    this.weather = env.weather;
    if (key === this.envKey) return { froze: false, thawed: false, relocated: [] };
    this.envKey = key;
    const wasFrozen = this.frozen;
    this.seaLevel = env.waterLevel;
    this.frozen = this.frozenOverride ?? (env.weather.kind === "snow" && env.weather.intensity >= 0.5);
    this.rebuildIce();
    const thawed = wasFrozen && !this.frozen;
    const relocated = thawed ? this.relocateUnsafeCharacters() : [];
    return { froze: !wasFrozen && this.frozen, thawed, relocated };
  }

  /** Force the lake/sea frozen (true), thawed (false) or back to the weather rule (null). */
  setFrozen(frozen: boolean | null): { froze: boolean; thawed: boolean; relocated: string[] } {
    return this.setEnvironment({ waterLevel: this.seaLevel, weather: this.weather ?? { kind: "clear", intensity: 0 } }, frozen);
  }

  private rebuildIce(): void {
    for (const c of this.iceColliders) {
      this.owners.delete(c.handle);
      this.world.removeCollider(c, false);
    }
    this.iceColliders = [];
    if (!this.frozen || !this.hf) return;
    const R = this.R;
    const T = 0.25;
    const mk = (desc: R.ColliderDesc, id: string) => {
      const c = this.world.createCollider(desc.setCollisionGroups(GROUP_WORLD).setFriction(ICE_FRICTION));
      this.owners.set(c.handle, { id, kind: "ice", sensor: false, friction: ICE_FRICTION, surface: "ice" });
      this.iceColliders.push(c);
    };
    if (this.lake) {
      // One axis-aligned cuboid whose single flat top face sits at the lake level and covers the
      // lake disc (radius * 1.05). Box-vs-capsule contacts are exact, so there are no internal
      // edges or vertices to catch on: the earlier 48-gon convex hull (and a cylinder before it)
      // produced spurious blocking contacts that stopped sliding characters dead mid-lake. The
      // square's corners reach ~1.48 * radius from the centre; on generated islands those corners
      // lie inside the raised bank (terrain above the ice top), so the slab only shows where the
      // lake is. Characters keep sliding with the KCC retry in {@link moveCapsule}.
      const rad = this.lake.radius * 1.05;
      mk(R.ColliderDesc.cuboid(rad, T, rad).setTranslation(this.lake.centre[0], this.lake.level - T, this.lake.centre[1]), LAKE_ICE_ID);
    }
    const half = this.hf.size / 2 + 50;
    mk(R.ColliderDesc.cuboid(half, T, half).setTranslation(0, this.seaLevel - T, 0), SEA_ICE_ID);
    this.dirty = true;
  }

  /** Water surface height at (x, z) when there is water there (frozen or not), else null. */
  waterLevelAt(x: number, z: number): { level: number; frozen: boolean } | null {
    if (!this.hf) return null;
    const g = heightAt(this.hf, x, z);
    let level: number | null = g < this.seaLevel ? this.seaLevel : null;
    const lk = this.lake;
    if (lk) {
      const dx = x - lk.centre[0];
      const dz = z - lk.centre[1];
      if (dx * dx + dz * dz <= lk.radius * lk.radius && g < lk.level) level = level === null ? lk.level : Math.max(level, lk.level);
    }
    return level === null ? null : { level, frozen: this.frozen };
  }

  /** Unfrozen water surface height at (x, z) (swimmable), else null. */
  liquidLevelAt(x: number, z: number): number | null {
    const w = this.waterLevelAt(x, z);
    return w && !w.frozen ? w.level : null;
  }

  private surfaceEnv() {
    return {
      waterLevel: this.seaLevel,
      ...(this.weather ? { weather: this.weather } : {}),
      ...(this.lake ? { waterBodies: [this.lake] } : {}),
    };
  }

  /** Terrain surface classification at (x, z) (paint, slope, sand, snow...). */
  terrainSurfaceAt(x: number, z: number): PhysicsSurface {
    if (!this.hf) return "solid";
    return terrainSurfaceAt(this.hf, x, z, this.surfaceEnv());
  }

  // -------------------------------------------------------------------------------------------
  // Entities
  // -------------------------------------------------------------------------------------------

  private collides(e: Entity): boolean {
    if ((this.opts.isGhost ?? defaultGhost)(e)) return false;
    if ((this.opts.nonCollidingTypes ?? ["group", "light", "marker", "spawn"]).includes(e.type)) return false;
    return e.collision.shape.kind !== "none";
  }

  private ownerOf(id: string): OwnerInfo | null {
    const r = this.records.get(id);
    if (r) return this.owners.get(r.collider.handle) ?? null;
    for (const c of this.iceColliders) {
      const o = this.owners.get(c.handle);
      if (o && o.id === id) return o;
    }
    return null;
  }

  hasEntity(id: string): boolean {
    return this.records.has(id);
  }
  /** Ids of entities that currently have a collider, sorted. */
  entityIds(): string[] {
    return [...this.records.keys()].sort();
  }
  isKinematic(id: string): boolean {
    return this.records.get(id)?.kinematic ?? false;
  }
  /** Current pose of an entity's collider frame (entity world position / rotation). */
  getEntityPose(id: string): Pose | null {
    const r = this.records.get(id);
    return r ? r.pose : null;
  }

  /**
   * Create or update the collider of `entity` at its WORLD transform. Only the pose is updated when
   * the collision description is unchanged; otherwise the collider is rebuilt. Ghost / pending /
   * non-colliding entities are removed. Kinematic records receive the pose as their next target.
   */
  upsertEntity(entity: Entity, wt: TransformInput, opts: { kinematic?: boolean; sig?: string; runtime?: boolean } = {}): "added" | "updated" | "moved" | "removed" | "unchanged" {
    if (!this.collides(entity)) return this.removeEntity(entity.id) ? "removed" : "unchanged";
    const scale: V3 = wt.scale ? [Math.abs(wt.scale[0]), Math.abs(wt.scale[1]), Math.abs(wt.scale[2])] : [1, 1, 1];
    const shapeKey = JSON.stringify([entity.collision, entity.bounds, scale]);
    const existing = this.records.get(entity.id);
    const kinematic = (opts.kinematic ?? existing?.kinematic ?? false) || (existing?.driven ?? false);
    const pose = poseOf(wt);
    if (existing && existing.shapeKey === shapeKey && existing.kinematic === kinematic && !existing.pending) {
      existing.sig = opts.sig ?? existing.sig;
      existing.authored = pose;
      if (existing.driven) {
        // Gameplay owns the live pose; the authored pose is only remembered for release / reset.
      } else if (kinematic) {
        existing.target = pose;
      } else {
        existing.pose = pose;
        existing.prevPose = pose;
        const off = qrot(pose.rotation, existing.offset);
        existing.collider.setTranslation({ x: pose.position[0] + off[0], y: pose.position[1] + off[1], z: pose.position[2] + off[2] });
        existing.collider.setRotation(q(pose.rotation));
        this.dirty = true;
      }
      return "moved";
    }
    // A driven collider whose shape changed is rebuilt where gameplay currently holds it.
    const live = existing?.driven ? existing.pose : pose;
    const built = this.buildCollider(entity, scale, live);
    if (!built) return this.removeEntity(entity.id) ? "removed" : "unchanged";
    if (existing) this.dropRecord(existing);
    this.records.set(entity.id, {
      ...built,
      id: entity.id,
      sig: opts.sig ?? "",
      shapeKey,
      kinematic,
      pose: live,
      prevPose: live,
      target: null,
      authored: pose,
      driven: existing?.driven ?? false,
      runtime: opts.runtime ?? existing?.runtime ?? false,
    });
    if (this.suppressed.has(entity.id)) built.collider.setEnabled(false);
    this.dirty = true;
    return existing ? "updated" : "added";
  }

  /**
   * Switch an entity's collider off (or back on) without forgetting it: round-scoped removal
   * (a collected chest, a hidden wall) never deletes the authored entity, and authored-state syncs
   * keep the suppression. Works before the collider exists (applied when it is built).
   */
  setSuppressed(id: string, suppressed: boolean): void {
    if (suppressed) this.suppressed.add(id);
    else this.suppressed.delete(id);
    const r = this.records.get(id);
    if (r) {
      r.collider.setEnabled(!suppressed);
      this.dirty = true;
    }
  }
  isSuppressed(id: string): boolean {
    return this.suppressed.has(id);
  }
  /** Re-enable every suppressed collider (round reset). */
  clearSuppressed(): void {
    for (const id of [...this.suppressed]) this.setSuppressed(id, false);
  }

  /** Remove an entity's collider. Returns false when it had none. */
  removeEntity(id: string): boolean {
    const r = this.records.get(id);
    if (!r) return false;
    this.dropRecord(r);
    this.records.delete(id);
    this.dirty = true;
    return true;
  }

  private dropRecord(r: EntityRecord): void {
    this.owners.delete(r.collider.handle);
    this.world.removeCollider(r.collider, false);
  }

  private buildCollider(
    e: Entity,
    s: V3,
    pose: Pose,
  ): { collider: R.Collider; offset: V3; pending: boolean; sensor: boolean } | null {
    const R = this.R;
    const shape = e.collision.shape;
    const b = e.bounds;
    const bc: V3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const bh: V3 = [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
    const boxDesc = (he: readonly number[]) =>
      R.ColliderDesc.cuboid(Math.max(0.005, (he[0] as number) * s[0]), Math.max(0.005, (he[1] as number) * s[1]), Math.max(0.005, (he[2] as number) * s[2]));
    let desc: R.ColliderDesc | null = null;
    let centre: readonly number[] = bc;
    let pending = false;
    switch (shape.kind) {
      case "none":
        return null;
      case "box":
        desc = boxDesc(shape.halfExtents ?? bh);
        centre = shape.centre ?? bc;
        break;
      case "cylinder":
        desc = R.ColliderDesc.cylinder(Math.max(0.005, (shape.height / 2) * s[1]), shape.radius * Math.max(s[0], s[2]));
        centre = shape.centre ?? bc;
        break;
      case "capsule": {
        const r = shape.radius * Math.max(s[0], s[2]);
        desc = R.ColliderDesc.capsule(Math.max(0.001, (shape.height / 2) * s[1] - r), r);
        centre = shape.centre ?? bc;
        break;
      }
      case "sphere":
        desc = R.ColliderDesc.ball(shape.radius * Math.max(s[0], s[1], s[2]));
        centre = shape.centre ?? bc;
        break;
      case "heightfieldPatch": {
        const data = this.opts.resolveHeightPatch?.(shape.heights) ?? null;
        if (data && data.resolution >= 2 && data.heights.length === data.resolution * data.resolution) {
          const n = data.resolution;
          const hs = new Float32Array(n * n);
          for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) hs[i * n + j] = data.heights[j * n + i] as number;
          desc = R.ColliderDesc.heightfield(n - 1, n - 1, hs, { x: shape.size[0] * s[0], y: s[1], z: shape.size[1] * s[2] }, R.HeightFieldFlags.FIX_INTERNAL_EDGES);
          centre = [0, 0, 0];
        } else {
          desc = boxDesc(bh);
          pending = true;
        }
        break;
      }
      case "meshProxy": {
        const data = this.opts.resolveMesh?.(shape.mesh) ?? null;
        if (data && data.indices.length >= 3) {
          const v = new Float32Array(data.vertices.length);
          for (let k = 0; k < v.length; k++) v[k] = (data.vertices[k] as number) * (s[k % 3] as number);
          desc = R.ColliderDesc.trimesh(v, new Uint32Array(data.indices), R.TriMeshFlags.FIX_INTERNAL_EDGES);
          centre = [0, 0, 0];
        } else if (e.tags.includes("decor")) {
          // A decoration layer's trunks / boulders span the whole map: never a stand-in box while
          // the mesh loads (it would swallow everyone standing anywhere in the layer).
          desc = R.ColliderDesc.ball(0.001).setTranslation(0, -1e4, 0);
          centre = [0, -1e4, 0];
          pending = true;
        } else {
          desc = boxDesc(bh);
          pending = true;
        }
        break;
      }
    }
    if (!desc) return null;
    const sensor = e.collision.mode === "trigger";
    const offset: V3 = [(centre[0] as number) * s[0], (centre[1] as number) * s[1], (centre[2] as number) * s[2]];
    desc.setCollisionGroups(GROUP_WORLD).setFriction(e.collision.friction).setSensor(sensor);
    if (sensor) desc.setActiveCollisionTypes(this.R.ActiveCollisionTypes.ALL);
    // Moving ("kinematic") colliders are body-less too and are re-posed explicitly in step():
    // Rapier's KCC applies kinematic-body velocities by itself, which is not replayable.
    const off = qrot(pose.rotation, offset);
    desc.setTranslation(pose.position[0] + off[0], pose.position[1] + off[1], pose.position[2] + off[2]).setRotation(q(pose.rotation));
    const collider = this.world.createCollider(desc);
    const friction = e.collision.friction;
    this.owners.set(collider.handle, {
      id: e.id,
      kind: "entity",
      sensor,
      friction,
      surface: friction <= ICE_FRICTION_THRESHOLD ? "ice" : "solid",
    });
    return { collider, offset, pending, sensor };
  }

  /**
   * Move a collider kinematically (drawbridge, moving platform). The first call marks the collider
   * as a mover. The pose is reached at the next {@link step}; characters standing
   * on it are carried and blocked by it.
   */
  setKinematicTarget(id: string, t: TransformInput): boolean {
    const r = this.records.get(id);
    if (!r) return false;
    r.kinematic = true;
    r.driven = true;
    r.target = poseOf(t);
    return true;
  }

  /**
   * Stop driving a collider: it returns to its authored pose at the next {@link step} (and stays a
   * mover only when the entity is authored `collision.kinematic`).
   */
  releaseKinematic(id: string, opts: { keepKinematic?: boolean } = {}): boolean {
    const r = this.records.get(id);
    if (!r || !r.driven) return false;
    r.driven = false;
    r.target = r.authored;
    if (opts.keepKinematic === false) r.kinematic = false;
    return true;
  }

  /** Is gameplay currently driving this collider (via {@link setKinematicTarget})? */
  isDriven(id: string): boolean {
    return this.records.get(id)?.driven ?? false;
  }

  /** Pose of the entity in the authored world state (null when it has no collider). */
  getAuthoredPose(id: string): Pose | null {
    const r = this.records.get(id);
    return r ? r.authored : null;
  }

  /** Pose at the previous step (for interpolation / velocity of movers). */
  getPreviousPose(id: string): Pose | null {
    const r = this.records.get(id);
    return r ? r.prevPose : null;
  }

  /**
   * Diff the protocol world state into the physics world: terrain (rebuilt only when the descriptor
   * or edit list changed), environment (water level / ice) and entity colliders (rebuilt only when
   * the entity `version` or an ancestor's transform version changed; pose-only changes move the
   * existing collider). Registered characters near changes are pushed out of new geometry.
   */
  syncFromWorldState(state: WorldState): SyncResult {
    const res: SyncResult = { added: [], updated: [], moved: [], removed: [], terrainRebuilt: false, thawed: false, relocated: [] };
    const tKey = JSON.stringify(state.terrain.descriptor) + "|" + state.terrain.edits.map((e) => `${e.editId}:${e.seq}`).join(",");
    if (tKey !== this.terrainKey) {
      const g = buildTerrain(state.terrain.descriptor, state.terrain.edits);
      const lm = g.landmarks;
      const lake = lm.lakeCentre && lm.lakeSurface !== null && lm.lakeRadius !== null ? { centre: [lm.lakeCentre[0], lm.lakeCentre[2]] as [number, number], radius: lm.lakeRadius, level: lm.lakeSurface } : null;
      this.setTerrain(g.heightfield, lake);
      this.spawn = [lm.spawn[0], lm.spawn[1], lm.spawn[2]];
      this.terrainKey = tKey;
      res.terrainRebuilt = true;
    }
    // A rules spawn point (first existing `spawn` entity) overrides the terrain landmark.
    const sp = state.rules.spawnPoints.find((id) => state.entities[id] !== undefined);
    if (sp !== undefined) {
      const p = worldTransform(state, sp).position;
      this.spawn = [p[0], p[1], p[2]];
    }
    // Authored environment incl. `lakeFrozen` (true / false / "auto"), with any transient overlay on top.
    const env = this.setAuthoredEnvironment(state.environment);
    res.thawed = env.thawed;
    res.relocated.push(...env.relocated);

    const ids = Object.keys(state.entities).sort();
    const seen = new Set<string>();
    for (const id of ids) {
      const e = state.entities[id] as Entity;
      if (!this.collides(e)) {
        if (this.removeEntity(id)) res.removed.push(id);
        continue;
      }
      seen.add(id);
      let sig = `${e.version}`;
      let cur = e.parent;
      for (let guard = 0; cur !== null && guard < 64; guard++) {
        const p = state.entities[cur];
        if (!p) break;
        sig += `|${cur}:${p.fieldVersions.transform}`;
        cur = p.parent;
      }
      const rec = this.records.get(id);
      if (rec && rec.sig === sig && !rec.pending) continue;
      // `collision.kinematic` entities are movers from the start (characters ride them).
      const r = this.upsertEntity(e, worldTransform(state, id), { sig, kinematic: e.collision.kinematic === true });
      if (r === "added") res.added.push(id);
      else if (r === "updated") res.updated.push(id);
      else if (r === "moved") res.moved.push(id);
      else if (r === "removed") res.removed.push(id);
    }
    for (const id of [...this.records.keys()].sort()) {
      if (!seen.has(id) && !this.records.get(id)?.runtime) {
        this.removeEntity(id);
        res.removed.push(id);
      }
    }
    if (res.added.length || res.updated.length || res.moved.length || res.removed.length || res.terrainRebuilt) {
      for (const id of this.resolveAllPenetrations()) if (!res.relocated.includes(id)) res.relocated.push(id);
    }
    return res;
  }

  // -------------------------------------------------------------------------------------------
  // Stepping
  // -------------------------------------------------------------------------------------------

  /** Make pending structural changes visible to queries (runs a side-effect-free broad-phase step). */
  flush(): void {
    if (!this.dirty) return;
    this.world.step();
    this.dirty = false;
  }

  /** Advance one fixed step: move kinematic colliders to their targets. Call before stepping characters. */
  step(): void {
    for (const id of [...this.records.keys()].sort()) {
      const r = this.records.get(id) as EntityRecord;
      if (!r.kinematic) continue;
      r.prevPose = r.pose;
      if (r.target) {
        const t = r.target;
        const off = qrot(t.rotation, r.offset);
        r.collider.setTranslation({ x: t.position[0] + off[0], y: t.position[1] + off[1], z: t.position[2] + off[2] });
        r.collider.setRotation(q(t.rotation));
        r.pose = t;
        r.target = null;
      }
    }
    this.world.step();
    this.dirty = false;
    this.tick++;
  }

  // -------------------------------------------------------------------------------------------
  // Character support (used by the controllers)
  // -------------------------------------------------------------------------------------------

  private scratchCollider(radius: number, halfHeight: number, kind: "capsule" | "ball" = "capsule"): R.Collider {
    const key = `${kind}:${radius}:${halfHeight}`;
    let c = this.scratch.get(key);
    if (!c) {
      const desc = kind === "capsule" ? this.R.ColliderDesc.capsule(halfHeight, radius) : this.R.ColliderDesc.ball(radius);
      c = this.world.createCollider(desc.setCollisionGroups(GROUP_SCRATCH).setTranslation(0, -1e5, 0));
      this.scratch.set(key, c);
    }
    return c;
  }

  /**
   * Run the KCC for a capsule whose FEET are at `feet` (capsule centre = feet + halfHeight + radius).
   * Returns the corrected translation, KCC grounded flag and whether a wall-like obstacle was hit.
   */
  moveCapsule(
    feet: readonly number[],
    size: CapsuleSize,
    delta: readonly number[],
    opts: { stepHeight?: number; stepMinWidth?: number; maxSlopeDeg?: number; snap?: number | null; excludeIds?: readonly string[]; shape?: "capsule" | "ball" } = {},
  ): { movement: V3; grounded: boolean; hitWall: boolean; hitCeiling: boolean } {
    this.flush();
    const kind = opts.shape ?? "capsule";
    const c = this.scratchCollider(size.radius, size.halfHeight, kind);
    const lift = kind === "capsule" ? size.halfHeight + size.radius : size.radius;
    c.setTranslation({ x: feet[0] as number, y: (feet[1] as number) + lift, z: feet[2] as number });
    const k = this.kcc;
    if (opts.stepHeight && opts.stepHeight > 0) k.enableAutostep(opts.stepHeight, opts.stepMinWidth ?? 0.2, false);
    else k.disableAutostep();
    const slope = (opts.maxSlopeDeg ?? 45) * DEG2RAD;
    k.setMaxSlopeClimbAngle(slope);
    k.setMinSlopeSlideAngle(slope);
    if (opts.snap && opts.snap > 0) k.enableSnapToGround(opts.snap);
    else k.disableSnapToGround();
    const ex = opts.excludeIds;
    const pred = ex && ex.length ? (col: R.Collider) => !ex.includes(this.owners.get(col.handle)?.id ?? "") : undefined;
    const dx = delta[0] as number;
    const dz = delta[2] as number;
    const contacts = (): { hitWall: boolean; hitCeiling: boolean } => {
      let hitWall = false;
      let hitCeiling = false;
      const n = k.numComputedCollisions();
      for (let i = 0; i < n; i++) {
        const col = k.computedCollision(i);
        if (!col) continue;
        const ny = col.normal1.y;
        if (ny < -0.5) hitCeiling = true;
        else if (ny < 0.6) hitWall = true;
      }
      return { hitWall, hitCeiling };
    };
    k.computeColliderMovement(c, { x: dx, y: delta[1] as number, z: dz }, FLAG_EXCLUDE_SENSORS, QUERY_GROUPS, pred);
    let mv = k.computedMovement();
    let hits = contacts();
    let grounded = k.computedGrounded();
    // Rapier KCC quirk: a grounded capsule resting inside its skin offset on a flat face (lake ice,
    // floors) sometimes has a downward-diagonal move rejected outright: (near) zero horizontal
    // movement with no wall / ceiling contact at all. Retry the same move without the downward
    // component (snap-to-ground still keeps the feet down) and keep it only if it is likewise
    // contact-free and gets further. Real obstacles report a wall contact and are never retried.
    // Deterministic: depends only on the same query inputs.
    const wantH = dx * dx + dz * dz;
    if (opts.snap && opts.snap > 0 && (delta[1] as number) < 0 && wantH > 1e-8 && !hits.hitWall && !hits.hitCeiling && mv.x * mv.x + mv.z * mv.z < wantH * 0.25) {
      k.computeColliderMovement(c, { x: dx, y: 0, z: dz }, FLAG_EXCLUDE_SENSORS, QUERY_GROUPS, pred);
      const retry = k.computedMovement();
      const rh = contacts();
      if (!rh.hitWall && !rh.hitCeiling && retry.x * retry.x + retry.z * retry.z > mv.x * mv.x + mv.z * mv.z) {
        mv = retry;
        hits = rh;
        grounded = k.computedGrounded();
      }
    }
    c.setTranslation({ x: 0, y: -1e5, z: 0 });
    return { movement: [mv.x, mv.y, mv.z], grounded, hitWall: hits.hitWall, hitCeiling: hits.hitCeiling };
  }

  /** Shape-cast the capsule's bottom sphere straight down to find the ground below the feet. */
  probeGround(feet: readonly number[], size: CapsuleSize, maxDistance: number, excludeIds?: readonly string[]): GroundProbe | null {
    this.flush();
    const r = size.radius * 0.95;
    const origin = { x: feet[0] as number, y: (feet[1] as number) + size.radius + 0.05, z: feet[2] as number };
    const ex = excludeIds;
    const pred = ex && ex.length ? (col: R.Collider) => !ex.includes(this.owners.get(col.handle)?.id ?? "") : undefined;
    const ball = new this.R.Ball(r);
    const maxToi = maxDistance + 0.05 + (size.radius - r);
    let hit = this.world.castShape(origin, IDENTITY_R, { x: 0, y: -1, z: 0 }, ball, 0, maxToi, true, FLAG_EXCLUDE_SENSORS, QUERY_GROUPS, undefined, undefined, pred);
    let lift = 0;
    if (!hit) {
      // Parry's ball-vs-cuboid cast occasionally misses a flat face at a few exact standoffs (seen
      // on the lake ice: ground "flickers" to air for one tick). Retry once from 1 cm higher.
      lift = 0.01;
      hit = this.world.castShape({ x: origin.x, y: origin.y + lift, z: origin.z }, IDENTITY_R, { x: 0, y: -1, z: 0 }, ball, 0, maxToi + lift, true, FLAG_EXCLUDE_SENSORS, QUERY_GROUPS, undefined, undefined, pred);
    }
    if (!hit) return null;
    const o = this.owners.get(hit.collider.handle);
    if (!o) return null;
    const nm: V3 = [hit.normal1.x, hit.normal1.y, hit.normal1.z];
    const point: V3 = [hit.witness1.x, hit.witness1.y, hit.witness1.z];
    const signedDistance = hit.time_of_impact > 0 ? hit.time_of_impact - lift - 0.05 - (size.radius - r) : -Infinity;
    const distance = Math.max(0, signedDistance);
    let surface: PhysicsSurface;
    let friction: number;
    if (o.surface) {
      surface = o.surface;
      friction = o.friction;
    } else {
      surface = this.terrainSurfaceAt(point[0], point[2]);
      friction = SURFACE_FRICTION[surface];
    }
    return { id: o.id, kind: o.kind, normal: nm, distance, signedDistance, point, friction, surface, kinematic: this.records.get(o.id)?.kinematic ?? false };
  }

  /**
   * Push a capsule (feet position) out of solid geometry: lifts it above the terrain if it ended up
   * below, then uses penetration contacts against entity / ice colliders; if that does not converge
   * it relocates to the closest walkable free point. Deterministic.
   */
  depenetrateCapsule(feet: readonly number[], size: CapsuleSize, excludeIds?: readonly string[]): { position: V3; moved: boolean; relocated: boolean; ok: boolean } {
    this.flush();
    const p: V3 = [feet[0] as number, feet[1] as number, feet[2] as number];
    let moved = false;
    const shape = new this.R.Capsule(size.halfHeight, size.radius);
    for (let iter = 0; iter < 8; iter++) {
      if (this.hf && isInsideTerrain(this.hf, p[0], p[2])) {
        const g = heightAt(this.hf, p[0], p[2]);
        if (p[1] < g - 0.1) {
          p[1] = g + KCC_OFFSET;
          moved = true;
        }
      }
      const centre = { x: p[0], y: p[1] + size.halfHeight + size.radius, z: p[2] };
      const hits: R.Collider[] = [];
      this.world.intersectionsWithShape(centre, IDENTITY_R, shape, (c) => {
        const o = this.owners.get(c.handle);
        if (o && o.kind !== "terrain" && !(excludeIds && excludeIds.includes(o.id))) hits.push(c);
        return true;
      }, FLAG_EXCLUDE_SENSORS, QUERY_GROUPS);
      if (!hits.length) return { position: p, moved, relocated: false, ok: true };
      hits.sort((a, b) => a.handle - b.handle);
      let best: { d: number; n: V3 } | null = null;
      for (const c of hits) {
        const ct = c.contactShape(shape, centre, IDENTITY_R, 0);
        if (ct && ct.distance < 0 && (!best || ct.distance < best.d)) best = { d: ct.distance, n: [ct.normal1.x, ct.normal1.y, ct.normal1.z] };
      }
      if (!best) return { position: p, moved, relocated: false, ok: true };
      if (best.n[1] < -0.3) break; // would push down into the ground: relocate instead
      const push = -best.d + 0.02;
      p[0] += best.n[0] * push;
      p[1] += best.n[1] * push;
      p[2] += best.n[2] * push;
      moved = true;
    }
    if (this.isCapsuleFree(p, size, { excludeIds })) return { position: p, moved, relocated: false, ok: true };
    const spot = this.closestWalkablePoint(p, { size, excludeIds });
    if (spot) return { position: spot, moved: true, relocated: true, ok: true };
    return { position: p, moved, relocated: false, ok: false };
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  private flags(o: QueryOptions): number | undefined {
    if (o.onlyTriggers) return FLAG_EXCLUDE_SOLIDS;
    return o.includeTriggers ? undefined : FLAG_EXCLUDE_SENSORS;
  }

  /** First hit along a ray (solids only unless `includeTriggers`). */
  raycast(origin: readonly number[], dir: readonly number[], maxDist: number, opts: QueryOptions = {}): RaycastHit | null {
    this.flush();
    const l = Math.sqrt((dir[0] as number) ** 2 + (dir[1] as number) ** 2 + (dir[2] as number) ** 2);
    if (l === 0) return null;
    const d = { x: (dir[0] as number) / l, y: (dir[1] as number) / l, z: (dir[2] as number) / l };
    const ex = opts.excludeIds;
    const pred = ex && ex.length ? (col: R.Collider) => !ex.includes(this.owners.get(col.handle)?.id ?? "") : undefined;
    const ray = new this.R.Ray({ x: origin[0] as number, y: origin[1] as number, z: origin[2] as number }, d);
    let hit = this.world.castRayAndGetNormal(ray, maxDist, true, this.flags(opts), QUERY_GROUPS, undefined, undefined, pred);
    if (!hit && this.hf) {
      // Rapier 0.21 can miss a heightfield when a ray runs exactly along a cell edge (seen with
      // vertical rays on grid lines): retry once with a sub-millimetre deterministic offset.
      const jx = (origin[0] as number) + 1.3e-4;
      const jz = (origin[2] as number) + 0.7e-4;
      if (isInsideTerrain(this.hf, jx, jz)) {
        const ray2 = new this.R.Ray({ x: jx, y: origin[1] as number, z: jz }, d);
        hit = this.world.castRayAndGetNormal(ray2, maxDist, true, this.flags(opts), QUERY_GROUPS, undefined, undefined, pred);
      }
    }
    if (!hit) return null;
    const o = this.owners.get(hit.collider.handle);
    if (!o) return null;
    const t = hit.timeOfImpact;
    return {
      id: o.id,
      kind: o.kind,
      point: [(origin[0] as number) + d.x * t, (origin[1] as number) + d.y * t, (origin[2] as number) + d.z * t],
      normal: [hit.normal.x, hit.normal.y, hit.normal.z],
      distance: t,
    };
  }

  /** Ids overlapping a shape at a position (sorted, unique). */
  overlapShape(shape: QueryShape, position: readonly number[], rotation: readonly number[] = IDENTITY_Q, opts: QueryOptions = {}): string[] {
    this.flush();
    const R = this.R;
    const s =
      shape.kind === "sphere" ? new R.Ball(shape.radius) : shape.kind === "box" ? new R.Cuboid(shape.halfExtents[0], shape.halfExtents[1], shape.halfExtents[2]) : new R.Capsule(shape.halfHeight, shape.radius);
    const out = new Set<string>();
    this.world.intersectionsWithShape(
      { x: position[0] as number, y: position[1] as number, z: position[2] as number },
      q(rotation),
      s,
      (c) => {
        const o = this.owners.get(c.handle);
        if (o && (opts.includeStatic || o.kind === "entity") && !(opts.excludeIds && opts.excludeIds.includes(o.id))) out.add(o.id);
        return true;
      },
      this.flags(opts),
      QUERY_GROUPS,
    );
    return [...out].sort();
  }

  /** Entity ids whose collider intersects the sphere. */
  entitiesInSphere(centre: readonly number[], radius: number, opts: QueryOptions = {}): string[] {
    return this.overlapShape({ kind: "sphere", radius }, centre, IDENTITY_Q, opts);
  }

  /** Entity ids whose collider intersects the axis-aligned box. */
  entitiesInAABB(min: readonly number[], max: readonly number[], opts: QueryOptions = {}): string[] {
    const c = [((min[0] as number) + (max[0] as number)) / 2, ((min[1] as number) + (max[1] as number)) / 2, ((min[2] as number) + (max[2] as number)) / 2];
    const h: [number, number, number] = [((max[0] as number) - (min[0] as number)) / 2, ((max[1] as number) - (min[1] as number)) / 2, ((max[2] as number) - (min[2] as number)) / 2];
    return this.overlapShape({ kind: "box", halfExtents: h }, c, IDENTITY_Q, opts);
  }

  /** Trigger (sensor) entity ids overlapping a capsule with its feet at `feet`. */
  triggersAtCapsule(feet: readonly number[], size: CapsuleSize): string[] {
    return this.overlapShape({ kind: "capsule", radius: size.radius, halfHeight: size.halfHeight }, [feet[0] as number, (feet[1] as number) + size.halfHeight + size.radius, feet[2] as number], IDENTITY_Q, {
      onlyTriggers: true,
    });
  }

  /** True when a standing capsule with its feet at `feet` touches no solid geometry and is not below the terrain. */
  isCapsuleFree(feet: readonly number[], size: CapsuleSize = DEFAULT_CHARACTER_PARAMS, opts: { excludeIds?: readonly string[] | undefined; margin?: number } = {}): boolean {
    const m = opts.margin ?? 0;
    if (this.hf && isInsideTerrain(this.hf, feet[0] as number, feet[2] as number) && (feet[1] as number) < heightAt(this.hf, feet[0] as number, feet[2] as number) - 0.1) return false;
    const ids = this.overlapShape(
      { kind: "capsule", radius: size.radius + m, halfHeight: size.halfHeight },
      [feet[0] as number, (feet[1] as number) + size.halfHeight + size.radius + 0.01, feet[2] as number],
      IDENTITY_Q,
      { includeStatic: true, ...(opts.excludeIds ? { excludeIds: opts.excludeIds } : {}) },
    );
    return ids.length === 0;
  }

  /**
   * Surface under a point: ground (entity / terrain / ice) within `maxDistance` below, its friction,
   * and the water state at (x, z). Swimming / wading is decided by the caller from `waterLevel`.
   */
  surfaceAt(point: readonly number[], maxDistance = 3): SurfaceInfo {
    const x = point[0] as number;
    const z = point[2] as number;
    const water = this.waterLevelAt(x, z);
    const hit = this.raycast([x, (point[1] as number) + 0.5, z], [0, -1, 0], maxDistance + 0.5);
    const waterLevel = water && !water.frozen ? water.level : null;
    if (!hit) return { surface: waterLevel !== null ? "water" : "air", friction: 0, groundId: null, groundY: null, normal: null, waterLevel, frozen: water?.frozen ?? false };
    let surface: PhysicsSurface;
    let friction: number;
    const o = hit.kind === "terrain" ? null : this.ownerOf(hit.id);
    if (o && o.surface) {
      surface = o.surface;
      friction = o.friction;
    } else {
      surface = this.terrainSurfaceAt(x, z);
      friction = SURFACE_FRICTION[surface];
    }
    if (waterLevel !== null && hit.point[1] < waterLevel) {
      surface = "water";
      friction = 0;
    }
    return { surface, friction, groundId: hit.id, groundY: hit.point[1], normal: hit.normal, waterLevel, frozen: water?.frozen ?? false };
  }

  /**
   * Closest point (feet position) near `p` where a capsule can stand: walkable slope, dry (not under
   * unfrozen water), not inside geometry. Ring search outward, deterministic, budgeted.
   */
  closestWalkablePoint(
    p: readonly number[],
    opts: { size?: CapsuleSize; maxRadius?: number; step?: number; maxSlopeDeg?: number; allowWater?: boolean; excludeIds?: readonly string[] | undefined; maxSamples?: number } = {},
  ): V3 | null {
    const size = opts.size ?? DEFAULT_CHARACTER_PARAMS;
    const step = opts.step ?? SAFE_SEARCH_STEP;
    const maxR = opts.maxRadius ?? SAFE_SEARCH_RADIUS;
    const minNy = dcos((opts.maxSlopeDeg ?? DEFAULT_CHARACTER_PARAMS.maxSlopeDeg) * DEG2RAD);
    const budget = opts.maxSamples ?? SAFE_SEARCH_MAX_SAMPLES;
    const px = p[0] as number;
    const py = p[1] as number;
    const pz = p[2] as number;
    let samples = 0;
    const tryAt = (x: number, z: number): V3 | null => {
      for (const top of [py + 2, py + 60]) {
        const hit = this.raycast([x, top, z], [0, -1, 0], top - Math.min(py - 60, this.killPlaneY));
        if (!hit || hit.distance < 1e-4 || hit.normal[1] < minNy) continue;
        if (!opts.allowWater) {
          const w = this.liquidLevelAt(x, z);
          if (w !== null && hit.point[1] < w - 0.05) continue;
        }
        const feet: V3 = [x, hit.point[1] + KCC_OFFSET, z];
        if (this.isCapsuleFree(feet, size, { excludeIds: opts.excludeIds, margin: 0.02 })) return feet;
      }
      return null;
    };
    for (let k = 0; k * step <= maxR && samples < budget; k++) {
      const r = k * step;
      const count = k === 0 ? 1 : Math.min(96, Math.ceil((2 * Math.PI * r) / step));
      for (let i = 0; i < count && samples < budget; i++, samples++) {
        const a = (i / count) * 2 * 3.141592653589793;
        const hit = tryAt(px + r * dsin(a), pz + r * dcos(a));
        if (hit) return hit;
      }
    }
    return null;
  }

  /** Is `target` within `reach` of `from` with no solid geometry in between (interaction validation)? */
  canReach(from: readonly number[], target: readonly number[], reach: number, targetId?: string): boolean {
    const d = [(target[0] as number) - (from[0] as number), (target[1] as number) - (from[1] as number), (target[2] as number) - (from[2] as number)];
    const dist = Math.sqrt((d[0] as number) ** 2 + (d[1] as number) ** 2 + (d[2] as number) ** 2);
    if (dist > reach) return false;
    if (dist < 1e-6) return true;
    const hit = this.raycast(from, d, dist);
    return !hit || hit.id === targetId || hit.distance >= dist - 0.05;
  }

  // -------------------------------------------------------------------------------------------
  // Character registry helpers (room convenience)
  // -------------------------------------------------------------------------------------------

  setCharacter(id: string, state: RegisteredCharacter["state"], params: CharacterParams = DEFAULT_CHARACTER_PARAMS): void {
    this.characters.set(id, { state, params });
  }
  getCharacter(id: string): RegisteredCharacter["state"] | undefined {
    return this.characters.get(id)?.state;
  }
  removeCharacter(id: string): void {
    this.characters.delete(id);
  }

  /**
   * Lift / push a registered character out of geometry that appeared under or around it (or move
   * it to the closest walkable point). Returns true if it was moved.
   */
  resolvePenetration(characterId: string): boolean {
    const c = this.characters.get(characterId);
    if (!c) return false;
    const r = this.depenetrateCapsule(c.state.position, c.params);
    if (!r.moved) return false;
    c.state = { ...c.state, position: r.position, velocity: r.relocated ? [0, 0, 0] : c.state.velocity, teleports: r.relocated ? c.state.teleports + 1 : c.state.teleports };
    return true;
  }

  /** {@link resolvePenetration} for every registered character (sorted ids); returns moved ids. */
  resolveAllPenetrations(): string[] {
    const moved: string[] = [];
    for (const id of [...this.characters.keys()].sort()) if (this.resolvePenetration(id)) moved.push(id);
    return moved;
  }

  /** Is this feet position unsafe (inside geometry, below terrain, or in water deeper than wading)? */
  isUnsafe(feet: readonly number[], params: CharacterParams = DEFAULT_CHARACTER_PARAMS): boolean {
    if (!this.isCapsuleFree(feet, params)) return true;
    const w = this.liquidLevelAt(feet[0] as number, feet[2] as number);
    if (w === null) return false;
    // Unsafe if the ground (or the feet, if lower) sits deeper than wading depth.
    const ground = this.raycast([feet[0] as number, (feet[1] as number) + 0.5, feet[2] as number], [0, -1, 0], 200);
    const bottom = ground ? ground.point[1] : (feet[1] as number);
    return w - Math.min(bottom, feet[1] as number) > params.wadeDepth + 0.3 || w - (feet[1] as number) > params.wadeDepth;
  }

  /**
   * After a thaw (or any change): move every registered character that is unsafe to the closest
   * dry walkable point. Returns relocated ids (sorted).
   */
  relocateUnsafeCharacters(): string[] {
    const out: string[] = [];
    for (const id of [...this.characters.keys()].sort()) {
      const c = this.characters.get(id) as RegisteredCharacter;
      if (!this.isUnsafe(c.state.position, c.params)) continue;
      const spot = this.closestWalkablePoint(c.state.position, { size: c.params, maxRadius: 200, step: 1.5 }) ?? this.safeSpawn(c.params);
      c.state = { ...c.state, position: spot, velocity: [0, 0, 0], teleports: c.state.teleports + 1 };
      out.push(id);
    }
    return out;
  }

  /** A safe spawn: the spawn point if free, else the closest walkable point to it. */
  safeSpawn(size: CapsuleSize = DEFAULT_CHARACTER_PARAMS): V3 {
    const s = this.spawn;
    const ground = this.hf ? heightAt(this.hf, s[0], s[2]) : s[1];
    const p: V3 = [s[0], Math.max(s[1], ground) + KCC_OFFSET, s[2]];
    if (this.isCapsuleFree(p, size)) return p;
    return this.closestWalkablePoint(p, { size, maxRadius: 120 }) ?? [p[0], p[1] + 2, p[2]];
  }
}

const IDENTITY_R = { x: 0, y: 0, z: 0, w: 1 };
function q(r: readonly number[]): { x: number; y: number; z: number; w: number } {
  return { x: r[0] as number, y: r[1] as number, z: r[2] as number, w: r[3] as number };
}
