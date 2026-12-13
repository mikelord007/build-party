/**
 * Local PlayerSource + InputSink for the sandbox, built on the shared simulation controllers:
 *
 * - the in-process {@link SandboxAuthority} (30 Hz, own PhysicsWorld) is the "server";
 * - the local avatar is a `PredictedCharacter` on a second, client-side PhysicsWorld synced from the
 *   same document; each input is predicted immediately, sent through a simulated delay, and
 *   reconciled against the authority's snapshot (`lastProcessedSeq` + replay, ErrorSmoother);
 * - while riding, the mount is predicted with `stepMount` and reconciled the same way;
 * - demo bots and riderless mounts are rendered from `SnapshotInterpolator`s.
 *
 * Rapier loads lazily (`initPhysics`); until then the avatar stands at spawn.
 * Everything here is local simulation; nothing talks to a network.
 */
import type { PlayerInput, WorldState } from "@buildparty/protocol";
import { flightGrantFor } from "@buildparty/protocol";
import {
  type CharacterState,
  type MountState,
  PhysicsWorld,
  PredictedCharacter,
  SnapshotInterpolator,
  canFly,
  cloneCharacterState,
  createCharacterState,
  initPhysics,
  seatRider,
  stepMount,
  teleportCharacter,
} from "@buildparty/simulation";
import { axisAngle, qmul } from "../engine/animation";
import { bumpCounter } from "../engine/disposables";
import type { AnimationSet, EntityRuntimeState, InputSink, LocalIdentity, LocalPlayerPose, PlayerSource, RemoteAvatar, Vec3 } from "../engine/sources";
import {
  type BotSpec,
  type CastleInfo,
  DelayLine,
  type MountConfig,
  type SequencedFrame,
  SandboxAuthority,
  type Snapshot,
  bridgeAtRest,
  bridgePose,
  bridgeRestTilt,
  drawbridgeOf,
  ensureKinematic,
  mountConfigs,
  mountPartIds,
  mountRotation,
  rootOf,
  seatWorld,
} from "./authority";

export interface DemoBotSpec extends BotSpec {
  name: string;
  slot: number;
  body: RemoteAvatar["look"]["body"];
  hat: RemoteAvatar["look"]["hat"];
  pointAt?: Vec3;
}

export interface LocalPlayersDeps {
  identity: LocalIdentity;
  spawn: Vec3;
  /** Initial heading (protocol yaw: 0 = +Z). */
  spawnYawDeg?: number;
  /** Current document. */
  world: () => WorldState;
  /** Collision proxy meshes by content hash (gatehouse arch...). */
  collisionMeshes: ReadonlyMap<string, { vertices: Float32Array; indices: Uint32Array }>;
  animations: (rootId: string) => AnimationSet | undefined;
  castle?: CastleInfo | null;
  bots?: readonly DemoBotSpec[];
  /** Simulated round trip in ms (default 60). */
  latencyMs?: number;
}

/** Live / disposed PhysicsWorld counts (leak test). */
export const physicsCounters = { created: 0, disposed: 0 };

interface Pose3 {
  position: Vec3;
  yaw: number;
}

const STEP = 1 / 30;

export class LocalPlayers implements PlayerSource, InputSink {
  readonly stepSeconds = STEP;
  private ident: LocalIdentity;
  private readonly listeners = new Set<(e: { type: "identity" } | { type: "teleport" }) => void>();
  private lastSeq = -1;
  /** Count of frames received (tests). */
  framesReceived = 0;
  lastInput: PlayerInput | null = null;

  // Physics (null until Rapier has loaded).
  private client: PhysicsWorld | null = null;
  private authority: SandboxAuthority | null = null;
  private predicted: PredictedCharacter | null = null;
  private loop: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private readyPromise: Promise<void>;
  private clientRevision = -1;
  private ghostCache: { revision: number; ids: Set<string> } = { revision: -1, ids: new Set() };

  // Link.
  private readonly up: DelayLine<{ id: string; frame: SequencedFrame }>;
  private readonly down: DelayLine<Snapshot>;
  private authAcc = 0;
  private authLast = 0;

