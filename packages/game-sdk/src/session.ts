/**
 * GameSession: the authoritative gameplay layer for one world branch. Implements {@link GameHost}
 * over the shared {@link PhysicsWorld} (movers, mounts, NPCs, spawned objects, visibility,
 * inventories, flight / speed overlays, environment overlay), owns the {@link Runtime} and the
 * {@link RoundEngine}, and exposes the hooks a room (or headless harness) calls every fixed step.
 *
 * Round-scoped state is layered over the authored world and never mutates it: removed / collected
 * entities are hidden and their colliders suppressed, spawned objects live outside the world state,
 * and returning to build restores everything.
 */
import {
  canonicalJson,
  childrenOf,
  DEFAULT_MATERIAL,
  type Entity,
  type GameEvent,
  type GameRules,
  getEntity,
  prefabChildId,
  quatFromYawDeg,
  type WorldState,
  worldTransform,
  yawDegFromQuat,
} from "@buildparty/protocol";
import {
  type CharacterParams,
  type CharacterState,
  createCharacterState,
  createMountState,
  createNpcState,
  DEFAULT_CHARACTER_PARAMS,
  dismount as dismountRider,
  DRAGON_DEF,
  DYNAMIC_FLAGS,
  DynamicRegistry,
  type DynamicObject,
  hingePose,
  HORSE_DEF,
  KART_DEF,
  type KinematicTween,
  type MountDef,
  type MountState,
  type MoveInput,
  type NpcState,
  orbit,
  type PhysicsWorld,
  periodicPose,
  poseAt,
  type Pose,
  qmul,
  seatRider,
  seek,
  stepCharacter,
  stepMount,
  stepNpc,
  teleportCharacter,
  tweenDone,
  followPath,
  followEntity,
  avoidObstacles,
  type TriggerEvent,
  vehiclePreset,
} from "@buildparty/simulation";
import { bindBehaviour, type BoundInstance, type Program, worldIndexFromState } from "./compiler.js";
import type { Diagnostic } from "./errors.js";
import { fnv1a, FNV_SEED } from "./hash.js";
import type { GameHost, HostOp, HostPlayer, HostResult, NpcMode, Q4, Role, V3 } from "./host.js";
import { type Phase, ROOM_PHASE, RoundEngine, type RankedPlayer } from "./round.js";
import { Runtime, type RuntimeLimits } from "./runtime.js";
import type { MountModel } from "./schema.js";

export type ResolvedBehaviour = { ok: true; program: Program } | { ok: false; diagnostics: Diagnostic[] };

export interface SpawnTemplate {
  bounds: { min: V3; max: V3 };
  collision: Entity["collision"];
  tags: string[];
  anchors?: Entity["anchors"];
}

export interface SessionOptions {
  physics: PhysicsWorld;
  state: WorldState;
  /** Resolve a behaviour ref (content hash) to a compiled program. Results should be cached by the caller. */
  resolve: (ref: string) => ResolvedBehaviour;
  seed?: number;
  tickHz?: number;
  limits?: Partial<RuntimeLimits>;
  spawnTemplate?: (prefab: string) => SpawnTemplate;
  /** Freeze player movement during the countdown (default true). */
  freezeOnCountdown?: boolean;
  /**
   * Any seated player (not spectators) may start / end rounds while the host lock is off. Used for
   * rooms of a published game, where every visitor is a `player` and no builder is present.
   */
  openRounds?: boolean;
}

export interface SessionPlayer extends HostPlayer {
  char: CharacterState | null;
  pendingChar: CharacterState | null;
  flight: boolean | null;
  speed: { mul: number; until: number } | null;
  effects: Map<string, number>;
  items: Map<string, number>;
  invVersion: number;
  hidden: Set<string>;
  visVersion: number;
  respawn: V3 | null;
  impulse: V3 | null;
  /** Tick of the last respawn / teleport: knockback from the same contact must not fling the relocated player. */
  relocatedTick: number;
  lastInteractTick: number;
  touching: Set<string>;
  seat: number;
}

interface Mover {
  id: string;
  tween: KinematicTween | null;
  periodic: { kind: "spin" | "swing" | "slide"; axis: V3; periodTicks: number; degrees: number; offset: V3; startTick: number } | null;
  hinge: { axis: V3; pivot: V3; deg: number } | null;
  releaseWhenDone: boolean;
}

interface Actor {
  id: string;
  model: MountModel | "npc";
  def: MountDef | null;
  seat: string;
  /** Seat model: rider id per seat (index 0 = seat1); steerable mounts use index 0 (exclusive). */
  riders: (string | null)[];
  mount: MountState | null;
  npc: NpcState;
  mode: NpcMode;
  hostile: boolean;
  react: { radius: number; reaction: "face" | "approach" | "flee" | "none" } | null;
  flying: boolean;
  prevPos: V3;
}

interface SpawnSlotReg {
  id: string;
  anchorPrefix: string | null;
  vehicle: string | null;
}

export interface RoundSummaryView {
  roundId: string;
  phase: "idle" | "countdown" | "running" | "ended";
  sdkPhase: Phase;
  mode: string;
  remainingMs: number;
  winner: string | null;
  hostLocked: boolean;
  queuedChanges: number;
  scores: { id: string; kind: "user" | "team"; score: number; rank: number; lap: number; checkpoint: number; finishedMs: number }[];
}

const ZERO_INPUT: MoveInput = { move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false };
const PICKUP_PREFABS = new Set(["coin", "gem", "star", "heart", "boost", "shield", "magnet", "grow-mushroom", "key", "slick"]);
const VEHICLE_PREFABS = new Set(["kart", "hover-kart", "boat", "spaceship", "submarine"]);

function v3(a: readonly number[]): V3 {
  return [a[0] as number, a[1] as number, a[2] as number];
}
function q4(a: readonly number[]): Q4 {
  return [a[0] as number, a[1] as number, a[2] as number, a[3] as number];
}
function qconj(q: readonly number[]): Q4 {
  return [-(q[0] as number), -(q[1] as number), -(q[2] as number), q[3] as number];
}
function qrotate(q: readonly number[], v: readonly number[]): V3 {
  const [x, y, z, w] = q as [number, number, number, number];
  const [vx, vy, vz] = v as [number, number, number];
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
}
function dist(a: readonly number[], b: readonly number[]): number {
  return Math.hypot((a[0] as number) - (b[0] as number), (a[1] as number) - (b[1] as number), (a[2] as number) - (b[2] as number));
}
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function natural(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

/** Default collider / tags for gameplay-spawned prefabs (no world-state entity exists for them). */
export function defaultSpawnTemplate(prefab: string): SpawnTemplate {
  if (PICKUP_PREFABS.has(prefab))
    return { bounds: { min: [-0.4, 0, -0.4], max: [0.4, 0.8, 0.4] }, collision: { shape: { kind: "box" }, mode: "trigger", friction: 0.6 }, tags: [prefab, "pickup", "collectible"] };
  if (VEHICLE_PREFABS.has(prefab)) return { bounds: { min: [-0.8, 0, -1.1], max: [0.8, 0.9, 1.1] }, collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 }, tags: [prefab, "vehicle"], anchors: { seat: { position: [0, 0.35, 0] } } };
  if (prefab.startsWith("npc-")) return { bounds: { min: [-0.35, 0, -0.35], max: [0.35, 1.8, 0.35] }, collision: { shape: { kind: "none" }, mode: "solid", friction: 0.6 }, tags: [prefab, "npc"] };
  if (prefab === "treasure-chest")
    return { bounds: { min: [-0.6, 0, -0.45], max: [0.6, 0.9, 0.45] }, collision: { shape: { kind: "box" }, mode: "solid", friction: 0.6 }, tags: ["treasure-chest", "chest", "treasure"], anchors: { lid: { position: [0, 0.6, -0.4] } } };
  return { bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }, collision: { shape: { kind: "box" }, mode: "solid", friction: 0.6 }, tags: [prefab] };
}

function syntheticEntity(id: string, prefab: string, t: SpawnTemplate, pos: V3, yaw: number, extraTags: string[]): Entity {
  const stamp = { revision: 0, operationId: "op_runtime", userId: "usr_runtime", via: "manual" as const };
  return {
    id,
    parent: null,
    group: null,
    type: prefab.startsWith("npc-") ? "character" : "prop",
    name: prefab,
    transform: { position: pos, rotation: quatFromYawDeg(yaw), scale: [1, 1, 1] },
    bounds: t.bounds,
    tags: [...new Set([...t.tags, ...extraTags])].slice(0, 16),
    material: DEFAULT_MATERIAL,
    assets: { prefab: { id: prefab, params: {} } },
    collision: t.collision,
    behaviours: [],
    anchors: t.anchors ?? {},
    author: { userId: "usr_runtime", via: "manual" },
    createdAt: 0,
    updatedAt: 0,
    version: 1,
    fieldVersions: { transform: 1, material: 1, geometry: 1, collision: 1, behaviours: 1, anchors: 1, meta: 1 },
    lastEdits: { transform: stamp, material: stamp, geometry: stamp, collision: stamp, behaviours: stamp, anchors: stamp, meta: stamp },
  } as Entity;
}

