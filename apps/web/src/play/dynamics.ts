/**
 * Networked dynamic objects (room `dynamic` map): kinematic movers (drawbridge, rides, swinging and
 * moving obstacles), mounts, vehicles and NPCs.
 *
 * - Rendering: each object is interpolated with the same de-jittered patch clock and delay as
 *   remote avatars (so a rider and their dragon stay together), teleports snap, and the pose is
 *   handed to the engine as a parent-local runtime transform of the object's root entity (its parts
 *   follow through the scene graph). Clips are chosen procedurally from kind / speed / flags, or from
 *   the replicated `anim` and `game.event` anim cues.
 * - Physics: the client PhysicsWorld mirrors every driven subtree kinematically at the newest server
 *   pose (short velocity extrapolation), so local prediction stands on / is blocked by a moving
 *   drawbridge the way the server is; objects that stop being dynamic are released back to their
 *   authored pose. Hidden (claimed) things lose their colliders.
 */
import type { TransformLike, WorldState } from "@buildparty/protocol";
import { inverseTransformPoint, quatConjugate, quatMultiply, quatNormalize, quatRotate, worldTransform } from "@buildparty/protocol";
import { DynamicInterpolator, type PhysicsWorld } from "@buildparty/simulation";
import type { EntityRuntimeState, Vec3 } from "../engine/sources";
import { DYN, type DynRow, type Quat, rowAirborne, rowSpeed } from "./roomView";
import { subtreeOf } from "./interactables";

/** Matches NetPlayers (remote avatars): server patch interval and render delay. */
export const PATCH_SECONDS = 0.05;
export const RENDER_DELAY = 0.15;
/** Physics mirror extrapolates the newest pose by at most this long, and only while patches flow. */
const PHYS_EXTRAP = 0.12;

export interface Pose {
  position: Vec3;
  rotation: Quat;
}

/** De-jittered patch timestamps (see NetPlayers.snapshotTime). */
export class PatchClock {
  last: number | null = null;
  stamp(receivedAt: number): number {
    let t = receivedAt;
    if (this.last !== null) {
      const expected = this.last + PATCH_SECONDS;
      if (Math.abs(receivedAt - expected) < 0.2) t = expected + (receivedAt - expected) * 0.1;
      if (t <= this.last) t = this.last + 0.001;
    }
    this.last = t;
    return t;
  }
}

interface Tracked {
  row: DynRow;
  clock: PatchClock;
  interp: DynamicInterpolator;
  /** Newest server pose and when it arrived (seconds, performance clock). */
  latest: Pose;
  latestAt: number;
  /** Drawn pose of the last render sample (for seats, prompts, audio). */
  shown: Pose | null;
  /** Horizontal speed (m/s): the server's `speed` when sent, else from velocity. */
  speed: number;
  /** Drawn body pitch / bank (degrees), eased towards the row's replicated values. */
  pitch: number;
  roll: number;
  bankAt: number;
}

/** How fast drawn pitch / bank follow the replicated values (1/s). */
const BANK_RATE = 8;

/** Mount body rotation: yaw, nose-up pitch, bank (as the sandbox and the predictor draw mounts). */
export function bodyRotation(yawDeg: number, pitchDeg: number, rollDeg: number): Quat {
  const D = Math.PI / 180;
  const axis = (ax: number, ay: number, az: number, rad: number): Quat => {
    const sn = Math.sin(rad / 2);
    return [ax * sn, ay * sn, az * sn, Math.cos(rad / 2)];
  };
  return quatNormalize(quatMultiply(quatMultiply(axis(0, 1, 0, yawDeg * D), axis(1, 0, 0, -pitchDeg * D)), axis(0, 0, 1, rollDeg * D))) as Quat;
}

/**
 * Drawn rotation of a replicated row: mounts and vehicles bank and pitch by the server's
 * `pitch` / `roll` around their replicated heading; everything else keeps its rotation.
 */
export function bankedRotation(rotation: Quat, pitchDeg: number, rollDeg: number): Quat {
  if (Math.abs(pitchDeg) < 0.05 && Math.abs(rollDeg) < 0.05) return rotation;
  return bodyRotation(yawOfQuat(rotation), pitchDeg, rollDeg);
}

