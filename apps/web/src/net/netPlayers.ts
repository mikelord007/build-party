/**
 * Networked PlayerSource + InputSink.
 *
 * - The local avatar is a `PredictedCharacter` on a client PhysicsWorld synced from the networked
 *   document (same Rapier controller as the server). Every simulation step is predicted at once and
 *   sent as `player.input` with an increasing `seq`; when the room's state patch for our seat arrives
 *   we reconcile against the server pose and `lastSeq` (replay + ErrorSmoother).
 * - The server owns positions: spawn, respawn and teleports come only from it (we never pick a spawn
 *   ourselves, so we can't place anyone inside geometry). Local "teleport" requests are refused.
 * - Remote avatars are interpolated from room state patches with a `SnapshotInterpolator` keyed by
 *   receive time; a seat in its reconnect grace window renders as "(reconnecting)".
 * - While the connection isn't live nothing is predicted (no input can reach the server).
 */
import type { PlayerInput, Role, WorldState } from "@buildparty/protocol";
import { flightGrantFor, isPendingEntity } from "@buildparty/protocol";
import {
  type CharacterState,
  PhysicsWorld,
  PredictedCharacter,
  SnapshotInterpolator,
  canFly,
  cloneCharacterState,
  createCharacterState,
  initPhysics,
} from "@buildparty/simulation";
import { bumpCounter } from "../engine/disposables";
import type { EntityRuntimeState, InputSink, LocalIdentity, LocalPlayerPose, PlayerSource, RemoteAvatar, Vec3 } from "../engine/sources";
import { physicsCounters } from "../sandbox/players";
import type { CollisionMesh } from "./assets";
import { lookOf } from "./look";

/** Plain copy of one `PlayerState` schema row. */
export interface NetPlayerRow {
  sessionId: string;
  userId: string;
  name: string;
  colour: string;
  body: string;
  hat: string;
  face: string;
  role: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  flags: number;
  surface: string;
  mountId: string;
  teleports: number;
  lastSeq: number;
  connected: boolean;
}

export const PLAYER_FLAGS = { grounded: 1, flying: 2, swimming: 4, wading: 8, sliding: 16, mounted: 32, canFly: 64 } as const;

// --- gameplay client hooks (apps/web/src/play) -------------------------------------------------
/** Installed by the play layer (src/play/client.ts); every hook is optional behaviour on top. */
export interface NetPlayHooks {
  /** Shape a frame before prediction (mount controls, interaction edge, test autopilot). */
  input(frame: PlayerInput): PlayerInput;
  /** Before each predicted step: mirror server movers into the client physics world. */
  beforeStep(client: PhysicsWorld): void;
  /** After the frame was predicted and sent (`seq` is the wire sequence). */
  afterInput(client: PhysicsWorld, seq: number, frame: PlayerInput, dt: number): void;
  /** Final local pose (seated on a predicted mount...). */
  local(pose: LocalPlayerPose, state: CharacterState | null): LocalPlayerPose;
  /** Final remote avatar (riders drawn on their mount's seat). */
  remote(avatar: RemoteAvatar, row: NetPlayerRow, nowMs: number): RemoteAvatar;
  entityStates(nowMs: number): ReadonlyMap<string, EntityRuntimeState>;
  riding(): { id: string; kind: "flyer" | "ground" | "vehicle" } | null;
}
// --- end gameplay client hooks -----------------------------------------------------------------

export interface NetPlayersDeps {
  identity: LocalIdentity;
  world: () => WorldState | null;
  collision: ReadonlyMap<string, CollisionMesh>;
  send: (type: string, payload: unknown) => boolean;
  live: () => boolean;
  mySessionId: () => string | null;
}

const STEP = 1 / 30;
const EMPTY_STATES: ReadonlyMap<string, EntityRuntimeState> = new Map();

/** Server patch rate (WorldRoom patchRateMs = 50) and how far behind remotes are drawn. */
const PATCH_SECONDS = 0.05;
const INTERP_DELAY = 0.15;

interface Remote {
  row: NetPlayerRow;
  interp: SnapshotInterpolator;
  /** Timestamp given to the last pushed snapshot (seconds, performance clock). */
  lastT: number | null;
  /** Drawn position (eased toward the interpolated one) and when it was last advanced. */
  shown: Vec3 | null;
  shownAt: number;
}

/** Catch-up rate for drawn remote bodies (1/s): ~90% of a gap closes in 0.15 s. */
const REMOTE_EASE = 15;

