/**
 * In-process authoritative "server" for the offline sandbox (local simulation, not a network
 * service). It runs the shared simulation controllers at a fixed 30 Hz on its own Rapier
 * PhysicsWorld exactly as the room will: player inputs (with sequence numbers) in, snapshots with
 * `lastProcessedSeq` out, both through a simulated one-way delay so client prediction,
 * reconciliation and remote interpolation are exercised offline.
 *
 * Owned here: player characters, demo bots (scripted inputs through the real character
 * controller), mounts and vehicles (riderless AI: the dragon circles the castle and lands at its
 * perch when someone comes close), the kinematic drawbridge (pose = the procgen clip evaluated at
 * the authority's clock) and opened chests.
 */
import { type CharacterState, type MountDef, type MountState, type PhysicsWorld, DEFAULT_TIMESTEP, DRAGON_DEF, HORSE_DEF, INTERACTION_REACH, KART_DEF, type MoveInput, canFly, createCharacterState, createMountState, dismount, mount, seatRider, stepCharacter, stepMount, teleportCharacter, vehiclePreset } from "@buildparty/simulation";
import { type Entity, type WorldState, flightGrantFor, worldTransform } from "@buildparty/protocol";
import type { AnimationClipData, AnimationSet, Vec3 } from "../engine/sources";
import { axisAngle, evaluateClip, qmul, type Quat } from "../engine/animation";

export type MountKind = "flyer" | "ground" | "vehicle";

export interface SequencedFrame extends MoveInput {
  seq: number;
  dt: number;
  interact: boolean;
}

export interface MountSnapshot {
  id: string;
  kind: MountKind;
  state: MountState;
  ai: "ridden" | "perched" | "circling" | "landing" | "idle";
}

export interface PlayerSnapshot {
  id: string;
  state: CharacterState;
  lastSeq: number;
  bot: boolean;
}

export interface BridgeSnapshot {
  id: string;
  clip: string | null;
  time: number;
  /** World pose of the bridge collider (hinge position + rotation). */
  pose: { position: Vec3; rotation: Quat } | null;
}

export interface Snapshot {
  /** Authority clock, seconds. */
  time: number;
  tick: number;
  players: PlayerSnapshot[];
  mounts: MountSnapshot[];
  bridge: BridgeSnapshot | null;
  /** Chest id → authority time it was opened. */
  chests: Record<string, number>;
}

export interface MountConfig {
  id: string;
  kind: MountKind;
  def: MountDef;
  /** Seat anchor in the mount's root frame. */
  seat: Vec3;
}

export interface BotSpec {
  id: string;
  centre: [number, number];
  radius: number;
  /** Walk direction around the loop (1 or -1). */
  dir?: number;
}

export interface CastleInfo {
  id: string;
  centre: Vec3;
  perch: Vec3;
  perchYawDeg: number;
}

// ---------------------------------------------------------------------------------------------
// Shared helpers (used by the client prediction world too)
// ---------------------------------------------------------------------------------------------

export const DEG = Math.PI / 180;

export function yawQ(yawDeg: number): Quat {
  return axisAngle([0, 1, 0], yawDeg * DEG);
}

/** Mount body rotation: yaw about Y, nose-up pitch, bank (right wing down positive). */
export function mountRotation(s: Pick<MountState, "yaw" | "pitch" | "roll">): Quat {
  return qmul(qmul(yawQ(s.yaw), axisAngle([1, 0, 0], -s.pitch * DEG)), axisAngle([0, 0, 1], s.roll * DEG));
}

export function rotY(v: Vec3, yawDeg: number): Vec3 {
  const a = yawDeg * DEG;
  return [v[0] * Math.cos(a) + v[2] * Math.sin(a), v[1], -v[0] * Math.sin(a) + v[2] * Math.cos(a)];
}

export function seatWorld(cfg: MountConfig, s: MountState): Vec3 {
  const o = rotY(cfg.seat, s.yaw);
  return [s.position[0] + o[0], s.position[1] + o[1], s.position[2] + o[2]];
}