  // Local render state.
  private prevPos: Vec3;
  private currPos: Vec3;
  private pendingState: CharacterState;
  private lastSmooth = performance.now();
  private renderOffset: Vec3 = [0, 0, 0];
  private mountCfgs = new Map<string, MountConfig>();
  private predictedMount: MountState | null = null;
  private prevMountPos: Vec3 | null = null;
  private latest: Snapshot | null = null;
  private readonly interps = new Map<string, SnapshotInterpolator>();
  private readonly mountExtra = new Map<string, { pitch: number; roll: number; speed: number; grounded: boolean; ai: string; vy: number }>();
  // Flight (no flight bit in PlayerInput: on = one flyUp frame; off = hold flyDown until grounded).
  private flyUpOnce = false;
  private holdFlyDown = false;
  private interactOnce = false;
  /** Reconciliation diagnostics. */
  readonly recon = { count: 0, lastError: 0, maxError: 0, sumError: 0, replayed: 0 };

  constructor(private readonly deps: LocalPlayersDeps) {
    this.ident = deps.identity;
    this.prevPos = [...deps.spawn];
    this.currPos = [...deps.spawn];
    this.pendingState = createCharacterState(deps.spawn, deps.spawnYawDeg ?? 0);
    const half = (deps.latencyMs ?? 60) / 2;
    this.up = new DelayLine(half);
    this.down = new DelayLine(half);
    this.readyPromise = initPhysics().then(() => this.start());
    this.readyPromise.catch((err) => console.error("physics failed to load", err));
  }

  /** Resolves once Rapier and both worlds are up. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  get physicsReady(): boolean {
    return this.predicted !== null;
  }

  private makeWorld(): PhysicsWorld {
    const w = new PhysicsWorld({
      resolveMesh: (hash) => {
        const m = this.deps.collisionMeshes.get(hash);
        return m ? { vertices: m.vertices, indices: m.indices } : null;
      },
      isGhost: (e) => e.tags.includes("ghost") || e.tags.includes("pending") || this.ghostIds().has(e.id),
    });
    physicsCounters.created++;
    bumpCounter("physicsWorlds", 1);
    return w;
  }

  /** Mount sub-parts never collide (their document pose stays behind when the mount moves). */
  private ghostIds(): Set<string> {
    const s = this.deps.world();
    if (this.ghostCache.revision !== s.revision) this.ghostCache = { revision: s.revision, ids: mountPartIds(s, new Set(mountConfigs(s).map((m) => m.id))) };
    return this.ghostCache.ids;
  }

  private start(): void {
    if (this.disposed) return;
    const state = this.deps.world();
    for (const m of mountConfigs(state)) this.mountCfgs.set(m.id, m);
    this.authority = new SandboxAuthority({ world: this.deps.world, physics: this.makeWorld(), animations: this.deps.animations, castle: this.deps.castle ?? null });
    this.client = this.makeWorld();
    this.syncClient();
    this.authority.join(this.ident.id, this.pendingState.position, this.pendingState.yaw);
    for (const b of this.deps.bots ?? []) {
      const y = this.groundY(b.centre[0] + Math.sin(0.5) * b.radius, b.centre[1] + Math.cos(0.5) * b.radius);
      this.authority.join(b.id, [b.centre[0], y, b.centre[1] + b.radius], 90, b);
      this.interps.set(b.id, new SnapshotInterpolator());
    }
    for (const m of this.mountCfgs.keys()) this.interps.set(m, new SnapshotInterpolator());
    this.predicted = new PredictedCharacter(this.client, this.pendingState, () => ({ canFly: this.canFlyNow() }), { firstSeq: 1 });
    this.authLast = performance.now();
    this.loop = setInterval(() => this.serverLoop(), 1000 / 60);
  }

  private groundY(x: number, z: number): number {
    const hit = this.client?.raycast([x, 500, z], [0, -1, 0], 1000);
    return hit ? hit.point[1] + 0.05 : 0;
  }

  private canFlyNow(): boolean {
    const rules = this.deps.world().rules;
    return canFly(rules, flightGrantFor(rules, this.ident.id));
  }

  private syncClient(): void {
    const c = this.client;
    if (!c) return;
    const s = this.deps.world();
    if (s.revision === this.clientRevision) return;
    this.clientRevision = s.revision;
    c.syncFromWorldState(s);
    const ids = [...this.mountCfgs.keys()];
    const br = drawbridgeOf(s);
    if (br) ids.push(br.id);
    ensureKinematic(c, s, ids);
  }