export function rowToCharacter(r: NetPlayerRow, prev?: CharacterState): CharacterState {
  const s = createCharacterState([r.x, r.y, r.z], r.yaw);
  s.velocity = [r.vx, r.vy, r.vz];
  s.grounded = (r.flags & PLAYER_FLAGS.grounded) !== 0;
  s.flying = (r.flags & PLAYER_FLAGS.flying) !== 0;
  s.swimming = (r.flags & PLAYER_FLAGS.swimming) !== 0;
  s.wading = (r.flags & PLAYER_FLAGS.wading) !== 0;
  s.sliding = (r.flags & PLAYER_FLAGS.sliding) !== 0;
  s.mountId = r.mountId || null;
  s.surface = (r.surface || "air") as CharacterState["surface"];
  s.teleports = r.teleports;
  // Not replicated: derive what the controller needs to replay without false jumps.
  s.airTime = s.grounded ? 0 : (prev?.airTime ?? 1);
  s.jumpHeld = prev?.jumpHeld ?? false;
  return s;
}

export class NetPlayers implements PlayerSource, InputSink {
  readonly stepSeconds = STEP;
  private ident: LocalIdentity;
  private readonly listeners = new Set<(e: { type: "identity" } | { type: "teleport" }) => void>();
  private client: PhysicsWorld | null = null;
  private predicted: PredictedCharacter | null = null;
  private clientRevision = -1;
  private disposed = false;
  private readonly readyPromise: Promise<void>;
  private lastFrameSeq = -1;
  lastInput: PlayerInput | null = null;
  framesSent = 0;
  private mine: NetPlayerRow | null = null;
  private needsSnap = true;
  private prevPos: Vec3 = [0, 0, 0];
  private currPos: Vec3 = [0, 0, 0];
  private renderOffset: Vec3 = [0, 0, 0];
  private lastSmooth = performance.now();
  private readonly remotesById = new Map<string, Remote>();
  private readonly pointing = new Map<string, { hit: Vec3; at: number }>();
  private flyUpOnce = false;
  private holdFlyDown = false;
  private interactOnce = false;
  private canFlyFlag = false;
  /** Reconciliation diagnostics. */
  readonly recon = { count: 0, lastError: 0, maxError: 0, sumError: 0, replayed: 0, snaps: 0 };
  /** Receive times of remote patches (input -> remote visibility measurements). */
  readonly remoteSeen = new Map<string, { at: number; position: Vec3 }>();
  /** Gameplay client hooks (src/play); null = plain walking. */
  play: NetPlayHooks | null = null;