function yawOfQuat(q: readonly number[]): number {
  const [x, y, z, w] = q as [number, number, number, number];
  // Forward (+Z) rotated by q, projected on XZ.
  const fx = 2 * (x * z + w * y);
  const fz = 1 - 2 * (x * x + y * y);
  return Math.atan2(fx, fz) / DEG;
}

/** Find rideable roots in the document: `mount` / `vehicle` behaviours with a saddle/seat anchor. */
export function mountConfigs(state: WorldState): MountConfig[] {
  const out: MountConfig[] = [];
  for (const e of Object.values(state.entities)) {
    if (e.parent !== null) continue;
    const isVehicle = e.behaviours.some((b) => b.key === "vehicle") || e.type === "vehicle";
    const isMount = e.behaviours.some((b) => b.key === "mount");
    if (!isVehicle && !isMount) continue;
    const anchor = e.anchors["saddle"] ?? e.anchors["seat"];
    if (!anchor) continue;
    const fly = e.behaviours.some((b) => b.key === "mount" && (b.params as Record<string, unknown>)["fly"] === true) || e.tags.includes("flying");
    // Vehicle presets (tractor, sports-car, boat, plane...) as on the server; aircraft fly.
    const preset = vehiclePreset(String((e.behaviours.find((b) => b.key === "vehicle")?.params as Record<string, unknown> | undefined)?.["kind"] ?? ""));
    const kind: MountKind = isVehicle ? (preset?.model === "dragon" ? "flyer" : "vehicle") : fly ? "flyer" : "ground";
    out.push({ id: e.id, kind, def: isVehicle && preset ? preset.def : kind === "vehicle" ? KART_DEF : kind === "flyer" ? DRAGON_DEF : HORSE_DEF, seat: [anchor.position[0], anchor.position[1], anchor.position[2]] });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Ids of every descendant of a mount root (their colliders would stay behind when it moves). */
export function mountPartIds(state: WorldState, mountIds: ReadonlySet<string>): Set<string> {
  const s = new Set<string>();
  for (const e of Object.values(state.entities)) {
    let p = e.parent;
    for (let g = 0; p !== null && g < 64; g++) {
      if (mountIds.has(p)) {
        s.add(e.id);
        break;
      }
      p = state.entities[p]?.parent ?? null;
    }
  }
  return s;
}

export function drawbridgeOf(state: WorldState): Entity | null {
  for (const e of Object.values(state.entities)) if (e.behaviours.some((b) => b.key === "drawbridge")) return e;
  return null;
}

export function drawbridgeWanted(e: Entity): "open" | "closed" {
  const b = e.behaviours.find((x) => x.key === "drawbridge");
  return (b?.params as Record<string, unknown> | undefined)?.["state"] === "closed" ? "closed" : "open";
}

/** Root of an entity's asset tree (the entity whose descendants include it). */
export function rootOf(state: WorldState, id: string): string {
  let cur = id;
  for (let g = 0; g < 64; g++) {
    const p = state.entities[cur]?.parent;
    if (!p) return cur;
    cur = p;
  }
  return cur;
}

/**
 * Resting tilt of a lowered drawbridge (degrees about its hinge axis) so its outer end rests on the
 * far bank: procgen hinges the bridge 0.55 m above the gate floor with no moat ditch, which would
 * leave a lip taller than the character's autostep. Null when the bridge has no such lip.
 */
export function bridgeRestTilt(bridge: Entity): { axis: Vec3; deg: number } | null {
  const b = bridge.behaviours.find((x) => x.key === "drawbridge");
  const axis = ((b?.params as Record<string, unknown> | undefined)?.["axis"] as Vec3 | undefined) ?? [1, 0, 0];
  const len = bridge.anchors["outerEnd"]?.position[2] ?? bridge.bounds.max[2];
  const lip = bridge.transform.position[1] - 0.05;
  if (!(len > 0.5) || lip <= 0.05) return null;
  return { axis, deg: (Math.asin(Math.min(0.5, lip / len)) * 180) / Math.PI };
}

/** Whether the bridge sits fully lowered (no clip, or the lower clip has finished). */
export function bridgeAtRest(clip: string | null, time: number, anim: AnimationSet | undefined): boolean {
  if (clip === null) return true;
  if (clip !== "bridge-lower") return false;
  return time >= (anim?.clips.find((c) => c.name === clip)?.duration ?? 2.5) - 1e-6;
}

/**
 * World pose of the drawbridge collider for a clip time: the document world transform times the
 * clip's rotation delta (the bridge part's rest rotation is the document rotation).
 */
export function bridgePose(state: WorldState, bridge: Entity, anim: AnimationSet | undefined, clip: string | null, time: number): { position: Vec3; rotation: Quat } {
  const wt = worldTransform(state, bridge.id);
  const base: Quat = [wt.rotation[0], wt.rotation[1], wt.rotation[2], wt.rotation[3]];
  const position: Vec3 = [wt.position[0], wt.position[1], wt.position[2]];
  const tilt = bridgeAtRest(clip, time, anim) ? bridgeRestTilt(bridge) : null;
  if (tilt) return { position, rotation: qmul(base, axisAngle(tilt.axis, tilt.deg * DEG)) };
  if (!anim || !clip) return { position, rotation: base };
  const c = anim.clips.find((x) => x.name === clip);
  const key = Object.keys(anim.partIds).find((k) => anim.partIds[k] === bridge.id);
  if (!c || !key) return { position, rotation: base };
  const pose = evaluateClip(c, anim.rest, time).get(key);
  if (!pose) return { position, rotation: base };
  const r = anim.rest[key]?.rotation ?? [0, 0, 0, 1];
  const inv: Quat = [-r[0], -r[1], -r[2], r[3]];
  return { position, rotation: qmul(base, qmul(inv, pose.rotation)) };
}

/** Make sure moving things (mounts, drawbridge) have kinematic colliders after a sync. */
export function ensureKinematic(world: PhysicsWorld, state: WorldState, ids: readonly string[]): void {
  for (const id of ids) {
    const e = state.entities[id];
    if (!e || !world.hasEntity(id) || world.isKinematic(id)) continue;
    world.upsertEntity(e, worldTransform(state, id), { kinematic: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Simulated network link
// ---------------------------------------------------------------------------------------------

/** One-way delayed delivery (half the configured round trip each way). */
export class DelayLine<T> {
  private q: { at: number; msg: T }[] = [];
  constructor(public delayMs: number) {}
  push(msg: T, now: number): void {
    this.q.push({ at: now + this.delayMs, msg });
  }
  /** Messages due at `now`, in send order. */
  drain(now: number): T[] {
    let n = 0;
    while (n < this.q.length && (this.q[n] as { at: number }).at <= now) n++;
    if (!n) return [];
    return this.q.splice(0, n).map((x) => x.msg);
  }
  clear(): void {
    this.q = [];
  }
  get size(): number {
    return this.q.length;
  }
}

// ---------------------------------------------------------------------------------------------
// Authority
// ---------------------------------------------------------------------------------------------

interface PlayerRec {
  id: string;
  state: CharacterState;
  lastSeq: number;
  interactHeld: boolean;
  bot: BotSpec | null;
  botAngle: number;
}

interface MountRec {
  cfg: MountConfig;
  state: MountState;
  ai: MountSnapshot["ai"];
  circle: number;
  awayT: number;
}

export interface AuthorityOptions {
  world: () => WorldState;
  physics: PhysicsWorld;
  /** Clips of asset roots (castle drawbridge, chests) by root id. */
  animations: (rootId: string) => AnimationSet | undefined;
  castle?: CastleInfo | null;
  /** Wall clock in ms (tests inject a fake one). */
  now?: () => number;
}

export class SandboxAuthority {
  readonly physics: PhysicsWorld;
  private readonly players = new Map<string, PlayerRec>();
  private readonly mounts = new Map<string, MountRec>();
  private readonly inbox = new Map<string, SequencedFrame[]>();
  private revision = -1;
  private bridge: { id: string; clip: string | null; t: number } | null = null;
  private readonly chests: Record<string, number> = {};
  tick = 0;
  time = 0;
  private disposed = false;

  constructor(private readonly opts: AuthorityOptions) {
    this.physics = opts.physics;
    this.sync();
    const state = opts.world();
    for (const cfg of mountConfigs(state)) {
      const wt = worldTransform(state, cfg.id);
      const yaw = yawOfQuat(wt.rotation);
      const rec: MountRec = { cfg, state: createMountState(cfg.def, [wt.position[0], wt.position[1], wt.position[2]], yaw, false), ai: "idle", circle: 0, awayT: 0 };
      if (cfg.kind === "flyer" && opts.castle) {
        rec.ai = "circling";
        rec.state = createMountState(cfg.def, this.circlePoint(0), 90, true);
      }
      this.mounts.set(cfg.id, rec);
    }
    this.syncMountColliders();
  }

  // ------------------------------------------------------------------------------- players

  join(id: string, position: Vec3, yawDeg: number, bot: BotSpec | null = null): void {
    this.players.set(id, { id, state: createCharacterState(position, yawDeg), lastSeq: 0, interactHeld: false, bot, botAngle: 0 });
    this.inbox.set(id, []);
  }

  /** Queue an input frame (already delayed by the link). */
  receive(id: string, frame: SequencedFrame): void {
    this.inbox.get(id)?.push(frame);
  }

  teleport(id: string, position: Vec3, yawDeg?: number): void {
    const p = this.players.get(id);
    if (!p) return;
    if (p.state.mountId) this.release(p);
    p.state = teleportCharacter(p.state, position, yawDeg);
  }

  character(id: string): CharacterState | undefined {
    return this.players.get(id)?.state;
  }

  mountState(id: string): MountRec | undefined {
    return this.mounts.get(id);
  }

  /** Bring the dragon (any flyer) down to its perch now (tests, "call the dragon"). */
  callDragon(instant = false): void {
    const c = this.opts.castle;
    for (const m of this.mounts.values()) {
      if (m.cfg.kind !== "flyer" || m.ai === "ridden") continue;
      if (instant && c) {
        m.state = { ...createMountState(m.cfg.def, c.perch, c.perchYawDeg, false), teleports: m.state.teleports + 1 };
        m.ai = "perched";
      } else m.ai = "landing";
      m.awayT = 0;
    }
  }

  // ------------------------------------------------------------------------------- loop

  private sync(): void {
    const state = this.opts.world();
    if (state.revision === this.revision) return;
    this.revision = state.revision;
    this.physics.syncFromWorldState(state);
    const ids = mountConfigs(state).map((m) => m.id);
    const br = drawbridgeOf(state);
    if (br) ids.push(br.id);
    ensureKinematic(this.physics, state, ids);
  }

  private circlePoint(angle: number): Vec3 {
    const c = this.opts.castle!;
    const r = 34;
    return [c.centre[0] + Math.sin(angle) * r, c.centre[1] + 26, c.centre[2] + Math.cos(angle) * r];
  }

  private canFlyFor(id: string): boolean {
    const rules = this.opts.world().rules;
    return canFly(rules, flightGrantFor(rules, id));
  }

  /** Advance one fixed step and return the snapshot to send. */
  step(dt = DEFAULT_TIMESTEP): Snapshot {
    this.sync();
    const state = this.opts.world();
    this.time += dt;
    this.tick++;
    // Drawbridge: wanted state → clip time.
    const br = drawbridgeOf(state);
    if (br) {
      const root = rootOf(state, br.id);
      const anim = this.opts.animations(root);
      const want = drawbridgeWanted(br);
      if (!this.bridge || this.bridge.id !== br.id) this.bridge = { id: br.id, clip: want === "closed" ? "bridge-raise" : null, t: want === "closed" ? 99 : 0 };
      const clipFor = want === "closed" ? "bridge-raise" : "bridge-lower";
      const dur = (c: string) => anim?.clips.find((x) => x.name === c)?.duration ?? 2.5;
      if (this.bridge.clip !== clipFor && !(want === "open" && this.bridge.clip === null)) {
        const prevDur = this.bridge.clip ? dur(this.bridge.clip) : 0;
        const prog = this.bridge.clip ? Math.min(1, this.bridge.t / prevDur) : 1;
        this.bridge.clip = clipFor;
        this.bridge.t = (1 - prog) * dur(clipFor);
      } else if (this.bridge.clip) this.bridge.t = Math.min(dur(this.bridge.clip), this.bridge.t + dt);
      this.bridge.t = Math.min(this.bridge.t, this.bridge.clip ? dur(this.bridge.clip) : 0);
      const pose = bridgePose(state, br, anim, this.bridge.clip, this.bridge.t);
      this.physics.setKinematicTarget(br.id, pose);
    } else this.bridge = null;

    this.mountAi(dt);
    this.syncMountColliders();
    this.physics.step();

    for (const p of this.players.values()) {
      if (p.bot) {
        this.stepBot(p, dt);
        continue;
      }
      const frames = this.inbox.get(p.id) ?? [];
      this.inbox.set(p.id, []);
      for (const f of frames) {
        if (f.seq <= p.lastSeq) continue;
        p.lastSeq = f.seq;
        const dtf = Math.max(0, Math.min(0.25, f.dt));
        if (f.interact && !p.interactHeld) this.interact(p);
        p.interactHeld = f.interact;
        this.stepPlayer(p, f, dtf);
      }
    }
    return this.snapshot();
  }

  /** One player input: riding → the mount controller; otherwise the character controller. */
  private stepPlayer(p: PlayerRec, f: MoveInput, dt: number): void {
    const m = p.state.mountId ? this.mounts.get(p.state.mountId) : undefined;
    if (m) {
      m.state = stepMount(this.physics, m.cfg.def, m.state, f, dt, { excludeIds: [m.cfg.id] });
      p.state = seatRider(stepCharacter(this.physics, p.state, f, dt), m.state, seatWorld(m.cfg, m.state));
      this.physics.setKinematicTarget(m.cfg.id, { position: m.state.position, rotation: mountRotation(m.state) });
      return;
    }
    p.state = stepCharacter(this.physics, p.state, f, dt, { canFly: this.canFlyFor(p.id) });
  }

  private interact(p: PlayerRec): void {
    if (p.state.mountId) {
      this.release(p);
      return;
    }
    const centre: Vec3 = [p.state.position[0], p.state.position[1] + 0.9, p.state.position[2]];
    let best: MountRec | null = null;
    let bestD = INTERACTION_REACH;
    for (const m of this.mounts.values()) {
      if (m.state.riderId !== null || (m.ai !== "perched" && m.ai !== "idle")) continue;
      const s = seatWorld(m.cfg, m.state);
      const d = Math.hypot(s[0] - centre[0], s[1] - centre[1], s[2] - centre[2]);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    if (best) {
      const r = mount(p.state, best.state, seatWorld(best.cfg, best.state), p.id, best.cfg.id);
      if (r.ok) {
        p.state = r.character;
        best.state = r.mount;
        best.ai = "ridden";
      }
      return;
    }
    // Chests: open the nearest one in reach.
    const state = this.opts.world();
    for (const e of Object.values(state.entities)) {
      if (e.parent !== null || !e.behaviours.some((b) => b.key === "chest") || this.chests[e.id] !== undefined) continue;
      const wt = worldTransform(state, e.id);
      if (Math.hypot(wt.position[0] - centre[0], wt.position[1] - centre[1], wt.position[2] - centre[2]) < INTERACTION_REACH) {
        this.chests[e.id] = this.time;
        return;
      }
    }
  }

  private release(p: PlayerRec): void {
    const m = p.state.mountId ? this.mounts.get(p.state.mountId) : undefined;
    if (!m) {
      p.state = { ...p.state, mountId: null };
      return;
    }
    const r = dismount(this.physics, p.state, m.state, { def: m.cfg.def, excludeIds: [m.cfg.id] });
    p.state = r.character;
    m.state = r.mount;
    m.ai = m.cfg.kind === "flyer" ? (m.state.grounded ? "perched" : "landing") : "idle";
    m.awayT = 0;
  }

  private mountAi(dt: number): void {
    const c = this.opts.castle;
    for (const m of this.mounts.values()) {
      if (m.cfg.kind !== "flyer" || !c || m.ai === "ridden") continue;
      const near = [...this.players.values()].some((p) => !p.bot && Math.hypot(p.state.position[0] - c.perch[0], p.state.position[2] - c.perch[2]) < 25);
      if (m.ai === "circling") {
        if (near) {
          m.ai = "landing";
          continue;
        }
        m.circle += (10 / 34) * dt;
        const prev = m.state.position;
        const pos = this.circlePoint(m.circle);
        const yaw = Math.atan2(pos[0] - prev[0], pos[2] - prev[2]) / DEG;
        m.state = { ...m.state, position: pos, velocity: [(pos[0] - prev[0]) / dt, (pos[1] - prev[1]) / dt, (pos[2] - prev[2]) / dt], yaw, pitch: 0, roll: -18, speed: 10, grounded: false };
      } else if (m.ai === "landing") {
        const to = c.perch;
        const p = m.state.position;
        const d = Math.hypot(to[0] - p[0], to[1] - p[1], to[2] - p[2]);
        const stepLen = 12 * dt;
        if (d <= stepLen) {
          m.state = { ...m.state, position: [...to] as Vec3, velocity: [0, 0, 0], yaw: c.perchYawDeg, pitch: 0, roll: 0, speed: 0, grounded: true };
          m.ai = "perched";
          m.awayT = 0;
        } else {
          const k = stepLen / d;
          const pos: Vec3 = [p[0] + (to[0] - p[0]) * k, p[1] + (to[1] - p[1]) * k, p[2] + (to[2] - p[2]) * k];
          m.state = { ...m.state, position: pos, velocity: [(pos[0] - p[0]) / dt, (pos[1] - p[1]) / dt, (pos[2] - p[2]) / dt], yaw: Math.atan2(to[0] - p[0], to[2] - p[2]) / DEG, pitch: -10, roll: 0, speed: 12, grounded: false };
        }
      } else if (m.ai === "perched") {
        m.awayT = near ? 0 : m.awayT + dt;
        if (m.awayT > 20) {
          m.ai = "circling";
          m.circle = Math.atan2(m.state.position[0] - c.centre[0], m.state.position[2] - c.centre[2]);
          m.state = { ...m.state, grounded: false, teleports: m.state.teleports + 1 };
        }
      }
    }
  }

  private syncMountColliders(): void {
    for (const m of this.mounts.values()) this.physics.setKinematicTarget(m.cfg.id, { position: m.state.position, rotation: mountRotation(m.state) });
  }

  private stepBot(p: PlayerRec, dt: number): void {
    const b = p.bot!;
    const dir = b.dir ?? 1;
    p.botAngle += (dir * 2.2 * dt) / b.radius;
    const tx = b.centre[0] + Math.sin(p.botAngle + dir * 0.5) * b.radius;
    const tz = b.centre[1] + Math.cos(p.botAngle + dir * 0.5) * b.radius;
    const yaw = Math.atan2(tx - p.state.position[0], tz - p.state.position[2]) / DEG;
    p.state = stepCharacter(this.physics, p.state, { move: [0, 0.5], yawDeg: yaw, jump: false, sprint: false, flyUp: false, flyDown: false }, dt);
  }

  snapshot(): Snapshot {
    return {
      time: this.time,
      tick: this.tick,
      players: [...this.players.values()].map((p) => ({ id: p.id, state: p.state, lastSeq: p.lastSeq, bot: p.bot !== null })),
      mounts: [...this.mounts.values()].map((m) => ({ id: m.cfg.id, kind: m.cfg.kind, state: m.state, ai: m.ai })),
      bridge: this.bridge ? { id: this.bridge.id, clip: this.bridge.clip, time: this.bridge.t, pose: this.physics.getEntityPose(this.bridge.id) as { position: Vec3; rotation: Quat } | null } : null,
      chests: { ...this.chests },
    };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.physics.dispose();
  }
}

export type { AnimationClipData };