  /** The "server" side of the link: run due authority ticks and publish delayed snapshots. */
  private serverLoop(): void {
    const a = this.authority;
    if (!a || this.disposed) return;
    const now = performance.now();
    for (const m of this.up.drain(now)) a.receive(m.id, m.frame);
    this.authAcc += Math.min(250, now - this.authLast) / 1000;
    this.authLast = now;
    let n = 0;
    while (this.authAcc >= STEP && n < 8) {
      this.authAcc -= STEP;
      n++;
      this.down.push(a.step(STEP), now);
    }
    this.pump(now);
  }

  /** Apply snapshots that have "arrived". */
  private pump(now = performance.now()): void {
    const p = this.predicted;
    if (!p) return;
    const snaps = this.down.drain(now);
    if (!snaps.length) return;
    for (const snap of snaps) {
      for (const pl of snap.players) {
        if (pl.bot) this.interps.get(pl.id)?.push({ time: snap.time, position: [...pl.state.position], yaw: pl.state.yaw, velocity: [...pl.state.velocity], teleports: pl.state.teleports });
      }
      for (const m of snap.mounts) {
        this.interps.get(m.id)?.push({ time: snap.time, position: [...m.state.position], yaw: m.state.yaw, teleports: m.state.teleports });
        this.mountExtra.set(m.id, { pitch: m.state.pitch, roll: m.state.roll, speed: m.state.speed, grounded: m.state.grounded, ai: m.ai, vy: m.state.velocity[1] });
      }
    }
    const snap = snaps[snaps.length - 1] as Snapshot;
    this.latest = snap;
    this.serverClock = { server: snap.time, local: now / 1000 };
    const me = snap.players.find((x) => x.id === this.ident.id);
    if (me) this.reconcile(me.state, me.lastSeq, snap);
  }

  private serverClock = { server: 0, local: 0 };

  /** Server time estimate at local time `nowMs` (for interpolation). */
  private serverNow(nowMs: number): number {
    return this.serverClock.server + (nowMs / 1000 - this.serverClock.local);
  }

  private reconcile(server: CharacterState, lastSeq: number, snap: Snapshot): void {
    const p = this.predicted!;
    const c = this.client!;
    this.syncClient();
    this.applyKinematics(snap);
    const before: Vec3 = [...p.state.position];
    const teleportsBefore = p.state.teleports;
    let replayed = 0;
    if (server.mountId) {
      const cfg = this.mountCfgs.get(server.mountId);
      const ms = snap.mounts.find((m) => m.id === server.mountId);
      p.buffer.acknowledge(lastSeq);
      if (cfg && ms) {
        let mount: MountState = { ...ms.state, position: [...ms.state.position], velocity: [...ms.state.velocity] };
        let ch = cloneCharacterState(server);
        for (const inp of p.buffer.pending(lastSeq)) {
          mount = stepMount(c, cfg.def, mount, inp, inp.dt, { excludeIds: [cfg.id] });
          ch = seatRider(ch, mount, seatWorld(cfg, mount));
          replayed++;
        }
        this.predictedMount = mount;
        p.state = ch;
      } else p.state = cloneCharacterState(server);
      const d: Vec3 = [before[0] - p.state.position[0], before[1] - p.state.position[1], before[2] - p.state.position[2]];
      if (p.state.teleports !== teleportsBefore) p.smoother.reset();
      else p.smoother.add(d);
      this.noteError(Math.hypot(d[0], d[1], d[2]), replayed, p.state.teleports !== teleportsBefore);
    } else {
      this.predictedMount = null;
      const r = p.reconcile(server, lastSeq);
      this.noteError(r.error, r.replayed, r.state.teleports !== teleportsBefore);
    }
    if (p.state.teleports !== teleportsBefore) {
      this.prevPos = [...p.state.position];
      this.prevMountPos = this.predictedMount ? [...this.predictedMount.position] : null;
    }
    this.currPos = [...p.state.position];
    if (this.holdFlyDown && (!p.state.flying || p.state.grounded)) this.holdFlyDown = false;
  }

  private noteError(err: number, replayed: number, teleport: boolean): void {
    if (teleport) return;
    this.recon.count++;
    this.recon.lastError = err;
    this.recon.maxError = Math.max(this.recon.maxError, err);
    this.recon.sumError += err;
    this.recon.replayed = replayed;
  }

  /** Mirror the authority's kinematic movers (other mounts, drawbridge) into the client world. */
  private applyKinematics(snap: Snapshot): void {
    const c = this.client!;
    for (const m of snap.mounts) {
      if (m.id === this.predicted?.state.mountId) continue;
      c.setKinematicTarget(m.id, { position: m.state.position, rotation: mountRotation(m.state) });
    }
    if (snap.bridge?.pose) c.setKinematicTarget(snap.bridge.id, snap.bridge.pose);
    c.step();
  }