  constructor(private readonly deps: NetPlayersDeps) {
    this.ident = deps.identity;
    this.readyPromise = initPhysics().then(() => this.start());
    this.readyPromise.catch((err) => console.error("physics failed to load", err));
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  get physicsReady(): boolean {
    return this.predicted !== null;
  }

  private start(): void {
    if (this.disposed) return;
    this.client = new PhysicsWorld({
      resolveMesh: (hash) => {
        const m = this.deps.collision.get(hash);
        return m ? { vertices: m.vertices, indices: m.indices } : null;
      },
      isGhost: (e) => isPendingEntity(e),
    });
    physicsCounters.created++;
    bumpCounter("physicsWorlds", 1);
    this.syncClient(true);
    const initial = this.mine ? rowToCharacter(this.mine) : createCharacterState([0, 0, 0], 0);
    this.predicted = new PredictedCharacter(this.client, initial, () => ({ canFly: this.canFlyNow() }), { firstSeq: 1 });
    this.prevPos = [...initial.position];
    this.currPos = [...initial.position];
    this.needsSnap = this.mine === null;
  }

  /** Re-sync collision from the document (revision changed or late collision meshes arrived). */
  syncClient(force = false): void {
    const c = this.client;
    const s = this.deps.world();
    if (!c || !s) return;
    if (!force && s.revision === this.clientRevision) return;
    this.clientRevision = s.revision;
    c.syncFromWorldState(s);
    c.flush();
  }

  private canFlyNow(): boolean {
    if (this.mine) return (this.mine.flags & PLAYER_FLAGS.canFly) !== 0 || this.canFlyFlag;
    const s = this.deps.world();
    return s ? canFly(s.rules, flightGrantFor(s.rules, this.ident.id)) : false;
  }

  // ------------------------------------------------------------------------------- room feed

  /** A fresh seat (not a reconnect into the old one): the server placed us again; snap to it. */
  resetSeat(): void {
    this.needsSnap = true;
    this.mine = null;
    for (const r of this.remotesById.values()) {
      r.interp = new SnapshotInterpolator({ delay: INTERP_DELAY });
      r.lastT = null;
      r.shown = null;
    }
  }

  /** A seat's state changed (one call per patch per player). */
  onPlayer(row: NetPlayerRow): void {
    if (this.disposed) return;
    const now = performance.now();
    if (row.sessionId === this.deps.mySessionId()) {
      this.mine = row;
      this.canFlyFlag = (row.flags & PLAYER_FLAGS.canFly) !== 0;
      this.applyIdentity(row);
      this.reconcile(row);
      return;
    }
    let r = this.remotesById.get(row.sessionId);
    const fresh = !r;
    if (!r) {
      r = { row, interp: new SnapshotInterpolator({ delay: INTERP_DELAY }), lastT: null, shown: null, shownAt: 0 };
      this.remotesById.set(row.sessionId, r);
    }
    const prev = r.row;
    const moved = prev.x !== row.x || prev.y !== row.y || prev.z !== row.z;
    const changed = fresh || moved || prev.yaw !== row.yaw || prev.vx !== row.vx || prev.vz !== row.vz || prev.vy !== row.vy || prev.teleports !== row.teleports;
    r.row = row;
    if (changed) r.interp.push({ time: this.snapshotTime(r, now / 1000), position: [row.x, row.y, row.z], yaw: row.yaw, velocity: [row.vx, row.vy, row.vz], teleports: row.teleports });
    if (moved) this.remoteSeen.set(row.userId, { at: now, position: [row.x, row.y, row.z] });
  }

  /**
   * De-jittered timestamp for a remote snapshot. Patches leave the server every PATCH_SECONDS, but a
   * busy main thread (a long render frame) delivers them in bursts; stamping each with its raw
   * receive time would squeeze two patches into one instant and the interpolator would jump. Keep a
   * steady patch clock and only drift slowly toward receive time; resync after a real gap.
   */
  private snapshotTime(r: Remote, receivedAt: number): number {
    let t = receivedAt;
    if (r.lastT !== null) {
      const expected = r.lastT + PATCH_SECONDS;
      if (Math.abs(receivedAt - expected) < 0.2) t = expected + (receivedAt - expected) * 0.1;
      if (t <= r.lastT) t = r.lastT + 0.001;
    }
    r.lastT = t;
    return t;
  }

  onRemove(sessionId: string): void {
    this.remotesById.delete(sessionId);
  }

  onPresence(userId: string, hit: Vec3 | null): void {
    if (hit) this.pointing.set(userId, { hit, at: performance.now() });
    else this.pointing.delete(userId);
  }

  private applyIdentity(row: NetPlayerRow): void {
    const look = lookOf({ body: row.body, hat: row.hat, face: row.face }, row.colour);
    const next: LocalIdentity = { id: row.userId, name: row.name, look, role: row.role as Role };
    const cur = this.ident;
    if (cur.id === next.id && cur.name === next.name && cur.role === next.role && JSON.stringify(cur.look) === JSON.stringify(next.look)) return;
    this.ident = next;
    for (const l of [...this.listeners]) l({ type: "identity" });
  }

  private reconcile(row: NetPlayerRow): void {
    const p = this.predicted;
    if (!p) return;
    this.syncClient();
    const server = rowToCharacter(row, p.state);
    if (this.needsSnap) {
      this.needsSnap = false;
      p.state = cloneCharacterState(server);
      p.buffer.acknowledge(Number.MAX_SAFE_INTEGER);
      p.smoother.reset();
      this.prevPos = [...server.position];
      this.currPos = [...server.position];
      this.renderOffset = [0, 0, 0];
      for (const l of [...this.listeners]) l({ type: "teleport" });
      return;
    }
    const teleportsBefore = p.state.teleports;
    const r = p.reconcile(server, row.lastSeq);
    this.recon.snaps++;
    if (r.state.teleports !== teleportsBefore) {
      this.prevPos = [...p.state.position];
    } else {
      this.recon.count++;
      this.recon.lastError = r.error;
      this.recon.maxError = Math.max(this.recon.maxError, r.error);
      this.recon.sumError += r.error;
      this.recon.replayed = r.replayed;
    }
    this.currPos = [...p.state.position];
    if (this.holdFlyDown && (!p.state.flying || p.state.grounded)) this.holdFlyDown = false;
  }

  // ------------------------------------------------------------------------------- InputSink

  send(frame: PlayerInput): void {
    if (frame.seq <= this.lastFrameSeq) return;
    this.lastFrameSeq = frame.seq;
    if (this.play) frame = this.play.input(frame);
    this.lastInput = frame;
    const p = this.predicted;
    if (!p || this.disposed || this.needsSnap || !this.deps.live()) return;
    this.syncClient();
    if (this.play && this.client) this.play.beforeStep(this.client);
    const input = {
      move: frame.move,
      yawDeg: frame.yawDeg,
      jump: frame.jump,
      sprint: frame.sprint,
      flyUp: frame.flyUp || this.flyUpOnce,
      flyDown: frame.flyDown || this.holdFlyDown,
      // gameplay client (src/play): optional analog flight axis + hover; the F toggle still wins.
      ...(typeof frame.flyVertical === "number" ? { flyVertical: this.holdFlyDown ? -1 : this.flyUpOnce ? 1 : frame.flyVertical } : {}),
      ...(typeof frame.flyHover === "boolean" ? { flyHover: frame.flyHover && !this.holdFlyDown } : {}),
    };
    this.flyUpOnce = false;
    const interact = frame.interact || this.interactOnce;
    this.interactOnce = false;
    this.prevPos = [...this.currPos];
    const seq = p.applyInput(input, Math.min(Math.max(frame.dt, STEP * 0.5), STEP * 2));
    this.currPos = [...p.state.position];
    const fly = { ...(seq.flyVertical !== undefined ? { flyVertical: seq.flyVertical } : {}), ...(seq.flyHover !== undefined ? { flyHover: seq.flyHover } : {}) };
    if (this.deps.send("player.input", { seq: seq.seq, dt: seq.dt, move: seq.move, yawDeg: seq.yawDeg, jump: seq.jump, sprint: seq.sprint, flyUp: seq.flyUp, flyDown: seq.flyDown, interact, ...fly })) this.framesSent++;
    if (this.play && this.client) this.play.afterInput(this.client, seq.seq, { ...frame, flyUp: seq.flyUp, flyDown: seq.flyDown }, seq.dt);
  }

  /** Client physics world and the predicted character (gameplay client, read-only use). */
  get physics(): PhysicsWorld | null {
    return this.client;
  }

  get predictedState(): CharacterState | null {
    return this.predicted?.state ?? null;
  }

  entityStates(nowMs: number): ReadonlyMap<string, EntityRuntimeState> {
    return this.play?.entityStates(nowMs) ?? EMPTY_STATES;
  }

  riding(): { id: string; kind: "flyer" | "ground" | "vehicle" } | null {
    return this.play?.riding() ?? null;
  }

  // ------------------------------------------------------------------------------- PlayerSource

  identity(): LocalIdentity {
    return this.ident;
  }

  /** Local preview of a profile change (the server row confirms it). */
  setIdentity(id: LocalIdentity): void {
    this.ident = id;
    for (const l of [...this.listeners]) l({ type: "identity" });
  }

  local(alpha: number): LocalPlayerPose {
    const p = this.predicted;
    const a = Math.max(0, Math.min(1, alpha));
    const now = performance.now();
    if (p) {
      const dt = (now - this.lastSmooth) / 1000;
      this.lastSmooth = now;
      if (dt > 0) this.renderOffset = p.smoother.update(dt);
    }
    const s = p?.state ?? (this.mine ? rowToCharacter(this.mine) : createCharacterState([0, 0, 0]));
    const o = this.renderOffset;
    const pos: Vec3 = [this.prevPos[0] + (this.currPos[0] - this.prevPos[0]) * a + o[0], this.prevPos[1] + (this.currPos[1] - this.prevPos[1]) * a + o[1], this.prevPos[2] + (this.currPos[2] - this.prevPos[2]) * a + o[2]];
    const pose: LocalPlayerPose = { position: pos, yawDeg: s.yaw, velocity: [...s.velocity] as Vec3, grounded: s.grounded || s.mountId !== null, flying: s.flying, sprinting: this.lastInput?.sprint ?? false };
    return this.play ? this.play.local(pose, p?.state ?? null) : pose;
  }

  remotes(nowMs: number): readonly RemoteAvatar[] {
    const out: RemoteAvatar[] = [];
    const t = nowMs / 1000;
    const mine = this.deps.mySessionId();
    for (const [sid, r] of this.remotesById) {
      // Every other seat is a body in the world (the same person in two tabs renders twice).
      if (sid === mine) continue;
      const sample = r.interp.sample(t);
      if (!sample) continue;
      // Ease the drawn body toward the interpolated pose: late or bunched patches (jitter, a long
      // frame on either side) become a brief catch-up instead of a visible hop. Real teleports snap.
      const target = sample.position;
      if (!r.shown || sample.teleported || Math.hypot(target[0] - r.shown[0], target[1] - r.shown[1], target[2] - r.shown[2]) > 3) {
        r.shown = [...target];
      } else if (t > r.shownAt) {
        const k = 1 - Math.exp(-(t - r.shownAt) * REMOTE_EASE);
        r.shown = [r.shown[0] + (target[0] - r.shown[0]) * k, r.shown[1] + (target[1] - r.shown[1]) * k, r.shown[2] + (target[2] - r.shown[2]) * k];
      }
      r.shownAt = t;
      const pt = this.pointing.get(r.row.userId);
      const avatar: RemoteAvatar = {
        id: sid,
        name: r.row.name,
        look: lookOf({ body: r.row.body, hat: r.row.hat, face: r.row.face }, r.row.colour),
        role: r.row.role as Role,
        position: [...r.shown] as Vec3,
        yawDeg: sample.yaw,
        speed: Math.hypot(r.row.vx, r.row.vz),
        grounded: (r.row.flags & PLAYER_FLAGS.grounded) !== 0,
        typing: false,
        pointing: pt && nowMs - pt.at < 4000 ? pt.hit : null,
        disconnected: !r.row.connected,
      };
      out.push(this.play ? this.play.remote(avatar, r.row, nowMs) : avatar);
    }
    return out;
  }

  /** Seats other than ours (participants list). */
  rows(): NetPlayerRow[] {
    return [...this.remotesById.values()].map((r) => r.row);
  }

  get mineRow(): NetPlayerRow | null {
    return this.mine;
  }

  raycast(origin: Vec3, dir: Vec3, maxDist: number): { distance: number; id: string | null } | null {
    const c = this.client;
    if (!c) return null;
    const hit = c.raycast(origin, dir, maxDist, {});
    return hit ? { distance: hit.distance, id: hit.kind === "entity" ? hit.id : null } : null;
  }

  interact(): string | null {
    this.interactOnce = true;
    return null;
  }

  subscribe(listener: (event: { type: "identity" } | { type: "teleport" }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Positions are the server's: a local "Go to" is not honoured in a shared world. */
  teleport(_position: Vec3, _yawDeg?: number): void {
    /* server authority: no client teleports */
  }

  requestFlight(on: boolean): boolean {
    if (on) {
      if (!this.canFlyNow() || this.predicted?.state.mountId) return false;
      this.flyUpOnce = true;
      this.holdFlyDown = false;
      return true;
    }
    if (this.predicted?.state.flying) this.holdFlyDown = true;
    return false;
  }

  debugState(): { physicsReady: boolean; position: Vec3; server: Vec3 | null; grounded: boolean; capsuleFree: boolean; recon: NetPlayers["recon"]; framesSent: number; remotes: { sessionId: string; userId: string; name: string; position: Vec3; connected: boolean; colour: string }[] } {
    const s = this.predicted?.state;
    return {
      physicsReady: this.physicsReady,
      position: s ? ([...s.position] as Vec3) : [0, 0, 0],
      server: this.mine ? [this.mine.x, this.mine.y, this.mine.z] : null,
      grounded: s?.grounded ?? false,
      capsuleFree: this.client && s ? this.client.isCapsuleFree(s.position) : true,
      recon: { ...this.recon },
      framesSent: this.framesSent,
      remotes: [...this.remotesById.values()].map((r) => ({ sessionId: r.row.sessionId, userId: r.row.userId, name: r.row.name, position: [r.row.x, r.row.y, r.row.z] as Vec3, connected: r.row.connected, colour: r.row.colour })),
    };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.client) {
      this.client.dispose();
      physicsCounters.disposed++;
      bumpCounter("physicsWorlds", -1);
    }
    this.client = null;
    this.predicted = null;
    this.remotesById.clear();
    this.listeners.clear();
  }
}