export function yawOfQuat(q: readonly number[]): number {
  const [x, y, z, w] = q as [number, number, number, number];
  return (Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y)) * 180) / Math.PI;
}

export function quatYaw(yawDeg: number): Quat {
  const h = (yawDeg * Math.PI) / 360;
  return [0, Math.sin(h), 0, Math.cos(h)];
}

/** Rigid offset of `child` relative to `root` (both world transforms). */
export function relativePose(root: TransformLike, child: TransformLike): Pose {
  const inv = quatConjugate(root.rotation);
  const p = quatRotate(inv, [child.position[0] - root.position[0], child.position[1] - root.position[1], child.position[2] - root.position[2]]);
  return { position: [p[0], p[1], p[2]], rotation: quatNormalize(quatMultiply(inv, child.rotation)) as Quat };
}

/**
 * World AABB of `base` (the document pose `from`) once its root has moved to `to`: rotation and
 * translation both. A drawbridge swings about its hinge, so translating the box alone would leave the
 * prompt offering it from where the lowered deck used to be (the server measures reach to its live
 * bounds and refuses: `outOfReach`).
 */
export function movedBounds(base: { min: Vec3; max: Vec3 }, from: { position: readonly number[]; rotation: readonly [number, number, number, number] }, to: Pose): { min: Vec3; max: Vec3 } {
  const dq = quatNormalize(quatMultiply(to.rotation, quatConjugate(from.rotation)));
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const c = [i & 1 ? base.max[0] : base.min[0], i & 2 ? base.max[1] : base.min[1], i & 4 ? base.max[2] : base.min[2]];
    const r = quatRotate(dq, [c[0]! - from.position[0]!, c[1]! - from.position[1]!, c[2]! - from.position[2]!]);
    for (let k = 0; k < 3; k++) {
      const v = to.position[k]! + r[k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  return { min, max };
}

export function applyRelative(live: Pose, rel: Pose): Pose {
  const o = quatRotate(live.rotation, rel.position);
  return { position: [live.position[0] + o[0], live.position[1] + o[1], live.position[2] + o[2]], rotation: quatNormalize(quatMultiply(live.rotation, rel.rotation)) as Quat };
}

/** World pose -> parent-local runtime transform (parent's scale divided out of the position). */
export function toParentLocal(parentWorld: TransformLike | null, world: Pose): Pose {
  if (!parentWorld) return world;
  const p = inverseTransformPoint(parentWorld, world.position);
  return { position: [p[0], p[1], p[2]], rotation: quatNormalize(quatMultiply(quatConjugate(parentWorld.rotation), world.rotation)) as Quat };
}

/** One-shot clip names from behaviour cues -> asset clip names. */
const CLIP_ALIASES: Record<string, string> = { open: "chest-open" };
/** Cues the dynamic pose already shows (playing the clip as well would double the motion). */
const IGNORED_CLIPS = new Set(["bridge-raise", "bridge-lower"]);
/** How long a one-shot cue holds its clip, seconds. */
const ONE_SHOT_S = 1.6;

export interface MountLook {
  kind: "flyer" | "ground" | "vehicle" | "seat" | null;
}

export interface DynamicsDeps {
  world: () => WorldState | null;
  /** What kind of mount an entity is (from its behaviours), null when not rideable. */
  mountKind: (id: string) => MountLook["kind"];
}

export class DynamicsMirror {
  private readonly tracked = new Map<string, Tracked>();
  private readonly cues = new Map<string, { clip: string; at: number; loop: boolean }>();
  /** Hidden for this player (game.visibility) — whole list as last received. */
  private visibility = new Set<string>();
  /** Ids whose hide is delayed so their open animation can be seen (chest opened by me). */
  private readonly hideDelay = new Map<string, number>();
  private readonly driven = new Set<string>();
  private readonly suppressed = new Set<string>();
  private subtreeCache = new Map<string, { ids: string[]; rels: Map<string, Pose> }>();
  private cacheRevision = -1;
  private cacheState: WorldState | null = null;
  /** Override for the locally predicted mount (drawn and mirrored at the predicted pose). */
  ownMount: { id: string; pose: Pose; speed: number; airborne: boolean; vy: number } | null = null;
  readonly stats = { patches: 0, teleports: 0, objects: 0, mirrored: 0 };

  constructor(private readonly deps: DynamicsDeps) {}

  // ------------------------------------------------------------------------------------- feed

  /** Apply the room's current `dynamic` map (call once per frame; cheap when nothing changed). */
  update(rows: ReadonlyMap<string, DynRow>, nowS: number): void {
    for (const [id, row] of rows) {
      let t = this.tracked.get(id);
      const pose: Pose = { position: [...row.position], rotation: [...row.rotation] };
      if (!t) {
        t = { row, clock: new PatchClock(), interp: new DynamicInterpolator(RENDER_DELAY, 0.25, 8), latest: pose, latestAt: nowS, shown: null, speed: 0, pitch: row.pitch, roll: row.roll, bankAt: nowS };
        this.tracked.set(id, t);
        t.interp.push({ time: t.clock.stamp(nowS), position: pose.position, rotation: pose.rotation, teleports: row.teleports });
        t.speed = rowSpeed(row);
        continue;
      }
      const prev = t.row;
      const moved = prev.position.some((v, i) => v !== row.position[i]) || prev.rotation.some((v, i) => v !== row.rotation[i]) || prev.teleports !== row.teleports;
      t.row = row;
      if (moved) {
        this.stats.patches++;
        if (prev.teleports !== row.teleports) this.stats.teleports++;
        t.interp.push({ time: t.clock.stamp(nowS), position: pose.position, rotation: pose.rotation, teleports: row.teleports });
        t.latest = pose;
        t.latestAt = nowS;
      }
      t.speed = rowSpeed(row);
    }
    for (const id of [...this.tracked.keys()]) if (!rows.has(id)) this.tracked.delete(id);
    this.stats.objects = this.tracked.size;
  }

  setVisibility(hidden: readonly string[], nowS: number): void {
    const next = new Set(hidden);
    for (const id of next) if (!this.visibility.has(id) && this.cues.get(id) && nowS - (this.cues.get(id)?.at ?? -99) < ONE_SHOT_S) this.hideDelay.set(id, (this.cues.get(id)?.at ?? nowS) + ONE_SHOT_S);
    this.visibility = next;
  }

  /** A `game.event` anim cue (chest opening, crop growing...). */
  cue(entityId: string, clip: string, loop: boolean, nowS: number): void {
    if (IGNORED_CLIPS.has(clip)) return;
    this.cues.set(entityId, { clip: CLIP_ALIASES[clip] ?? clip, at: nowS, loop });
  }

  /** Round reset: lids close, nothing is pending. */
  clearCues(): void {
    this.cues.clear();
    this.hideDelay.clear();
  }

  // ------------------------------------------------------------------------------------- queries

  has(id: string): boolean {
    return this.tracked.has(id);
  }

  row(id: string): DynRow | null {
    return this.tracked.get(id)?.row ?? null;
  }

  rows(): DynRow[] {
    return [...this.tracked.values()].map((t) => t.row);
  }

  /** Drawn pose (last render sample) of a dynamic object, or null. */
  shownPose(id: string): Pose | null {
    if (this.ownMount?.id === id) return this.ownMount.pose;
    const t = this.tracked.get(id);
    return t ? (t.shown ?? t.latest) : null;
  }

  isHidden(id: string, nowS: number): boolean {
    const t = this.tracked.get(id);
    if (t && (t.row.flags & DYN.hidden) !== 0) return true;
    if (!this.visibility.has(id)) return false;
    const until = this.hideDelay.get(id);
    return !(until !== undefined && nowS < until);
  }

  hiddenIds(): ReadonlySet<string> {
    return this.visibility;
  }

  private subtree(state: WorldState, id: string): { ids: string[]; rels: Map<string, Pose> } {
    if (state !== this.cacheState || state.revision !== this.cacheRevision) {
      this.subtreeCache = new Map();
      this.cacheState = state;
      this.cacheRevision = state.revision;
    }
    let c = this.subtreeCache.get(id);
    if (!c) {
      const ids = subtreeOf(state, id);
      const root = worldTransform(state, id);
      const rels = new Map<string, Pose>();
      for (const k of ids) rels.set(k, relativePose(root, worldTransform(state, k)));
      c = { ids, rels };
      this.subtreeCache.set(id, c);
    }
    return c;
  }

  /** Physics pose: newest server pose, extrapolated a little while patches keep coming. */
  private physicsPose(t: Tracked, nowS: number): Pose {
    const age = nowS - t.latestAt;
    if (age <= 0 || age > 0.25) return t.latest;
    const e = Math.min(age, PHYS_EXTRAP);
    const v = t.row.velocity;
    return { position: [t.latest.position[0] + v[0] * e, t.latest.position[1] + v[1] * e, t.latest.position[2] + v[2] * e], rotation: t.latest.rotation };
  }

  // ------------------------------------------------------------------------------------- physics

  /**
   * Drive the client PhysicsWorld from the newest dynamic poses, then advance it one step (applies
   * the kinematic targets). Call before every predicted input step.
   */
  mirror(physics: PhysicsWorld, nowS: number): void {
    const state = this.deps.world();
    const nowDriven = new Set<string>();
    const nowHidden = new Set<string>();
    if (state) {
      for (const [id, t] of this.tracked) {
        if (!state.entities[id]) continue;
        const pose = this.ownMount?.id === id ? this.ownMount.pose : this.physicsPose(t, nowS);
        const sub = this.subtree(state, id);
        for (const k of sub.ids) {
          if (!physics.hasEntity(k)) continue;
          const rel = sub.rels.get(k);
          if (!rel) continue;
          const wp = applyRelative(pose, rel);
          physics.setKinematicTarget(k, { position: wp.position, rotation: wp.rotation });
          nowDriven.add(k);
        }
      }
      const hide = (id: string) => {
        if (!state.entities[id]) return;
        for (const k of this.subtree(state, id).ids) nowHidden.add(k);
      };
      for (const id of this.visibility) if (this.isHidden(id, nowS)) hide(id);
      for (const [id, t] of this.tracked) if ((t.row.flags & (DYN.hidden | DYN.noCollide)) !== 0) hide(id);
    }
    for (const id of this.driven) if (!nowDriven.has(id)) physics.releaseKinematic(id);
    this.driven.clear();
    for (const id of nowDriven) this.driven.add(id);
    for (const id of this.suppressed) if (!nowHidden.has(id)) physics.setSuppressed(id, false);
    for (const id of nowHidden) if (!this.suppressed.has(id)) physics.setSuppressed(id, true);
    this.suppressed.clear();
    for (const id of nowHidden) this.suppressed.add(id);
    this.stats.mirrored = nowDriven.size;
    physics.step();
  }

  /** Forget physics bookkeeping (the client world was rebuilt). */
  resetPhysics(): void {
    this.driven.clear();
    this.suppressed.clear();
  }

  // ------------------------------------------------------------------------------------- render

  private clipFor(id: string, t: Tracked | null, nowS: number, own: DynamicsMirror["ownMount"]): EntityRuntimeState["clip"] | undefined {
    const cue = this.cues.get(id);
    if (cue) {
      const dt = nowS - cue.at;
      if (cue.loop || dt < ONE_SHOT_S || cue.clip === "chest-open") return { name: cue.clip, time: cue.loop ? undefined : dt } as EntityRuntimeState["clip"];
      this.cues.delete(id);
    }
    if (!t && !own) return undefined;
    if (t?.row.anim) return { name: CLIP_ALIASES[t.row.anim] ?? t.row.anim };
    const kind = this.deps.mountKind(id);
    const speed = own ? own.speed : (t?.speed ?? 0);
    const airborne = own ? own.airborne : t ? rowAirborne(t.row) : false;
    const vy = own ? own.vy : (t?.row.velocity[1] ?? 0);
    if (kind === "flyer") return { name: !airborne ? (speed > 0.6 ? "walk" : "idle") : vy > 0.8 ? "flap" : "glide" };
    if (kind === "ground") return { name: speed > 7 ? "gallop" : speed > 0.3 ? "walk" : "idle" };
    if (kind === "vehicle") return speed > 0.3 ? { name: "wheel-spin", speed: Math.max(0.3, speed / 8) } : null;
    if (t?.row.kind === "npc") return speed > 0.3 ? { name: "walk" } : undefined;
    return undefined;
  }

  /** Runtime transforms, clips and visibility for the engine (one call per rendered frame). */
  entityStates(nowMs: number): Map<string, EntityRuntimeState> {
    const out = new Map<string, EntityRuntimeState>();
    const state = this.deps.world();
    if (!state) return out;
    const nowS = nowMs / 1000;
    const worldPoses = new Map<string, Pose>();
    const own = this.ownMount;
    // Roots first (a dynamic part under a dynamic parent composes with the parent's live pose).
    const order = [...this.tracked.keys()].filter((id) => state.entities[id]).sort((a, b) => depth(state, a) - depth(state, b));
    for (const id of order) {
      const t = this.tracked.get(id) as Tracked;
      let pose: Pose;
      if (own?.id === id) pose = own.pose;
      else {
        const s = t.interp.sample(nowS);
        pose = s ? { position: s.position as Vec3, rotation: s.rotation as Quat } : t.latest;
        // Mounts / vehicles: bank and pitch by the server's values (eased; snaps on a teleport).
        if (t.row.kind === "mount" || t.row.kind === "vehicle") {
          const k = 1 - Math.exp(-BANK_RATE * Math.max(0, Math.min(0.25, nowS - t.bankAt)));
          t.pitch += (t.row.pitch - t.pitch) * k;
          t.roll += (t.row.roll - t.roll) * k;
          pose = { position: pose.position, rotation: bankedRotation(pose.rotation, t.pitch, t.roll) };
        }
        t.bankAt = nowS;
      }
      t.shown = pose;
      worldPoses.set(id, pose);
      const parent = state.entities[id]?.parent ?? null;
      let parentWorld: TransformLike | null = null;
      if (parent) {
        const live = liveAncestor(state, parent, worldPoses);
        parentWorld = live ?? worldTransform(state, parent);
      }
      const local = toParentLocal(parentWorld, pose);
      const st: EntityRuntimeState = { transform: { position: local.position, rotation: local.rotation } };
      const clip = this.clipFor(id, t, nowS, own?.id === id ? own : null);
      if (clip !== undefined) st.clip = clip;
      if (this.isHidden(id, nowS)) st.hidden = true;
      out.set(id, st);
    }
    // Cues and visibility on authored (non-dynamic) entities: chests, crops, NPCs at rest.
    for (const id of this.cues.keys()) {
      if (out.has(id) || !state.entities[id]) continue;
      const clip = this.clipFor(id, null, nowS, null);
      if (clip !== undefined) out.set(id, { clip });
    }
    for (const id of this.visibility) {
      if (!state.entities[id] || !this.isHidden(id, nowS)) continue;
      const cur = out.get(id);
      out.set(id, { ...(cur ?? {}), hidden: true });
    }
    return out;
  }

  /** World seat point of a mount for a pose (anchor `saddle` / `seat`, scaled; 1 m above otherwise). */
  seatOf(id: string, pose: Pose): Vec3 {
    const state = this.deps.world();
    const e = state?.entities[id];
    const a = e?.anchors["saddle"] ?? e?.anchors["seat"];
    if (!e || !a) return [pose.position[0], pose.position[1] + 1, pose.position[2]];
    const s = state ? worldTransform(state, id).scale : [1, 1, 1];
    const o = quatRotate(pose.rotation, [a.position[0] * s[0], a.position[1] * s[1], a.position[2] * s[2]]);
    return [pose.position[0] + o[0], pose.position[1] + o[1], pose.position[2] + o[2]];
  }

  /** Live bounds of an entity: its document bounds moved with its dynamic root, if any. */
  liveBounds(state: WorldState, id: string, base: { min: Vec3; max: Vec3 }): { min: Vec3; max: Vec3 } {
    let root: string | null = id;
    for (let g = 0; root && g < 64; g++) {
      if (this.tracked.has(root) || this.ownMount?.id === root) break;
      root = state.entities[root]?.parent ?? null;
    }
    if (!root) return base;
    const pose = this.shownPose(root);
    if (!pose) return base;
    return movedBounds(base, worldTransform(state, root), pose);
  }

  /**
   * Distance from `from` to the closest point of the entity's OWN bounds (local box, world scale) at
   * its live pose: the measure the server's reach check uses (`GameSession.reachPoint`), so the prompt
   * never offers something the server then refuses as `outOfReach`. A dragon's wings or a lowered
   * drawbridge's old footprint do not count. Null when the entity has no bounds.
   */
  reachDistance(state: WorldState, id: string, from: Vec3): number | null {
    const e = state.entities[id];
    if (!e?.bounds) return null;
    const doc = worldTransform(state, id);
    let pose: Pose = { position: [doc.position[0], doc.position[1], doc.position[2]], rotation: [...doc.rotation] as Quat };
    let root: string | null = id;
    for (let g = 0; root && g < 64; g++) {
      if (this.tracked.has(root) || this.ownMount?.id === root) break;
      root = state.entities[root]?.parent ?? null;
    }
    const live = root ? this.shownPose(root) : null;
    if (root && live) pose = root === id ? live : applyRelative(live, relativePose(worldTransform(state, root), doc));
    const local = quatRotate(quatConjugate(pose.rotation), [from[0] - pose.position[0], from[1] - pose.position[1], from[2] - pose.position[2]]);
    let d2 = 0;
    for (let k = 0; k < 3; k++) {
      const a = e.bounds.min[k]! * doc.scale[k]!;
      const b = e.bounds.max[k]! * doc.scale[k]!;
      const v = local[k]!;
      const c = Math.max(Math.min(a, b), Math.min(Math.max(a, b), v));
      d2 += (v - c) ** 2;
    }
    return Math.sqrt(d2);
  }

  debug(): Record<string, unknown> {
    return {
      ...this.stats,
      ids: [...this.tracked.keys()].sort(),
      motion: Object.fromEntries([...this.tracked].filter(([, t]) => t.row.kind === "mount" || t.row.kind === "vehicle").map(([k, t]) => [k, { speed: Math.round(t.speed * 10) / 10, pitch: Math.round(t.row.pitch), roll: Math.round(t.row.roll), grounded: (t.row.flags & DYN.grounded) !== 0 }])),
      driven: [...this.driven].sort(),
      suppressed: [...this.suppressed].sort(),
      hidden: [...this.visibility].sort(),
      cues: Object.fromEntries([...this.cues].map(([k, v]) => [k, v.clip])),
    };
  }

  dispose(): void {
    this.tracked.clear();
    this.cues.clear();
    this.subtreeCache.clear();
    this.cacheState = null;
  }
}

function depth(state: WorldState, id: string): number {
  let d = 0;
  let p = state.entities[id]?.parent ?? null;
  while (p && d < 64) {
    d++;
    p = state.entities[p]?.parent ?? null;
  }
  return d;
}

/** World transform of `id` taking a live (dynamic) ancestor into account, or null if none moves. */
function liveAncestor(state: WorldState, id: string, live: ReadonlyMap<string, Pose>): TransformLike | null {
  const chain: string[] = [];
  let cur: string | null = id;
  for (let g = 0; cur && g < 64; g++) {
    if (live.has(cur)) {
      const lp = live.get(cur) as Pose;
      const base = worldTransform(state, cur);
      let t: TransformLike = { position: lp.position, rotation: lp.rotation, scale: base.scale };
      for (let i = chain.length - 1; i >= 0; i--) {
        const e = state.entities[chain[i] as string];
        if (!e) break;
        const p = quatRotate(t.rotation, [e.transform.position[0] * t.scale[0], e.transform.position[1] * t.scale[1], e.transform.position[2] * t.scale[2]]);
        t = { position: [t.position[0] + p[0], t.position[1] + p[1], t.position[2] + p[2]], rotation: quatNormalize(quatMultiply(t.rotation, e.transform.rotation)), scale: [t.scale[0] * e.transform.scale[0], t.scale[1] * e.transform.scale[1], t.scale[2] * e.transform.scale[2]] };
      }
      return t;
    }
    chain.push(cur);
    cur = state.entities[cur]?.parent ?? null;
  }
  return null;
}