  // ------------------------------------------------------------------------------- InputSink

  send(frame: PlayerInput): void {
    if (frame.seq <= this.lastSeq) return;
    this.lastSeq = frame.seq;
    this.framesReceived++;
    this.lastInput = frame;
    const p = this.predicted;
    if (!p || this.disposed) return;
    this.pump();
    this.syncClient();
    const input = {
      move: frame.move,
      yawDeg: frame.yawDeg,
      jump: frame.jump,
      sprint: frame.sprint,
      flyUp: frame.flyUp || this.flyUpOnce,
      flyDown: frame.flyDown || this.holdFlyDown,
    };
    this.flyUpOnce = false;
    const interact = frame.interact || this.interactOnce;
    this.interactOnce = false;
    this.prevPos = [...this.currPos];
    const ridingId = p.state.mountId;
    const cfg = ridingId ? this.mountCfgs.get(ridingId) : undefined;
    const seq = p.applyInput(input, frame.dt);
    if (cfg && this.predictedMount) {
      this.prevMountPos = [...this.predictedMount.position];
      this.predictedMount = stepMount(this.client!, cfg.def, this.predictedMount, input, frame.dt, { excludeIds: [cfg.id] });
      p.state = seatRider(p.state, this.predictedMount, seatWorld(cfg, this.predictedMount));
      this.client!.setKinematicTarget(cfg.id, { position: this.predictedMount.position, rotation: mountRotation(this.predictedMount) });
    }
    this.currPos = [...p.state.position];
    this.up.push({ id: this.ident.id, frame: { ...seq, interact } }, performance.now());
  }

  // ------------------------------------------------------------------------------- PlayerSource

  identity(): LocalIdentity {
    return this.ident;
  }

  setIdentity(id: LocalIdentity): void {
    this.ident = id;
    for (const l of [...this.listeners]) l({ type: "identity" });
  }

  local(alpha: number): LocalPlayerPose {
    this.pump();
    const p = this.predicted;
    const a = Math.max(0, Math.min(1, alpha));
    const now = performance.now();
    if (p) {
      const dt = (now - this.lastSmooth) / 1000;
      this.lastSmooth = now;
      if (dt > 0) this.renderOffset = p.smoother.update(dt);
    }
    const s = p?.state ?? this.pendingState;
    const o = this.renderOffset;
    const pos: Vec3 = [this.prevPos[0] + (this.currPos[0] - this.prevPos[0]) * a + o[0], this.prevPos[1] + (this.currPos[1] - this.prevPos[1]) * a + o[1], this.prevPos[2] + (this.currPos[2] - this.prevPos[2]) * a + o[2]];
    return { position: pos, yawDeg: s.yaw, velocity: [...s.velocity] as Vec3, grounded: s.grounded || s.mountId !== null, flying: s.flying, sprinting: this.lastInput?.sprint ?? false };
  }

  remotes(nowMs: number): readonly RemoteAvatar[] {
    this.pump();
    const out: RemoteAvatar[] = [];
    if (!this.latest) return out;
    const t = this.serverNow(nowMs);
    for (const b of this.deps.bots ?? []) {
      const sample = this.interps.get(b.id)?.sample(t);
      if (!sample) continue;
      const st = this.latest.players.find((x) => x.id === b.id)?.state;
      const pointing = b.pointAt && Math.floor(t / 6) % 2 === 1 ? b.pointAt : null;
      out.push({
        id: b.id,
        name: b.name,
        look: { body: b.body, hat: b.hat, face: "dots", colourSlot: b.slot },
        role: "builder",
        position: sample.position,
        yawDeg: sample.yaw,
        speed: st ? Math.hypot(st.velocity[0], st.velocity[2]) : 0,
        grounded: st?.grounded ?? true,
        typing: Math.floor(t / 5) % 3 === 2,
        pointing,
      });
    }
    return out;
  }