export class GameSession implements GameHost {
  readonly tickHz: number;
  tick = 0;
  readonly physics: PhysicsWorld;
  readonly round: RoundEngine;
  readonly runtime: Runtime;
  readonly dynamic = new DynamicRegistry();
  private state: WorldState;
  private readonly opts: SessionOptions;
  private readonly playersById = new Map<string, SessionPlayer>();
  private order: string[] = [];
  private movers = new Map<string, Mover>();
  private actors = new Map<string, Actor>();
  private spawned = new Map<string, { prefab: string; entity: Entity; pose: Pose }>();
  private spawnSeq = 0;
  /** Round started while instance (re)starts were still queued: place players after they ran. */
  private placeAfterTick = false;
  private live = new Map<string, Pose>();
  private removed = new Set<string>();
  private hiddenGlobal = new Set<string>();
  private globalVisVersion = 0;
  private spawnSlots = new Map<string, SpawnSlotReg>();
  private events: GameEvent[] = [];
  private bindDiags: Diagnostic[] = [];
  private bindDiagList: { entityId: string; key: string; ref: string; d: Diagnostic }[] = [];
  private diagVersion = 0;
  private envOverlay: { weather?: { kind: "clear" | "rain" | "snow" | "fog"; intensity: number }; lakeFrozen?: boolean | "auto"; timeOfDay?: number } = {};
  private envVersion = 0;
  private desired: BoundInstance[] = [];
  private queuedBehaviourChanges = 0;
  private hostLockedOverride: boolean | null = null;
  private authoredCache = new Map<string, { position: V3; rotation: Q4; scale: V3 }>();
  private anchorOwnerCache = new Map<string, { id: string; local: V3; level: boolean } | null>();
  private descCache = new Map<string, string[]>();
  private hasCollisionRules = false;
  private readonly freeze: boolean;
  private readonly openRounds: boolean;
  /** Mean / p95 of {@link tick} cost is measured by callers; this counts instructions. */
  get lastInstructions(): number {
    return this.runtime.lastTickInstructions;
  }

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.physics = opts.physics;
    this.state = opts.state;
    this.tickHz = opts.tickHz ?? 30;
    this.freeze = opts.freezeOnCountdown ?? true;
    this.openRounds = opts.openRounds ?? false;
    const seed = (opts.seed ?? 1) >>> 0;
    this.round = new RoundEngine(opts.state.rules, this.tickHz, seed);
    this.runtime = new Runtime(
      this,
      this.round,
      {
        startRound: (cd) => void this.startRound(null, { countdownSec: cd }),
        endRound: () => void this.endRound(null),
        resetRound: () => this.resetRoundState(),
        checkpointByIndex: (i) => {
          for (const id of this.round.sequence().ids) if (this.round.checkpointReg(id)?.index === i) return id;
          return null;
        },
        checkpointReached: (u, id) => this.checkpoint(u, id),
        finish: (u) => void this.round.finish(u, this.tick),
      },
      seed,
      opts.limits,
    );
    this.setWorld(opts.state, { initial: true });
  }

  // =============================================================================================
  // World binding
  // =============================================================================================

  /** Adopt a new authored world state (after a commit). Physics must already be synced by the caller. */
  setWorld(state: WorldState, o: { initial?: boolean } = {}): { rules: "applied" | "queued" | "unchanged"; behaviours: "applied" | "queued" } {
    this.state = state;
    this.authoredCache.clear();
    this.anchorOwnerCache.clear();
    this.descCache.clear();
    const rules = o.initial ? "unchanged" : this.round.updateRules(state.rules);
    // Drop gameplay state of deleted authored entities.
    for (const id of [...this.movers.keys()]) if (!this.hasEntity(id)) this.movers.delete(id);
    for (const id of [...this.actors.keys()]) if (!this.hasEntity(id)) this.actors.delete(id);
    for (const id of [...this.live.keys()]) if (!this.hasEntity(id)) this.live.delete(id);
    for (const id of this.round.checkpointIds()) if (!this.hasEntity(id)) this.round.unregisterCheckpoint(id);
    this.desired = this.bindAll();
    const changed = this.applyInstances(false);
    return { rules, behaviours: changed };
  }

  private bindAll(): BoundInstance[] {
    const index = worldIndexFromState(this.state, { extraTags: [...this.spawned.values()].flatMap((s) => s.entity.tags) });
    const out: BoundInstance[] = [];
    const diags: typeof this.bindDiagList = [];
    for (const id of Object.keys(this.state.entities).sort()) {
      const e = this.state.entities[id] as Entity;
      for (const b of e.behaviours) {
        if (!b.enabled) continue;
        const r = this.opts.resolve(b.ref);
        if (!r.ok) {
          for (const d of r.diagnostics) diags.push({ entityId: id, key: b.key, ref: b.ref, d });
          continue;
        }
        const bound = bindBehaviour(r.program, { entityId: id, key: b.key, params: b.params as Record<string, unknown> }, index);
        for (const d of bound.diagnostics) diags.push({ entityId: id, key: b.key, ref: b.ref, d });
        if (bound.ok) out.push(bound.bound);
      }
    }
    if (canonicalJson(diags) !== canonicalJson(this.bindDiagList)) {
      this.bindDiagList = diags;
      this.bindDiags = diags.map((x) => x.d);
      this.diagVersion++;
    }
    return out;
  }

  /** Apply the desired instance set; mid-round, round-affecting or host-locked edits are queued. */
  private applyInstances(force: boolean): "applied" | "queued" {
    const running = this.round.running;
    let queued = 0;
    const desiredByKey = new Map(this.desired.map((b) => [this.runtime.instanceKey(b), b]));
    const keep = (key: string): boolean => {
      if (force || !running) return false;
      const cur = this.runtime.bound(key);
      const next = desiredByKey.get(key);
      const affects = (cur?.program.affectsRound ?? false) || (next?.program.affectsRound ?? false);
      if (affects || this.hostLocked) {
        queued++;
        return true;
      }
      return false;
    };
    let list = this.desired;
    if (!force && running) {
      // New instances whose programs affect the round also wait for the next round.
      list = this.desired.filter((b) => {
        const key = this.runtime.instanceKey(b);
        if (this.runtime.hasInstance(key)) return true;
        if (b.program.affectsRound || this.hostLocked) {
          queued++;
          return false;
        }
        return true;
      });
    }
    this.runtime.setInstances(list, { keep });
    this.queuedBehaviourChanges = queued;
    this.hasCollisionRules = this.desired.some((b) => b.program.rules.some((r) => r.on.type === "collision"));
    return queued > 0 ? "queued" : "applied";
  }

  get hostLocked(): boolean {
    return this.hostLockedOverride ?? this.round.rules.hostLock;
  }
  /** Session-level host lock (room `lockSession`); null = use rules.hostLock. */
  setHostLock(locked: boolean | null): void {
    this.hostLockedOverride = locked;
  }
  /** Where {@link hostLocked} comes from: the round's `rules.hostLock` or a session override. */
  get hostLockSource(): "rules" | "session" {
    return this.hostLockedOverride === null ? "rules" : "session";
  }

  // =============================================================================================
  // GameHost: queries
  // =============================================================================================

  hasEntity(id: string): boolean {
    return getEntity(this.state, id) !== undefined || this.spawned.has(id);
  }

  private authored(id: string): { position: V3; rotation: Q4; scale: V3 } | null {
    const c = this.authoredCache.get(id);
    if (c) return c;
    const s = this.spawned.get(id);
    if (s) return { position: s.pose.position, rotation: s.pose.rotation, scale: [1, 1, 1] };
    if (!getEntity(this.state, id)) return null;
    const t = worldTransform(this.state, id);
    const r = { position: v3(t.position), rotation: q4(t.rotation), scale: v3(t.scale) };
    this.authoredCache.set(id, r);
    return r;
  }

  /** Live pose (gameplay-driven or authored). */
  pose(id: string): Pose | null {
    const l = this.live.get(id);
    if (l) return l;
    const a = this.authored(id);
    return a ? { position: a.position, rotation: a.rotation } : null;
  }

  entityPosition(id: string): V3 | null {
    const p = this.pose(id);
    return p ? v3(p.position) : null;
  }

  /**
   * Closest point of the entity's (live-posed, scaled) bounds to `from`: the point interaction
   * reach is measured to, so long bridges and big creatures are usable from any side.
   */
  reachPoint(id: string, from: V3): V3 | null {
    const e = this.entity(id);
    const p = this.pose(id);
    if (!e || !p) return null;
    const s = this.authored(id)?.scale ?? [1, 1, 1];
    const local = qrotate(qconj(p.rotation), [from[0] - p.position[0], from[1] - p.position[1], from[2] - p.position[2]]);
    const b = e.bounds;
    const c: V3 = [0, 1, 2].map((k) => {
      const lo = Math.min((b.min[k] as number) * (s[k] as number), (b.max[k] as number) * (s[k] as number));
      const hi = Math.max((b.min[k] as number) * (s[k] as number), (b.max[k] as number) * (s[k] as number));
      return Math.max(lo, Math.min(hi, local[k] as number));
    }) as V3;
    const w = qrotate(p.rotation, c);
    return [p.position[0] + w[0], p.position[1] + w[1], p.position[2] + w[2]];
  }

  entityTags(id: string): readonly string[] {
    return getEntity(this.state, id)?.tags ?? this.spawned.get(id)?.entity.tags ?? [];
  }

  private entity(id: string): Entity | undefined {
    return getEntity(this.state, id) ?? this.spawned.get(id)?.entity;
  }

  /** Entity + descendants (prefab parts), parents first. */
  descendants(id: string): string[] {
    const c = this.descCache.get(id);
    if (c) return c;
    const out: string[] = [];
    if (this.spawned.has(id)) out.push(id);
    else if (getEntity(this.state, id)) {
      const stack = [id];
      for (let g = 0; stack.length && g < 4096; g++) {
        const cur = stack.shift() as string;
        out.push(cur);
        for (const ch of [...childrenOf(this.state, cur)].sort()) stack.push(ch);
      }
    }
    this.descCache.set(id, out);
    return out;
  }

  private anchorOwner(id: string, name: string): { id: string; local: V3; level: boolean } | null {
    const key = `${id}|${name}`;
    if (this.anchorOwnerCache.has(key)) return this.anchorOwnerCache.get(key) as { id: string; local: V3; level: boolean } | null;
    const desc = this.descendants(id);
    let found: { id: string; local: V3; level: boolean } | null = null;
    const lvl = (eid: string) => this.entityTags(eid).includes("seat") || this.entityTags(eid).includes("gondola");
    // Live anchors ride on parts: prefer a descendant carrying the same anchor name.
    for (const d of desc.slice(1)) {
      const a = this.entity(d)?.anchors[name];
      if (a) {
        found = { id: d, local: v3(a.position), level: lvl(d) };
        break;
      }
    }
    const own = this.entity(id)?.anchors[name];
    if (!found && own) {
      found = { id, local: v3(own.position), level: false };
      // A rest-pose copy on the root: find a part anchor at the same authored world spot.
      const aw = this.anchorWorld(id, v3(own.position), this.authoredPose(id), this.authored(id)?.scale ?? [1, 1, 1]);
      for (const d of desc.slice(1)) {
        const anchors = this.entity(d)?.anchors ?? {};
        for (const [, a] of Object.entries(anchors).sort((x, y) => natural(x[0], y[0]))) {
          const dw = this.anchorWorld(d, v3(a.position), this.authoredPose(d), this.authored(d)?.scale ?? [1, 1, 1]);
          if (dist(aw, dw) < 0.6) {
            found = { id: d, local: v3(a.position), level: lvl(d) };
            break;
          }
        }
        if (found.id !== id) break;
      }
    }
    this.anchorOwnerCache.set(key, found);
    return found;
  }

  private authoredPose(id: string): Pose {
    const a = this.authored(id);
    return a ? { position: a.position, rotation: a.rotation } : { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  }

  private anchorWorld(_id: string, local: V3, pose: Pose, scale: V3): V3 {
    const o = qrotate(pose.rotation, [local[0] * scale[0], local[1] * scale[1], local[2] * scale[2]]);
    return [pose.position[0] + o[0], pose.position[1] + o[1], pose.position[2] + o[2]];
  }

  anchorPosition(id: string, anchor: string): V3 | null {
    const o = this.anchorOwner(id, anchor);
    if (!o) return null;
    const live = this.pose(o.id);
    if (!live) return null;
    const scale = this.authored(o.id)?.scale ?? [1, 1, 1];
    const rot = o.level ? this.authoredPose(o.id).rotation : live.rotation;
    return this.anchorWorld(o.id, o.local, { position: live.position, rotation: rot }, scale);
  }

  anchorNames(id: string): string[] {
    return [...new Set(this.descendants(id).flatMap((d) => Object.keys(this.entity(d)?.anchors ?? {})))].sort(natural);
  }

  childId(id: string, key: string): string | null {
    const c = prefabChildId(id, key);
    return this.hasEntity(c) ? c : null;
  }

  isWithin(id: string, rootId: string): boolean {
    if (id === rootId) return true;
    let cur = getEntity(this.state, id)?.parent ?? null;
    for (let g = 0; cur !== null && g < 64; g++) {
      if (cur === rootId) return true;
      cur = getEntity(this.state, cur)?.parent ?? null;
    }
    return false;
  }

  tagged(tag: string): string[] {
    const out: string[] = [];
    for (const id of Object.keys(this.state.entities)) if ((this.state.entities[id] as Entity).tags.includes(tag) && !this.removed.has(id)) out.push(id);
    for (const [id, s] of this.spawned) if (s.entity.tags.includes(tag) && !this.removed.has(id)) out.push(id);
    return out.sort();
  }

  near(pos: V3, radius: number, tag: string | null): string[] {
    const ids = tag !== null ? this.tagged(tag) : [...Object.keys(this.state.entities), ...this.spawned.keys()].filter((id) => !this.removed.has(id)).sort();
    return ids.filter((id) => {
      const p = this.entityPosition(id);
      return p !== null && dist(p, pos) <= radius;
    });
  }

  isRemoved(id: string): boolean {
    return this.removed.has(id);
  }

  isHiddenFor(id: string, userId: string | null): boolean {
    if (this.hiddenGlobal.has(id) || this.removed.has(id)) return true;
    return userId !== null && (this.playersById.get(userId)?.hidden.has(id) ?? false);
  }

  players(): readonly HostPlayer[] {
    return this.order.map((id) => this.playersById.get(id) as SessionPlayer);
  }

  player(id: string): SessionPlayer | null {
    return this.playersById.get(id) ?? null;
  }

  itemCount(userId: string, item: string): number {
    return this.playersById.get(userId)?.items.get(item) ?? 0;
  }

  prefabOf(id: string): string | null {
    return this.entity(id)?.assets.prefab?.id ?? null;
  }

  // =============================================================================================
  // GameHost: effects
  // =============================================================================================

  perform(op: HostOp): HostResult {
    switch (op.op) {
      case "spawn":
        return this.spawnEntity(op);
      case "move": {
        if (!this.hasEntity(op.id)) return { ok: false, reason: "missing" };
        const from = this.pose(op.id) as Pose;
        const to: Pose = { position: op.position, rotation: q4(from.rotation) };
        this.setMover(op.id, { tween: { startTick: this.tick, durationTicks: op.ticks, easing: op.easing, from, to }, periodic: null, hinge: null, releaseWhenDone: false });
        return { ok: true };
      }
      case "rotate": {
        if (!this.hasEntity(op.id)) return { ok: false, reason: "missing" };
        const base = this.authoredPose(op.id);
        const scale = this.authored(op.id)?.scale ?? [1, 1, 1];
        let pivot: V3 = [0, 0, 0];
        if (Array.isArray(op.pivot)) pivot = v3(op.pivot);
        else if (typeof op.pivot === "string") {
          const a = this.entity(op.id)?.anchors[op.pivot];
          if (a) pivot = v3(a.position);
        }
        pivot = [pivot[0] * scale[0], pivot[1] * scale[1], pivot[2] * scale[2]];
        const m = this.movers.get(op.id);
        const sameHinge = m?.hinge && m.hinge.axis.join() === op.axis.join() && m.hinge.pivot.join() === pivot.join();
        let fromDeg = 0;
        if (sameHinge && m?.tween?.angle) {
          const t = m.tween;
          const a = t.angle as NonNullable<KinematicTween["angle"]>;
          const u = t.durationTicks <= 0 ? 1 : clamp((this.tick - t.startTick) / t.durationTicks, 0, 1);
          fromDeg = tweenDone(t, this.tick) ? a.toDeg : a.fromDeg + (a.toDeg - a.fromDeg) * u;
        } else if (sameHinge && m?.hinge) fromDeg = m.hinge.deg;
        const from = this.pose(op.id) as Pose;
        const tween: KinematicTween = sameHinge || !m
          ? { startTick: this.tick, durationTicks: op.ticks, easing: op.easing, from, to: hingePose(base, op.axis, op.degrees, pivot), angle: { base, axis: op.axis, pivot, fromDeg, toDeg: op.degrees } }
          : { startTick: this.tick, durationTicks: op.ticks, easing: op.easing, from, to: hingePose(base, op.axis, op.degrees, pivot) };
        this.setMover(op.id, { tween, periodic: null, hinge: { axis: op.axis, pivot, deg: op.degrees }, releaseWhenDone: false });
        return { ok: true };
      }
      case "periodic": {
        if (!this.hasEntity(op.id)) return { ok: false, reason: "missing" };
        const periodic = { kind: op.kind, axis: op.axis, periodTicks: op.periodTicks, degrees: op.degrees, offset: op.offset, startTick: this.tick };
        this.setMover(op.id, { tween: null, periodic, hinge: null, releaseWhenDone: false });
        return { ok: true };
      }
      case "resetPose": {
        if (!this.hasEntity(op.id)) return { ok: false, reason: "missing" };
        if (op.ticks <= 0) {
          this.releaseTree(op.id);
          this.movers.delete(op.id);
          return { ok: true };
        }
        const from = this.pose(op.id) as Pose;
        this.setMover(op.id, { tween: { startTick: this.tick, durationTicks: op.ticks, easing: "easeInOut", from, to: this.authoredPose(op.id) }, periodic: null, hinge: null, releaseWhenDone: true });
        return { ok: true };
      }
      case "remove":
        return this.removeEntity(op.id);
      case "restore":
        if (this.spawned.has(op.id)) return { ok: true };
        for (const d of this.descendants(op.id)) {
          this.removed.delete(d);
          this.physics.setSuppressed(d, false);
        }
        this.globalVisVersion++;
        return { ok: true };
      case "visibility": {
        const ids = this.descendants(op.id);
        if (op.userId === null) {
          for (const d of ids) {
            if (op.visible) this.hiddenGlobal.delete(d);
            else this.hiddenGlobal.add(d);
          }
          this.globalVisVersion++;
        } else {
          const p = this.playersById.get(op.userId);
          if (!p) return { ok: false, reason: "missing" };
          for (const d of ids) {
            if (op.visible) p.hidden.delete(d);
            else p.hidden.add(d);
          }
          p.visVersion++;
        }
        return { ok: true };
      }
      case "weather":
        this.envOverlay.weather = { kind: op.kind, intensity: op.intensity };
        this.applyEnv();
        return { ok: true };
      case "lakeFrozen":
        this.envOverlay.lakeFrozen = op.frozen;
        this.applyEnv();
        return { ok: true };
      case "timeOfDay":
        this.envOverlay.timeOfDay = op.hours;
        this.envVersion++;
        return { ok: true };
      case "emit":
        this.pushEvent(op.event);
        return { ok: true };
      case "flight": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        p.flight = op.allowed;
        return { ok: true };
      }
      case "item": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        const n = Math.max(0, (p.items.get(op.item) ?? 0) + op.delta);
        if (n === 0) p.items.delete(op.item);
        else p.items.set(op.item, n);
        p.invVersion++;
        return { ok: true };
      }
      case "mount":
        return this.mountPlayer(op.userId, op.id);
      case "dismount":
        return this.dismountPlayer(op.userId, op.reason);
      case "teleport": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        if (p.mountedOn) this.dismountPlayer(p.id, "safety");
        const safe = this.safePoint(op.position);
        p.pendingChar = teleportCharacter(p.pendingChar ?? p.char ?? createCharacterState(safe), safe, op.yaw ?? undefined);
        p.position = safe;
        p.impulse = null;
        p.relocatedTick = this.tick;
        return { ok: true };
      }
      case "respawn": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        if (p.mountedOn) this.dismountPlayer(p.id, "safety");
        const at = this.safePoint(op.position ?? this.respawnPointOf(p));
        const c = teleportCharacter(p.pendingChar ?? p.char ?? createCharacterState(at), at);
        c.flying = false;
        c.swimming = false;
        p.pendingChar = c;
        p.position = at;
        p.impulse = null;
        p.relocatedTick = this.tick;
        return { ok: true };
      }
      case "respawnPoint": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        p.respawn = op.position;
        return { ok: true };
      }
      case "impulse": {
        const p = this.playersById.get(op.userId);
        if (!p || p.mountedOn) return { ok: false, reason: "missing" };
        // A respawn / teleport this tick or the previous one (the same contact can reach several
        // behaviours, e.g. a hammer's swing knockback and the course's hazard respawn, in either order,
        // and event delivery may lag a tick) wins: the relocated player is not flung from the new spot.
        if (this.tick - p.relocatedTick <= 1) return { ok: true };
        p.impulse = [clamp(op.velocity[0], -30, 30), clamp(op.velocity[1], -30, 30), clamp(op.velocity[2], -30, 30)];
        return { ok: true };
      }
      case "speed": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        p.speed = { mul: op.multiplier, until: this.tick + op.ticks };
        return { ok: true };
      }
      case "effect": {
        const p = this.playersById.get(op.userId);
        if (!p) return { ok: false, reason: "missing" };
        if (op.effect === "slick") {
          // Slick hits everyone else (unless shielded).
          for (const q of this.playersById.values()) if (q.id !== p.id && !((q.effects.get("shield") ?? -1) > this.tick)) q.effects.set("slick", this.tick + op.ticks);
        } else p.effects.set(op.effect, this.tick + op.ticks);
        this.pushEvent({ type: "effect", userId: p.id, effect: op.effect, durationMs: Math.round((op.ticks / this.tickHz) * 1000) });
        return { ok: true };
      }
      case "npc": {
        const a = this.ensureActor(op.id, "npc");
        if (!a) return { ok: false, reason: "missing" };
        a.mode = op.mode;
        if (op.mode.kind !== "idle" && a.def?.model === "flyer") a.flying = true;
        return { ok: true };
      }
      case "react": {
        const a = this.ensureActor(op.id, "npc");
        if (!a) return { ok: false, reason: "missing" };
        a.react = { radius: op.radius, reaction: op.reaction };
        return { ok: true };
      }
      case "disposition": {
        const a = this.ensureActor(op.id, "npc");
        if (!a) return { ok: false, reason: "missing" };
        a.hostile = op.hostile;
        return { ok: true };
      }
      case "mountable": {
        const a = this.ensureActor(op.id, op.model);
        if (!a) return { ok: false, reason: "missing" };
        // Vehicle preset (tractor, sports car, boat, plane...): same model, its own tuning. Never
        // swapped under a rider; a re-attached behaviour with another kind applies on the next ride.
        if (a.riders.every((r) => r === null)) {
          const preset = op.preset ? vehiclePreset(op.preset) : null;
          a.model = op.model;
          a.def = preset && preset.model === op.model ? preset.def : this.defFor(op.model);
        }
        this.configureMount(op.id, op.seat, op.model === "seat" ? Math.max(1, op.seats) : 1);
        return { ok: true };
      }
      case "spawnPoint":
        if (!this.hasEntity(op.id)) return { ok: false, reason: "missing" };
        this.spawnSlots.set(op.id, { id: op.id, anchorPrefix: op.anchorPrefix, vehicle: op.vehicle });
        return { ok: true };
    }
  }

  private pushEvent(e: GameEvent): void {
    this.events.push(e);
    if (this.events.length > 2048) this.events.splice(0, this.events.length - 2048);
  }

  private applyEnv(): void {
    const o = this.envOverlay;
    const overlay: { weather?: { kind: "clear" | "rain" | "snow" | "fog"; intensity: number }; lakeFrozen?: boolean | "auto" } = {};
    if (o.weather) overlay.weather = o.weather;
    if (o.lakeFrozen !== undefined) overlay.lakeFrozen = o.lakeFrozen;
    const r = this.physics.setEnvironmentOverlay(Object.keys(overlay).length ? overlay : null);
    // Characters on thawing ice were relocated by the physics world; adopt the registry positions.
    for (const id of r.relocated) {
      const p = this.playersById.get(id);
      const c = this.physics.getCharacter(id);
      if (p && c) {
        p.pendingChar = teleportCharacter(p.pendingChar ?? p.char ?? createCharacterState(v3(c.position)), v3(c.position));
        p.position = v3(c.position);
      }
    }
    this.envVersion++;
  }

  /** Effective transient environment overlay for replication (null fields = authored). */
  environmentOverlay(): { version: number; weather: { kind: string; intensity: number } | null; lakeFrozen: boolean; timeOfDay: number | null } {
    return { version: this.envVersion, weather: this.envOverlay.weather ?? null, lakeFrozen: this.physics.isFrozen, timeOfDay: this.envOverlay.timeOfDay ?? null };
  }

  private setMover(id: string, m: Omit<Mover, "id">): void {
    this.movers.set(id, { id, ...m });
  }

  private spawnEntity(op: Extract<HostOp, { op: "spawn" }>): HostResult {
    const id = `rt-${++this.spawnSeq}`;
    const t = (this.opts.spawnTemplate ?? defaultSpawnTemplate)(op.prefab);
    let pos = op.position;
    if (op.snap) {
      const hit = this.physics.raycast([pos[0], pos[1] + 3, pos[2]], [0, -1, 0], 30);
      if (hit) pos = [pos[0], hit.point[1], pos[2]];
    }
    const e = syntheticEntity(id, op.prefab, t, pos, op.yaw, op.tags);
    const pose: Pose = { position: pos, rotation: q4(e.transform.rotation) };
    this.spawned.set(id, { prefab: op.prefab, entity: e, pose });
    this.descCache.delete(id);
    if (e.collision.shape.kind !== "none") this.physics.upsertEntity(e, e.transform, { runtime: true });
    if (op.npc) {
      const a = this.ensureActor(id, "npc");
      if (a) {
        a.hostile = op.npc.hostile;
        a.flying = op.npc.flying;
      }
    }
    this.dynamic.upsert(this.dynObj(id, op.npc ? "npc" : PICKUP_PREFABS.has(op.prefab) ? "pickup" : VEHICLE_PREFABS.has(op.prefab) ? "vehicle" : "spawned", pose, op.prefab));
    return { ok: true, id };
  }

  private removeEntity(id: string): HostResult {
    const s = this.spawned.get(id);
    if (s) {
      for (const p of this.playersById.values()) if (p.mountedOn === id) this.dismountPlayer(p.id, "round");
      this.physics.removeEntity(id);
      this.spawned.delete(id);
      this.actors.delete(id);
      this.movers.delete(id);
      this.live.delete(id);
      this.descCache.delete(id);
      this.dynamic.remove(id);
      return { ok: true };
    }
    if (!getEntity(this.state, id)) return { ok: false, reason: "missing" };
    // Authored entities are never deleted by gameplay: hide them and switch their colliders off for the round.
    for (const d of this.descendants(id)) {
      this.removed.add(d);
      this.physics.setSuppressed(d, true);
    }
    for (const p of this.playersById.values()) if (p.mountedOn && this.isWithin(p.mountedOn, id)) this.dismountPlayer(p.id, "round");
    this.globalVisVersion++;
    return { ok: true };
  }

  // =============================================================================================
  // Movers / actors
  // =============================================================================================

  /** Drive an entity and its prefab parts rigidly to `pose` (colliders follow at the next physics step). */
  private driveTree(rootId: string, pose: Pose): void {
    const ra = this.authoredPose(rootId);
    const dq = qmul(pose.rotation, qconj(ra.rotation));
    for (const d of this.descendants(rootId)) {
      if (d !== rootId && this.movers.has(d)) continue;
      let live: Pose;
      if (d === rootId) live = { position: v3(pose.position), rotation: q4(pose.rotation) };
      else {
        const da = this.authoredPose(d);
        const off = qrotate(dq, [da.position[0] - ra.position[0], da.position[1] - ra.position[1], da.position[2] - ra.position[2]]);
        live = { position: [pose.position[0] + off[0], pose.position[1] + off[1], pose.position[2] + off[2]], rotation: qmul(dq, da.rotation) };
      }
      this.live.set(d, live);
      const s = this.spawned.get(d);
      if (s) s.pose = live;
      if (this.physics.hasEntity(d)) this.physics.setKinematicTarget(d, live);
    }
  }

  private releaseTree(rootId: string): void {
    for (const d of this.descendants(rootId)) {
      if (d !== rootId && this.movers.has(d)) continue;
      this.live.delete(d);
      this.physics.releaseKinematic(d);
    }
    this.dynamic.remove(rootId);
  }

  private defFor(model: MountModel | "npc"): MountDef | null {
    switch (model) {
      case "dragon":
        return DRAGON_DEF;
      case "horse":
        return HORSE_DEF;
      case "kart":
        return KART_DEF;
      case "hoverKart":
        return { ...KART_DEF, maxSpeed: 19, boostSpeed: 26, grip: 8 };
      case "boat":
        return { ...HORSE_DEF, walkSpeed: 5, runSpeed: 8, jumpHeight: 0.3 };
      default:
        return null;
    }
  }

  private ensureActor(id: string, model: MountModel | "npc"): Actor | null {
    if (!this.hasEntity(id)) return null;
    let a = this.actors.get(id);
    const p = this.pose(id) as Pose;
    if (!a) {
      const yaw = yawDegFromQuat(p.rotation);
      a = {
        id,
        model,
        def: this.defFor(model),
        seat: "seat",
        riders: [null],
        mount: null,
        npc: createNpcState(v3(p.position), yaw),
        mode: { kind: "idle" },
        hostile: false,
        react: null,
        flying: false,
        prevPos: v3(p.position),
      };
      a.npc.grounded = true;
      this.actors.set(id, a);
    } else if (model !== "npc" && a.model === "npc") {
      a.model = model;
      a.def = this.defFor(model);
    }
    return a;
  }

  /** Configure an actor as rideable (called through the `mountable` op; seat / seats are set here). */
  configureMount(id: string, seat: string, seats: number): void {
    const a = this.actors.get(id);
    if (!a) return;
    a.seat = seat;
    if (a.riders.length !== Math.max(1, seats)) a.riders = new Array(Math.max(1, seats)).fill(null);
  }

  private seatAnchorName(a: Actor, i: number): string {
    return a.model === "seat" && a.riders.length > 1 ? `${a.seat}${i + 1}` : a.seat;
  }

  private seatPosition(a: Actor, i: number, pose?: Pose): V3 {
    if (pose) {
      const own = this.entity(a.id)?.anchors[this.seatAnchorName(a, i)];
      if (own) return this.anchorWorld(a.id, v3(own.position), pose, this.authored(a.id)?.scale ?? [1, 1, 1]);
      return [pose.position[0], pose.position[1] + 1, pose.position[2]];
    }
    return this.anchorPosition(a.id, this.seatAnchorName(a, i)) ?? (() => {
      const p = this.entityPosition(a.id) ?? [0, 0, 0];
      return [p[0], p[1] + 1, p[2]] as V3;
    })();
  }

  /** Half the sideways (local x) extent of an entity's own bounds, scaled; dismount steps off past it. */
  private halfWidth(id: string): number {
    const e = this.entity(id);
    if (!e) return 0;
    const sx = Math.abs(this.authored(id)?.scale[0] ?? 1);
    return Math.min(6, Math.max(Math.abs(e.bounds.min[0]), Math.abs(e.bounds.max[0])) * sx);
  }

  private excludeFor(a: Actor): string[] {
    return this.descendants(a.id);
  }

  private mountPlayer(userId: string, id: string): HostResult {
    const p = this.playersById.get(userId);
    if (!p || !p.connected) return { ok: false, reason: "missing" };
    const a = this.actors.get(id) ?? [...this.actors.values()].find((x) => this.isWithin(id, x.id));
    if (!a || a.model === "npc") return { ok: false, reason: "notAllowed" };
    if (p.mountedOn) return { ok: false, reason: p.mountedOn === a.id ? "occupied" : "notAllowed" };
    const free = a.riders.findIndex((r) => r === null);
    if (free < 0) return { ok: false, reason: "occupied" };
    const char = p.pendingChar ?? p.char ?? createCharacterState(p.position);
    if (a.def) {
      const pose = this.pose(a.id) as Pose;
      const airborne = a.def.model === "flyer" && a.flying && !a.npc.grounded;
      a.mount = createMountState(a.def, v3(pose.position), yawDegFromQuat(pose.rotation), airborne);
      a.mount.riderId = userId;
    }
    a.riders[free] = userId;
    p.mountedOn = a.id;
    p.seat = free;
    const seat = this.seatPosition(a, free);
    const c = teleportCharacter(char, seat, a.mount?.yaw ?? char.yaw);
    c.mountId = a.id;
    c.flying = false;
    p.pendingChar = c;
    p.position = seat;
    this.pushEvent({ type: "mount", entityId: a.id, riderId: userId, userId });
    this.runtime.dispatch({ type: "mounted", entity: a.id, player: userId });
    return { ok: true };
  }

  private dismountPlayer(userId: string, reason: "player" | "disconnect" | "round" | "safety"): HostResult {
    const p = this.playersById.get(userId);
    if (!p || !p.mountedOn) return { ok: false, reason: "missing" };
    const a = this.actors.get(p.mountedOn);
    const char = p.pendingChar ?? p.char ?? createCharacterState(p.position);
    let out: CharacterState;
    if (a) {
      const pose = this.pose(a.id) as Pose;
      const ms: MountState = a.mount ?? createMountState(a.def ?? HORSE_DEF, v3(this.seatPosition(a, p.seat)), yawDegFromQuat(pose.rotation), false);
      if (!a.mount) ms.grounded = true;
      // Step off beside the body: at least half its real width (big vehicles), not just the collision radius.
      const def = a.def ? { ...a.def, radius: Math.max(a.def.radius, this.halfWidth(a.id)) } : null;
      const r = dismountRider(this.physics, { ...char, mountId: null }, ms, { excludeIds: this.excludeFor(a), ...(def ? { def } : {}) });
      out = r.character;
      if (r.spot === "none") out = teleportCharacter(out, this.physics.safeSpawn());
      a.riders[p.seat] = null;
      if (a.mount && a.riders[0] === null) {
        // Hand the body back to the NPC controller where it is (a flyer keeps flying, never strands a rider).
        a.npc = { ...createNpcState(v3(a.mount.position), a.mount.yaw), grounded: a.mount.grounded };
        a.flying = a.def?.model === "flyer" && !a.mount.grounded;
        a.mount = null;
      }
    } else out = teleportCharacter(char, this.physics.safeSpawn());
    out.mountId = null;
    out.flying = false;
    p.mountedOn = null;
    p.pendingChar = out;
    p.position = v3(out.position);
    this.pushEvent({ type: "dismount", entityId: a?.id ?? "", riderId: userId, userId, reason });
    if (a) this.runtime.dispatch({ type: "dismounted", entity: a.id, player: userId });
    return { ok: true };
  }

  private safePoint(p: V3): V3 {
    if (this.physics.isCapsuleFree(p, DEFAULT_CHARACTER_PARAMS)) {
      const w = this.physics.liquidLevelAt(p[0], p[2]);
      if (w === null || p[1] >= w - DEFAULT_CHARACTER_PARAMS.wadeDepth) return p;
    }
    const q = this.physics.closestWalkablePoint(p, { size: DEFAULT_CHARACTER_PARAMS });
    return q ? v3(q) : this.physics.safeSpawn();
  }

  private respawnPointOf(p: SessionPlayer): V3 {
    if (p.respawn) return p.respawn;
    const last = this.round.lastCheckpointOf(p.id);
    if (last && this.round.phase === "active") return this.anchorPosition(last, "respawn") ?? (this.entityPosition(last) as V3);
    const slots = this.slots();
    if (slots.length) {
      const i = Math.max(0, this.order.indexOf(p.id)) % slots.length;
      return (slots[i] as { position: V3 }).position;
    }
    return v3(this.physics.safeSpawn());
  }

  /** Spawn slots in order (registered spawn points / start grids, then rules.spawnPoints). */
  slots(): { position: V3; yaw: number; vehicle: string | null }[] {
    const out: { position: V3; yaw: number; vehicle: string | null }[] = [];
    for (const reg of [...this.spawnSlots.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (!this.hasEntity(reg.id)) continue;
      const names = this.anchorNames(reg.id).filter((n) => (reg.anchorPrefix === null ? /^(start|spawn|slot)\d+$/.test(n) : n.startsWith(reg.anchorPrefix)));
      const pose = this.pose(reg.id) as Pose;
      const yaw = yawDegFromQuat(pose.rotation);
      if (names.length) for (const n of names) out.push({ position: this.anchorPosition(reg.id, n) as V3, yaw, vehicle: reg.vehicle });
      else out.push({ position: v3(pose.position), yaw, vehicle: reg.vehicle });
    }
    for (const id of this.round.rules.spawnPoints) {
      if (this.spawnSlots.has(id) || !this.hasEntity(id)) continue;
      const pose = this.pose(id) as Pose;
      out.push({ position: v3(pose.position), yaw: yawDegFromQuat(pose.rotation), vehicle: null });
    }
    return out;
  }

  // =============================================================================================
  // Players
  // =============================================================================================

  addPlayer(id: string, o: { role?: Role; position?: V3; connected?: boolean } = {}): SessionPlayer {
    let p = this.playersById.get(id);
    if (!p) {
      p = {
        id,
        role: o.role ?? "player",
        team: null,
        position: o.position ?? v3(this.physics.spawnPoint),
        mountedOn: null,
        connected: o.connected ?? true,
        char: null,
        pendingChar: null,
        flight: null,
        speed: null,
        effects: new Map(),
        items: new Map(),
        invVersion: 1,
        hidden: new Set(),
        visVersion: 1,
        respawn: null,
        impulse: null,
        relocatedTick: -1000,
        lastInteractTick: -1000,
        touching: new Set(),
        seat: 0,
      };
      this.playersById.set(id, p);
      this.order.push(id);
      this.round.addPlayer(id);
      this.runtime.dispatch({ type: "playerJoin", entity: null, player: id });
    } else {
      if (o.role) p.role = o.role;
      if (o.connected !== undefined) p.connected = o.connected;
    }
    return p;
  }

  setRole(id: string, role: Role): void {
    const p = this.playersById.get(id);
    if (p) p.role = role;
  }

  /** Connection lost / regained. A lost rider is released safely (never stranded mid-air). */
  setConnected(id: string, connected: boolean): void {
    const p = this.playersById.get(id);
    if (!p || p.connected === connected) return;
    if (!connected && p.mountedOn) this.dismountPlayer(id, "disconnect");
    p.connected = connected;
  }

  removePlayer(id: string): void {
    const p = this.playersById.get(id);
    if (!p) return;
    if (p.mountedOn) this.dismountPlayer(id, "disconnect");
    this.playersById.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.round.removePlayer(id);
    this.runtime.dispatch({ type: "playerLeave", entity: null, player: id });
  }

  /** Flight permission for a player: gameplay grant overlay, else the room's rule-derived value. */
  canFly(id: string, base: boolean): boolean {
    const f = this.playersById.get(id)?.flight;
    return f === null || f === undefined ? base : f;
  }

  /** Speed multiplier currently applied (1 = none). */
  speedOf(id: string): number {
    const s = this.playersById.get(id)?.speed;
    return s && s.until > this.tick ? s.mul : 1;
  }

  private paramsFor(p: SessionPlayer, base: CharacterParams): CharacterParams {
    const m = this.speedOf(p.id);
    if (m === 1) return base;
    return { ...base, walkSpeed: base.walkSpeed * m, sprintSpeed: base.sprintSpeed * m, flySpeed: base.flySpeed * m, flySprintSpeed: base.flySprintSpeed * m, swimSpeed: base.swimSpeed * m, maxHorizontalSpeed: base.maxHorizontalSpeed * Math.max(1, m) };
  }

  /** Pending server-side override (teleport, mount, dismount, respawn) to apply before the next step. */
  takeOverride(id: string): CharacterState | null {
    const p = this.playersById.get(id);
    if (!p || !p.pendingChar) return null;
    const c = p.pendingChar;
    p.pendingChar = null;
    p.char = c;
    p.position = v3(c.position);
    return c;
  }

  /**
   * Advance one player by `dt` (replaces the room's direct `stepCharacter`): applies pending
   * overrides, countdown freeze, mount steering / seating, speed and flight overlays, kill-plane
   * respawn at the round respawn point.
   */
  stepPlayer(id: string, char: CharacterState, input: MoveInput, dt: number, o: { canFly: boolean; params?: CharacterParams }): CharacterState {
    const p = this.playersById.get(id) ?? this.addPlayer(id);
    let c = p.pendingChar ?? char;
    p.pendingChar = null;
    let inp = input;
    if (this.freeze && this.round.phase === "countdown") inp = { ...ZERO_INPUT, yawDeg: input.yawDeg };
    if (p.mountedOn) {
      const a = this.actors.get(p.mountedOn);
      if (a) {
        c = this.stepRider(p, a, c, inp, dt);
        p.char = c;
        p.position = v3(c.position);
        return c;
      }
      p.mountedOn = null;
      c = { ...c, mountId: null };
    }
    if (p.impulse) {
      c = { ...c, velocity: [c.velocity[0] + p.impulse[0], c.velocity[1] + p.impulse[1], c.velocity[2] + p.impulse[2]], grounded: false };
      p.impulse = null;
    }
    const params = this.paramsFor(p, o.params ?? DEFAULT_CHARACTER_PARAMS);
    let next = stepCharacter(this.physics, c, inp, dt, { params, canFly: this.canFly(id, o.canFly), excludeIds: [] });
    // stepCharacter rescues kill-plane falls to the world spawn itself; redirect that to the
    // gameplay respawn point (last validated checkpoint / respawn pad / spawn slot).
    const fell = next.teleports > c.teleports && c.position[1] + Math.min(0, c.velocity[1]) * dt < this.physics.killPlaneY + 1;
    if (fell || next.position[1] < this.physics.killPlaneY) {
      const at = this.safePoint(this.respawnPointOf(p));
      next = teleportCharacter(next, at);
      next.flying = false;
      next.swimming = false;
    }
    p.char = next;
    p.position = v3(next.position);
    return next;
  }

  private stepRider(p: SessionPlayer, a: Actor, c: CharacterState, inp: MoveInput, dt: number): CharacterState {
    if (a.def && a.mount && a.riders[0] === p.id) {
      let def = a.def;
      if ((p.effects.get("slick") ?? -1) > this.tick && def.model === "vehicle") def = { ...def, grip: def.grip * 0.15 };
      const boosting = (p.effects.get("boost") ?? -1) > this.tick;
      const minp = boosting ? { ...inp, sprint: true } : inp;
      a.mount = stepMount(this.physics, def, a.mount, minp, dt, { excludeIds: this.excludeFor(a) });
      const pose: Pose = { position: v3(a.mount.position), rotation: quatFromYawDeg(a.mount.yaw) };
      this.driveTree(a.id, pose);
      a.npc.position = v3(a.mount.position);
      a.npc.yaw = a.mount.yaw;
      const seat = this.seatPosition(a, 0, pose);
      return { ...seatRider(c, a.mount, seat), mountId: a.id };
    }
    // Passenger / ride seat: carried by the (possibly moving) seat anchor; jump alights.
    if (inp.jump && !c.jumpHeld && a.model === "seat") {
      this.dismountPlayer(p.id, "player");
      const out = p.pendingChar ?? c;
      p.pendingChar = null;
      return { ...out, jumpHeld: true };
    }
    const seat = this.seatPosition(a, p.seat);
    const prev = c.position;
    return { ...c, position: seat, velocity: [(seat[0] - prev[0]) / dt, (seat[1] - prev[1]) / dt, (seat[2] - prev[2]) / dt], grounded: false, flying: false, mountId: a.id, jumpHeld: inp.jump, platformId: null, platformLocal: null };
  }

  // =============================================================================================
  // Per-tick hooks
  // =============================================================================================

  /** Before `physics.step()`: advance tweens / periodic movers and unridden NPC actors. */
  beforePhysics(): void {
    const t = this.tick + 1;
    for (const id of [...this.movers.keys()].sort()) {
      const m = this.movers.get(id) as Mover;
      if (this.removed.has(id)) continue;
      if (m.periodic) {
        const per = m.periodic;
        const base = this.authoredPose(id);
        const pose = per.kind === "spin" && per.periodTicks < 0
          ? hingePose(base, per.axis, -360 * (((t - per.startTick) % -per.periodTicks) / -per.periodTicks))
          : periodicPose(base, per.kind, { axis: per.axis, periodTicks: Math.abs(per.periodTicks), degrees: per.degrees, offset: per.offset }, t - per.startTick);
        this.driveTree(id, pose);
      } else if (m.tween) {
        this.driveTree(id, poseAt(m.tween, t));
        if (tweenDone(m.tween, t)) {
          if (m.releaseWhenDone) {
            this.releaseTree(id);
            this.movers.delete(id);
          } else if (m.hinge && m.tween.angle) m.hinge.deg = m.tween.angle.toDeg;
        }
      }
    }
    for (const id of [...this.actors.keys()].sort()) {
      const a = this.actors.get(id) as Actor;
      if (this.removed.has(id)) continue;
      if (a.mount && a.riders[0] !== null) continue; // ridden: stepped with the rider
      this.stepActor(a);
    }
  }

  private stepActor(a: Actor): void {
    const dt = 1 / this.tickHz;
    const flyer = a.def?.model === "flyer";
    const size = flyer ? { radius: DRAGON_DEF.radius, halfHeight: 0 } : a.def && a.def.model !== "flyer" ? { radius: a.def.radius, halfHeight: a.def.halfHeight } : { radius: 0.35, halfHeight: 0.55 };
    const ex = this.excludeFor(a);
    const pos = a.npc.position;
    let desired: V3 = [0, 0, 0];
    const speedCap = (s: number) => s;
    switch (a.mode.kind) {
      case "idle":
        if (flyer && a.flying) {
          // Descend gently until landed.
          const hit = this.physics.raycast([pos[0], pos[1] + 0.2, pos[2]], [0, -1, 0], 200, { excludeIds: ex });
          if (hit && hit.distance < 0.35) a.flying = false;
          desired = [0, a.flying ? -3 : 0, 0];
        }
        break;
      case "path": {
        const r = followPath(a.npc, { points: a.mode.points, loop: a.mode.loop }, { maxSpeed: speedCap(a.mode.speed), flying: a.flying });
        a.npc.waypoint = r.waypoint;
        a.npc.laps = r.laps;
        desired = r.velocity;
        break;
      }
      case "orbit":
        desired = orbit(pos, { centre: a.mode.centre, radius: a.mode.radius, altitude: a.mode.altitude, speed: a.mode.speed, clockwise: a.mode.clockwise });
        if (!a.flying) desired[1] = 0;
        break;
      case "follow": {
        const tp = this.playersById.get(a.mode.playerId);
        if (tp?.connected) desired = followEntity(pos, tp.position, a.mode.distance, { maxSpeed: a.mode.speed, flying: a.flying });
        break;
      }
    }
    if (a.react && a.react.reaction !== "none") {
      let best: SessionPlayer | null = null;
      let bd = a.react.radius;
      for (const pid of this.order) {
        const p = this.playersById.get(pid) as SessionPlayer;
        if (!p.connected) continue;
        const d = dist(p.position, pos);
        if (d <= bd) {
          bd = d;
          best = p;
        }
      }
      if (best) {
        if (a.react.reaction === "approach") desired = seek(pos, best.position, { maxSpeed: 3, arriveRadius: 1.5 }).velocity;
        else if (a.react.reaction === "flee") {
          const away: V3 = [pos[0] * 2 - best.position[0], pos[1], pos[2] * 2 - best.position[2]];
          desired = seek(pos, away, { maxSpeed: 4, arriveRadius: 0 }).velocity;
        } else desired = [0, desired[1], 0];
        if (a.react.reaction === "face") a.npc.yaw = (Math.atan2(best.position[0] - pos[0], best.position[2] - pos[2]) * 180) / Math.PI;
      }
    }
    if (a.hostile) {
      for (const pid of this.order) {
        const p = this.playersById.get(pid) as SessionPlayer;
        if (!p.connected || p.mountedOn) continue;
        const d = dist(p.position, pos);
        if (d < size.radius + 0.9 && !p.impulse && this.tick - p.relocatedTick > 1) {
          const dx = (p.position[0] - pos[0]) / (d || 1);
          const dz = (p.position[2] - pos[2]) / (d || 1);
          p.impulse = [dx * 8, 5, dz * 8];
          this.pushEvent({ type: "effect", userId: p.id, effect: "hit", durationMs: 300 });
        }
      }
    }
    if (!a.flying && (desired[0] !== 0 || desired[2] !== 0)) desired = avoidObstacles(this.physics, pos, desired, { radius: size.radius, excludeIds: ex });
    const moving = desired[0] !== 0 || desired[1] !== 0 || desired[2] !== 0 || !a.npc.grounded || this.live.has(a.id);
    if (!moving) return;
    a.prevPos = v3(pos);
    a.npc = stepNpc(this.physics, a.npc, desired, dt, { size, flying: a.flying, excludeIds: ex, turnRateDeg: flyer ? 90 : 360 });
    this.driveTree(a.id, { position: v3(a.npc.position), rotation: quatFromYawDeg(a.npc.yaw) });
  }

  /** Trigger enter / leave from the room's tracker (subject = player id). */
  onTrigger(ev: TriggerEvent): void {
    const p = this.playersById.get(ev.subjectId);
    if (!p) return;
    if (p.role === "spectator" && ev.type === "enter") return; // observers never reach checkpoints / zones
    if (this.removed.has(ev.triggerId) || p.hidden.has(ev.triggerId)) {
      if (ev.type === "enter") return;
    }
    if (ev.type === "enter") {
      const cp = this.checkpointOwner(ev.triggerId);
      if (cp) this.checkpoint(p.id, cp);
    }
    this.runtime.dispatch({ type: ev.type === "enter" ? "triggerEnter" : "triggerLeave", entity: ev.triggerId, player: p.id });
  }

  private checkpointOwner(id: string): string | null {
    if (this.round.checkpointReg(id)) return id;
    for (const cid of this.round.sequence().ids) if (this.isWithin(id, cid)) return cid;
    return null;
  }

  /** A player reached a checkpoint entity (validated: order, plausibility, phase). */
  checkpoint(userId: string, entityId: string): void {
    const r = this.round.checkpoint(userId, entityId, this.tick);
    if (!r.ok && r.reason !== "noRound") this.pushEvent({ type: "refused", targetId: entityId, reason: r.reason === "tooFast" ? "tooFast" : "wrongOrder", userId });
  }

  /**
   * Interaction request (the room already validated reach). Returns false when nothing on the
   * target reacts to interaction.
   */
  interact(userId: string, targetId: string): { ok: boolean; reason?: "cooldown" | "notAllowed" | "missing" } {
    const p = this.playersById.get(userId);
    // Spectators observe only: they never claim pickups or trigger interact rules.
    if (!p || !p.connected || p.role === "spectator") return { ok: false, reason: "notAllowed" };
    if (!this.hasEntity(targetId) || this.isHiddenFor(targetId, userId)) return { ok: false, reason: "missing" };
    if (this.tick - p.lastInteractTick < Math.round(this.tickHz * 0.25)) {
      this.pushEvent({ type: "refused", targetId, reason: "cooldown", userId });
      return { ok: false, reason: "cooldown" };
    }
    p.lastInteractTick = this.tick;
    this.runtime.dispatch({ type: "interact", entity: targetId, player: userId });
    const reacts = this.runtime.instanceKeys().some((k) => {
      const b = this.runtime.bound(k);
      if (b === null) return false;
      return b.program.rules.some((r) => {
        if (r.on.type !== "interact") return false;
        const t = r.on.target;
        if (t === undefined || t === "self") return this.isWithin(targetId, b.entityId);
        if (typeof t === "object" && "tag" in t) return this.entityTags(targetId).includes(t.tag);
        if (typeof t === "object" && "id" in t) return this.isWithin(targetId, t.id);
        return true;
      });
    });
    return reacts ? { ok: true } : { ok: false, reason: "notAllowed" };
  }

  /** Main per-tick gameplay step (after players moved and triggers were reported). */
  step(): void {
    this.tick++;
    if (this.hasCollisionRules) this.collisions();
    this.checkpointProximity();
    this.runtime.tick();
    if (this.placeAfterTick) {
      // Deferred start: instance `start` rules (spawn slots / grids) ran above; place players,
      // THEN let the held round go active in `round.tick` below.
      this.placeAfterTick = false;
      this.placePlayers();
      this.round.release();
    }
    this.round.tick(this.tick);
    this.roundNotices();
    for (const p of this.playersById.values()) {
      if (p.speed && p.speed.until <= this.tick) p.speed = null;
      for (const [k, until] of [...p.effects]) if (until <= this.tick) p.effects.delete(k);
    }
    this.updateDynamic();
  }

  private collisions(): void {
    for (const pid of this.order) {
      const p = this.playersById.get(pid) as SessionPlayer;
      if (!p.connected || p.mountedOn) continue;
      if (p.role === "spectator") {
        p.touching = new Set();
        continue;
      }
      const P = DEFAULT_CHARACTER_PARAMS;
      const hits = this.physics.overlapShape({ kind: "capsule", radius: P.radius + 0.08, halfHeight: P.halfHeight }, [p.position[0], p.position[1] + P.halfHeight + P.radius - 0.06, p.position[2]], [0, 0, 0, 1]);
      const now = new Set(hits.filter((h) => !this.removed.has(h)));
      for (const h of [...now].sort()) if (!p.touching.has(h)) this.runtime.dispatch({ type: "collision", entity: h, player: pid });
      p.touching = now;
    }
  }

  /** Checkpoints without a trigger collider are reached by distance (2.5 m). */
  private checkpointProximity(): void {
    if (this.round.phase !== "active") return;
    const ids = this.round.sequence().ids;
    if (!ids.length) return;
    for (const pid of this.order) {
      const p = this.playersById.get(pid) as SessionPlayer;
      if (!p.connected || p.role === "spectator") continue;
      for (const id of ids) {
        const e = this.entity(id);
        if (!e || e.collision.mode === "trigger") continue;
        const cp = this.entityPosition(id);
        if (cp && dist(cp, p.position) < 2.5) {
          const pr = this.round.progress.get(pid);
          if (pr && pr.lastCheckpoint !== id) this.checkpoint(pid, id);
        }
      }
    }
  }

  private roundNotices(): void {
    for (const n of this.round.drainNotices()) {
      switch (n.kind) {
        case "phase":
          this.pushEvent({ type: "phase", phase: n.phase, roundId: n.roundId });
          this.runtime.dispatch({ type: "phase", entity: null, player: null, phase: n.phase });
          if (n.phase === "active") this.runtime.dispatch({ type: "roundStart", entity: null, player: null });
          if (n.phase === "results") this.runtime.dispatch({ type: "roundEnd", entity: null, player: null });
          break;
        case "checkpoint": {
          this.pushEvent({ type: "checkpoint", userId: n.userId, index: n.index, lap: n.lap });
          this.runtime.dispatch({ type: "checkpoint", entity: n.entityId, player: n.userId, values: { index: n.index, lap: n.lap } });
          const p = this.playersById.get(n.userId);
          if (p) p.respawn = this.anchorPosition(n.entityId, "respawn") ?? this.entityPosition(n.entityId);
          break;
        }
        case "finish":
          this.pushEvent({ type: "finish", userId: n.userId, rank: n.rank, timeMs: n.timeMs });
          this.runtime.dispatch({ type: "finish", entity: null, player: n.userId, values: { rank: n.rank, timeMs: n.timeMs } });
          break;
        case "score":
          this.pushEvent({ type: "score", id: n.userId, kind: "user", delta: n.delta, score: n.score });
          if (n.team !== null && n.teamScore !== null) this.pushEvent({ type: "score", id: n.team, kind: "team", delta: n.delta, score: n.teamScore });
          break;
        case "ended":
          break;
      }
    }
  }

  private dynObj(id: string, kind: DynamicObject["kind"], pose: Pose, prefab: string | null): DynamicObject {
    return { id, kind, position: v3(pose.position), rotation: q4(pose.rotation), velocity: [0, 0, 0], anim: "", riderId: null, flags: 0, teleports: 0, prefab: prefab ?? "" };
  }

  private updateDynamic(): void {
    const seen = new Set<string>();
    const put = (id: string, kind: DynamicObject["kind"], extra: Partial<DynamicObject> = {}, speedFromMotion = false) => {
      const pose = this.pose(id);
      if (!pose) return;
      seen.add(id);
      const prev = this.dynamic.get(id);
      const vel: V3 = prev ? [(pose.position[0] - prev.position[0]) * this.tickHz, (pose.position[1] - prev.position[1]) * this.tickHz, (pose.position[2] - prev.position[2]) * this.tickHz] : [0, 0, 0];
      const obj: DynamicObject = { ...(prev ?? this.dynObj(id, kind, pose, this.prefabOf(id))), kind, position: v3(pose.position), rotation: q4(pose.rotation), velocity: vel, ...extra };
      if (speedFromMotion) obj.speed = Math.hypot(vel[0], vel[2]);
      if (this.removed.has(id) || this.hiddenGlobal.has(id)) obj.flags |= DYNAMIC_FLAGS.hidden;
      else obj.flags &= ~DYNAMIC_FLAGS.hidden;
      const near = (a: number | undefined, b: number | undefined, eps: number) => Math.abs((a ?? 0) - (b ?? 0)) < eps;
      const same =
        prev &&
        prev.position.every((x, i) => Math.abs(x - (obj.position[i] as number)) < 1e-4) &&
        prev.rotation.every((x, i) => Math.abs(x - (obj.rotation[i] as number)) < 1e-5) &&
        prev.flags === obj.flags &&
        prev.riderId === obj.riderId &&
        prev.anim === obj.anim &&
        near(prev.pitch, obj.pitch, 0.05) &&
        near(prev.roll, obj.roll, 0.05) &&
        near(prev.speed, obj.speed, 0.01);
      if (!same) this.dynamic.upsert(obj);
    };
    for (const id of this.movers.keys()) if (this.live.has(id)) put(id, "mover");
    for (const a of this.actors.values()) {
      // Rideable bodies (mounts / vehicles) are always replicated, even idle and riderless, so
      // clients have their live pose (and grounded / airborne state) from the first patch.
      if (a.def === null && !this.live.has(a.id) && !this.spawned.has(a.id) && a.riders.every((r) => r === null)) continue;
      const kind: DynamicObject["kind"] = a.model === "npc" ? "npc" : a.model === "kart" || a.model === "hoverKart" || a.model === "boat" ? "vehicle" : "mount";
      let flags = 0;
      if (a.riders.some((r) => r !== null)) flags |= DYNAMIC_FLAGS.ridden;
      const airborne = a.mount ? !a.mount.grounded : a.flying || !a.npc.grounded;
      flags |= airborne ? DYNAMIC_FLAGS.airborne : DYNAMIC_FLAGS.grounded;
      if (a.hostile) flags |= DYNAMIC_FLAGS.hostile;
      // Ridden: the mount model's pitch / roll / signed speed; free: level, speed from the motion.
      const motion: Partial<DynamicObject> = a.mount ? { pitch: a.mount.pitch, roll: a.mount.roll, speed: a.mount.speed } : { pitch: 0, roll: 0 };
      put(a.id, kind, { riderId: a.riders[0] ?? null, flags, ...motion }, a.mount === null);
    }
    for (const [id, s] of this.spawned) if (!seen.has(id)) put(id, PICKUP_PREFABS.has(s.prefab) ? "pickup" : "spawned");
    for (const o of this.dynamic.list()) if (!seen.has(o.id)) this.dynamic.remove(o.id);
  }

  // =============================================================================================
  // Rounds
  // =============================================================================================

  /**
   * May this player start / end rounds? Host lock = owner only; otherwise owner and builders, or
   * with {@link SessionOptions.openRounds} every player who is not a spectator.
   */
  canControlRound(userId: string | null): boolean {
    if (userId === null) return true;
    const role = this.playersById.get(userId)?.role ?? "player";
    if (this.hostLocked) return role === "owner";
    if (this.openRounds) return role !== "spectator";
    return role === "owner" || role === "builder";
  }

  startRound(userId: string | null, o: { countdownSec?: number; restart?: boolean } = {}): { ok: true; roundId: string } | { ok: false; reason: "notAllowed" | "locked" | "alreadyRunning" } {
    if (!this.canControlRound(userId)) return { ok: false, reason: this.hostLocked ? "locked" : "notAllowed" };
    if (this.round.running && !o.restart) return { ok: false, reason: "alreadyRunning" };
    // A (re)start requested from outside the simulation (room / host): undelivered events of the
    // previous round must not leak into the new one. (A behaviour's own `startRound` runs inside
    // the runtime tick and keeps the events its rule just raised.)
    if (userId !== null && this.round.phase !== "lobby") this.runtime.discardPending();
    if (this.round.running) {
      this.round.end(this.tick, "manual");
      this.roundNotices();
    }
    this.resetRoundState();
    // Queued behaviour / rule edits take effect at the round boundary.
    this.applyInstances(true);
    // Spawn slots are registered by instance `start` rules: if an edit just (re)started instances,
    // let them run first (next tick) so the round uses the current grid / vehicles. Players are
    // placed BEFORE the round is reported active: a deferred placement holds the round in
    // "countdown" (even with countdownSec 0) until `step()` has placed everyone, so proximity
    // checkpoints / `when: round` rules cannot fire at the positions of the previous round.
    const defer = this.runtime.hasPending("start");
    const r = this.round.start(this.tick, o.countdownSec ?? 3, { hold: defer });
    if (!r.ok) return { ok: false, reason: "alreadyRunning" };
    if (defer) this.placeAfterTick = true;
    else this.placePlayers();
    this.roundNotices();
    return r;
  }

  endRound(userId: string | null): { ok: boolean; reason?: "notAllowed" | "locked" | "noRound" } {
    if (!this.canControlRound(userId)) return { ok: false, reason: this.hostLocked ? "locked" : "notAllowed" };
    if (!this.round.end(this.tick, "manual")) return { ok: false, reason: "noRound" };
    this.roundNotices();
    return { ok: true };
  }

  /** Leave results / abort the round and restore the authored world (build mode). */
  returnToBuild(userId: string | null): { ok: boolean; reason?: "notAllowed" | "locked" } {
    if (!this.canControlRound(userId)) return { ok: false, reason: this.hostLocked ? "locked" : "notAllowed" };
    // Events raised on the round's last tick (e.g. a chest's "open" signal) must not reach the
    // build-mode instances restarted below.
    this.runtime.discardPending();
    this.round.returnToLobby();
    this.resetRoundState();
    // Movers and actors go back to their authored poses.
    for (const id of [...this.movers.keys()]) {
      this.releaseTree(id);
      this.movers.delete(id);
    }
    for (const a of [...this.actors.values()]) {
      if (this.spawned.has(a.id)) continue;
      this.releaseTree(a.id);
      const p = this.authoredPose(a.id);
      a.npc = { ...createNpcState(v3(p.position), yawDegFromQuat(p.rotation)), grounded: true };
      a.flying = false;
      a.mount = null;
    }
    for (const p of this.playersById.values()) {
      p.flight = null;
      p.speed = null;
      p.effects.clear();
    }
    this.envOverlay = {};
    this.applyEnv();
    this.applyInstances(true);
    // Instances restart from scratch so build-mode behaviours (patrols...) resume cleanly.
    this.runtime.setInstances([]);
    this.runtime.setInstances(this.desired);
    this.roundNotices();
    return { ok: true };
  }

  /** Round-scoped overlay reset: collected / removed entities back, spawned gone, items + round vars cleared. */
  resetRoundState(): void {
    for (const p of [...this.playersById.values()]) if (p.mountedOn && this.spawned.has(p.mountedOn)) this.dismountPlayer(p.id, "round");
    this.runtime.clearSpawned();
    for (const id of [...this.spawned.keys()]) this.removeEntity(id);
    for (const id of this.removed) this.physics.setSuppressed(id, false);
    this.removed.clear();
    this.hiddenGlobal.clear();
    this.globalVisVersion++;
    for (const p of this.playersById.values()) {
      p.hidden.clear();
      p.visVersion++;
      p.items.clear();
      p.invVersion++;
      p.respawn = null;
    }
    this.runtime.resetRoundState();
    this.placeAfterTick = false;
  }

  private placePlayers(): void {
    const slots = this.slots();
    if (!slots.length) return;
    this.order.forEach((pid, i) => {
      const p = this.playersById.get(pid) as SessionPlayer;
      if (!p.connected) return;
      const s = slots[i % slots.length] as { position: V3; yaw: number; vehicle: string | null };
      if (p.mountedOn) this.dismountPlayer(pid, "round");
      const at = this.safePoint(s.position);
      p.pendingChar = teleportCharacter(p.pendingChar ?? p.char ?? createCharacterState(at), at, s.yaw);
      p.position = at;
      if (s.vehicle) {
        const r = this.spawnEntity({ op: "spawn", prefab: s.vehicle, position: at, yaw: s.yaw, tags: ["round-vehicle"], npc: null, snap: false });
        if (r.ok && r.id) {
          const model: MountModel = s.vehicle === "hover-kart" ? "hoverKart" : s.vehicle === "boat" ? "boat" : "kart";
          const a = this.ensureActor(r.id, model);
          if (a) {
            a.seat = "seat";
            this.mountPlayer(pid, r.id);
          }
        }
      }
    });
  }

  // =============================================================================================
  // Replication views
  // =============================================================================================

  drainEvents(): GameEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  /** Entities hidden for this user (global + personal), with a version for change detection. */
  visibilityFor(userId: string): { version: string; hidden: string[] } {
    const p = this.playersById.get(userId);
    const set = new Set<string>([...this.removed, ...this.hiddenGlobal, ...(p?.hidden ?? [])]);
    return { version: `${this.globalVisVersion}:${p?.visVersion ?? 0}`, hidden: [...set].sort().slice(0, 2048) };
  }

  inventoryFor(userId: string): { version: number; items: { item: string; count: number }[] } {
    const p = this.playersById.get(userId);
    return { version: p?.invVersion ?? 0, items: [...(p?.items ?? [])].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([item, count]) => ({ item, count })).slice(0, 64) };
  }

  /** Behaviour diagnostics for builders (bind/compile failures + runtime suspensions). */
  diagnostics(): { version: string; list: { entityId: string | null; key: string; ref: string | null; severity: "error" | "warning"; code: string; message: string; path: string }[] } {
    const rt = this.runtime.diagnostics();
    const list = [
      ...this.bindDiagList.map((x) => ({ entityId: x.entityId, key: x.key, ref: x.ref, severity: x.d.severity, code: x.d.code, message: x.d.message, path: x.d.path })),
      ...rt.list,
    ].slice(0, 256);
    return { version: `${this.diagVersion}:${rt.version}`, list };
  }

  roundSummary(): RoundSummaryView {
    const r = this.round;
    const ranking: RankedPlayer[] = r.running || r.phase === "results" ? (r.phase === "results" ? r.results : r.ranking(this.tick)) : r.ranking(this.tick);
    const scores: RoundSummaryView["scores"] = ranking.map((x) => {
      const pr = r.progress.get(x.id);
      return { id: x.id, kind: "user", score: x.score, rank: x.rank, lap: x.lap, checkpoint: pr?.next ?? 0, finishedMs: x.timeMs ?? -1 };
    });
    for (const [team, s] of [...r.teamScores].sort()) scores.push({ id: team, kind: "team", score: s, rank: 0, lap: 0, checkpoint: 0, finishedMs: -1 });
    return {
      roundId: r.roundId ?? "",
      phase: ROOM_PHASE[r.phase],
      sdkPhase: r.phase,
      mode: r.rules.mode,
      remainingMs: r.remainingMs(this.tick),
      winner: r.winner,
      hostLocked: this.hostLocked,
      queuedChanges: this.queuedBehaviourChanges + (r.queuedRules ? 1 : 0),
      scores,
    };
  }

  /**
   * Hash of the round-scoped overlay plus live poses of gameplay-driven entities. Equal before a
   * round and after returning to build when everything was restored.
   */
  overlayHash(): string {
    let h = FNV_SEED;
    h = fnv1a(h, canonicalJson([...this.removed].sort()));
    h = fnv1a(h, canonicalJson([...this.hiddenGlobal].sort()));
    h = fnv1a(h, canonicalJson([...this.spawned.keys()].sort()));
    h = fnv1a(h, canonicalJson(this.envOverlay));
    for (const p of [...this.playersById.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) h = fnv1a(h, canonicalJson([p.id, [...p.hidden].sort(), [...p.items], p.flight]));
    for (const id of [...this.movers.keys()].sort()) {
      const pose = this.pose(id) as Pose;
      h = fnv1a(h, `${id}:${pose.position.map((x) => x.toFixed(3)).join(",")}`);
    }
    return h.toString(16).padStart(8, "0");
  }

  /** Is the round-scoped overlay empty (nothing removed / hidden / spawned / overridden)? */
  overlayIsClean(): boolean {
    return this.removed.size === 0 && this.hiddenGlobal.size === 0 && this.spawned.size === 0 && Object.keys(this.envOverlay).length === 0 && this.movers.size === 0 && [...this.playersById.values()].every((p) => p.hidden.size === 0 && p.items.size === 0 && p.flight === null);
  }

  actorState(id: string): { mount: MountState | null; npc: NpcState; riders: (string | null)[]; flying: boolean; mode: NpcMode } | null {
    const a = this.actors.get(id);
    return a ? { mount: a.mount, npc: a.npc, riders: [...a.riders], flying: a.flying, mode: a.mode } : null;
  }

  /** Behaviour instance keys currently running (debug / tests). */
  instances(): string[] {
    return this.runtime.instanceKeys();
  }
}