  entityStates(nowMs: number): ReadonlyMap<string, EntityRuntimeState> {
    this.pump();
    const map = new Map<string, EntityRuntimeState>();
    const snap = this.latest;
    if (!snap) return map;
    const t = this.serverNow(nowMs);
    const mine = this.predicted?.state.mountId ?? null;
    for (const [id, cfg] of this.mountCfgs) {
      let pos: Vec3, yaw: number, extra = this.mountExtra.get(id);
      if (id === mine && this.predictedMount) {
        const pm = this.predictedMount;
        const prev = this.prevMountPos ?? pm.position;
        const a = this.alpha;
        const o = this.renderOffset;
        pos = [prev[0] + (pm.position[0] - prev[0]) * a + o[0], prev[1] + (pm.position[1] - prev[1]) * a + o[1], prev[2] + (pm.position[2] - prev[2]) * a + o[2]];
        yaw = pm.yaw;
        extra = { pitch: pm.pitch, roll: pm.roll, speed: pm.speed, grounded: pm.grounded, ai: "ridden", vy: pm.velocity[1] };
      } else {
        const s = this.interps.get(id)?.sample(t);
        if (!s) continue;
        pos = s.position;
        yaw = s.yaw;
      }
      const e = extra ?? { pitch: 0, roll: 0, speed: 0, grounded: true, ai: "idle", vy: 0 };
      let clip: EntityRuntimeState["clip"];
      if (cfg.kind === "flyer") clip = { name: e.grounded ? "idle" : e.vy > 0.8 || e.ai === "landing" ? "flap" : "glide" };
      else if (cfg.kind === "ground") clip = { name: Math.abs(e.speed) > 7 ? "gallop" : Math.abs(e.speed) > 0.3 ? "walk" : "idle" };
      else clip = Math.abs(e.speed) > 0.3 ? { name: "wheel-spin", speed: Math.max(0.3, Math.abs(e.speed) / 8) } : null;
      map.set(id, { transform: { position: pos, rotation: mountRotation({ yaw, pitch: e.pitch, roll: e.roll }) }, clip });
    }
    if (snap.bridge) {
      const state = this.deps.world();
      const root = rootOf(state, snap.bridge.id);
      if (snap.bridge.clip) map.set(root, { clip: { name: snap.bridge.clip, time: snap.bridge.time } });
      // Fully lowered: the bridge rests on the far bank (same tilt as its collider).
      const br = state.entities[snap.bridge.id];
      const tilt = br && bridgeAtRest(snap.bridge.clip, snap.bridge.time, this.deps.animations(root)) ? bridgeRestTilt(br) : null;
      if (br && tilt) {
        const r = br.transform.rotation;
        map.set(br.id, { transform: { position: [...br.transform.position] as Vec3, rotation: qmul([r[0], r[1], r[2], r[3]], axisAngle(tilt.axis, (tilt.deg * Math.PI) / 180)) } });
      }
    }
    for (const [id, at] of Object.entries(snap.chests)) map.set(id, { clip: { name: "chest-open", time: Math.max(0, t - at) } });
    return map;
  }

  /** Render interpolation factor of the last `local()` call is not exposed; mounts use 1. */
  private get alpha(): number {
    return 1;
  }

  raycast(origin: Vec3, dir: Vec3, maxDist: number): { distance: number; id: string | null } | null {
    const c = this.client;
    if (!c) return null;
    const mine = this.predicted?.state.mountId;
    const hit = c.raycast(origin, dir, maxDist, mine ? { excludeIds: [mine] } : {});
    return hit ? { distance: hit.distance, id: hit.kind === "entity" ? hit.id : null } : null;
  }

  /** E from a button (touch "Use"): sent with the next frame. Returns what it will do, if anything. */
  interact(): string | null {
    this.interactOnce = true;
    return this.interactHint();
  }

  /** What E would do right now (HUD hint). */
  interactHint(): string | null {
    const p = this.predicted;
    if (!p) return null;
    if (p.state.mountId) return "Get off";
    const c: Vec3 = [p.state.position[0], p.state.position[1] + 0.9, p.state.position[2]];
    for (const m of this.latest?.mounts ?? []) {
      const cfg = this.mountCfgs.get(m.id);
      if (!cfg || m.state.riderId) continue;
      const s = seatWorld(cfg, m.state);
      if (Math.hypot(s[0] - c[0], s[1] - c[1], s[2] - c[2]) < 4) return cfg.kind === "vehicle" ? "Drive" : "Ride";
    }
    return null;
  }

  riding(): { id: string; kind: "flyer" | "ground" | "vehicle" } | null {
    const id = this.predicted?.state.mountId;
    const cfg = id ? this.mountCfgs.get(id) : undefined;
    return cfg ? { id: cfg.id, kind: cfg.kind } : null;
  }

  subscribe(listener: (event: { type: "identity" } | { type: "teleport" }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  teleport(position: Vec3, yawDeg?: number): void {
    const p = this.predicted;
    if (p) {
      this.authority?.teleport(this.ident.id, position, yawDeg);
      p.state = teleportCharacter({ ...p.state, mountId: null }, position, yawDeg);
      p.buffer.clear();
      p.smoother.reset();
      this.predictedMount = null;
      this.up.clear();
      this.down.clear();
    } else this.pendingState = teleportCharacter(this.pendingState, position, yawDeg);
    this.prevPos = [...position];
    this.currPos = [...position];
    this.renderOffset = [0, 0, 0];
    for (const l of [...this.listeners]) l({ type: "teleport" });
  }

  requestFlight(on: boolean): boolean {
    if (on) {
      if (!this.canFlyNow() || this.predicted?.state.mountId) return false;
      this.flyUpOnce = true;
      this.holdFlyDown = false;
      return true;
    }
    // Protocol has no "stop flying" bit: flight ends when the controller lands with flyDown held.
    if (this.predicted?.state.flying) this.holdFlyDown = true;
    return false;
  }

  // ------------------------------------------------------------------------------- test hooks

  setLatency(ms: number): void {
    this.up.delayMs = ms / 2;
    this.down.delayMs = ms / 2;
  }

  callDragon(instant = true): void {
    this.authority?.callDragon(instant);
  }

  debugState(): {
    physicsReady: boolean;
    mode: "walk" | "fly" | "swim" | "ride";
    riding: string | null;
    surface: string;
    position: Vec3;
    velocity: Vec3;
    grounded: boolean;
    flying: boolean;
    /** The capsule at the predicted position overlaps no geometry. */
    capsuleFree: boolean;
    /** Terrain / structure height under the feet (client physics raycast), or null. */
    groundY: number | null;
    latencyMs: number;
    serverTick: number;
    recon: LocalPlayers["recon"];
    mounts: { id: string; ai: string; position: Vec3; grounded: boolean }[];
    bridge: { clip: string | null; time: number } | null;
  } {
    const s = this.predicted?.state ?? this.pendingState;
    return {
      physicsReady: this.physicsReady,
      mode: s.mountId ? "ride" : s.flying ? "fly" : s.swimming ? "swim" : "walk",
      riding: s.mountId,
      surface: s.surface,
      position: [...s.position],
      velocity: [...s.velocity],
      grounded: s.grounded,
      flying: s.flying,
      capsuleFree: this.client ? this.client.isCapsuleFree(s.position, undefined, s.mountId ? { excludeIds: [s.mountId] } : {}) : true,
      groundY: this.client?.raycast([s.position[0], s.position[1] + 0.5, s.position[2]], [0, -1, 0], 200, s.mountId ? { excludeIds: [s.mountId] } : {})?.point[1] ?? null,
      latencyMs: this.up.delayMs * 2,
      serverTick: this.latest?.tick ?? 0,
      recon: { ...this.recon },
      mounts: (this.latest?.mounts ?? []).map((m) => ({ id: m.id, ai: m.ai, position: [...m.state.position] as Vec3, grounded: m.state.grounded })),
      bridge: this.latest?.bridge ? { clip: this.latest.bridge.clip, time: this.latest.bridge.time } : null,
    };
  }

  /** Authority-side character (tests). */
  serverCharacter(): CharacterState | undefined {
    return this.authority?.character(this.ident.id);
  }

  physicsStats(): { created: number; disposed: number; live: number; mine: number } {
    return { ...physicsCounters, live: physicsCounters.created - physicsCounters.disposed, mine: (this.client ? 1 : 0) + (this.authority && !this.authority.isDisposed ? 1 : 0) };
  }

  get state(): CharacterState {
    return this.predicted?.state ?? this.pendingState;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.loop) clearInterval(this.loop);
    this.loop = null;
    if (this.authority) {
      this.authority.dispose();
      physicsCounters.disposed++;
      bumpCounter("physicsWorlds", -1);
    }
    if (this.client) {
      this.client.dispose();
      physicsCounters.disposed++;
      bumpCounter("physicsWorlds", -1);
    }
    this.authority = null;
    this.client = null;
    this.predicted = null;
    this.up.clear();
    this.down.clear();
  }
}

/** Helper for unit tests: drawbridge pose as the authority computes it. */
export { bridgePose };
