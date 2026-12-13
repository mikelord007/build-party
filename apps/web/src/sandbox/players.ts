/**
 * Local PlayerSource + InputSink for the sandbox: input frames drive the TEMPORARY walker at a
 * fixed 30 Hz; rendering interpolates the last two states. Remote avatars are clearly labelled
 * demo bots (no network) sampled through the same snapshot interpolation the network will use.
 */
import type { PlayerInput } from "@buildparty/protocol";
import type { Heightfield } from "@buildparty/simulation";
import type { InputSink, LocalIdentity, LocalPlayerPose, PlayerSource, RemoteAvatar, Vec3 } from "../engine/sources";
import { SnapshotBuffer } from "../engine/interpolation";
import { type WalkerObstacle, type WalkerState, createWalkerState, lerpPose, stepWalker } from "./walker";

export interface LocalPlayersDeps {
  identity: LocalIdentity;
  spawn: Vec3;
  /** Initial heading (protocol yaw: 0 = +Z). */
  spawnYawDeg?: number;
  heightfield: () => Heightfield;
  waterLevel: () => number;
  obstacles: () => readonly WalkerObstacle[];
  flightAllowed?: () => boolean;
}

export class LocalPlayers implements PlayerSource, InputSink {
  readonly stepSeconds = 1 / 30;
  private prev: WalkerState;
  private curr: WalkerState;
  private ident: LocalIdentity;
  private readonly listeners = new Set<(e: { type: "identity" } | { type: "teleport" }) => void>();
  private lastSeq = -1;
  bots: DemoBots | null = null;
  /** Count of frames received (tests). */
  framesReceived = 0;
  lastInput: PlayerInput | null = null;

  constructor(private readonly deps: LocalPlayersDeps) {
    this.ident = deps.identity;
    this.curr = createWalkerState(deps.spawn, deps.spawnYawDeg ?? 0);
    this.prev = this.curr;
  }

  identity(): LocalIdentity {
    return this.ident;
  }

  setIdentity(id: LocalIdentity): void {
    this.ident = id;
    for (const l of [...this.listeners]) l({ type: "identity" });
  }

  local(alpha: number): LocalPlayerPose {
    return lerpPose(this.prev, this.curr, Math.max(0, Math.min(1, alpha)));
  }

  remotes(nowMs: number): readonly RemoteAvatar[] {
    return this.bots?.sample(nowMs) ?? [];
  }

  subscribe(listener: (event: { type: "identity" } | { type: "teleport" }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  teleport(position: Vec3, yawDeg?: number): void {
    this.curr = { ...createWalkerState(position, yawDeg ?? this.curr.yawDeg), flying: this.curr.flying };
    this.prev = this.curr;
    for (const l of [...this.listeners]) l({ type: "teleport" });
  }

  requestFlight(on: boolean): boolean {
    if (on && this.deps.flightAllowed && !this.deps.flightAllowed()) return false;
    this.curr = { ...this.curr, flying: on, velocity: on ? [this.curr.velocity[0], 0, this.curr.velocity[2]] : this.curr.velocity };
    return on;
  }

  send(frame: PlayerInput): void {
    if (frame.seq <= this.lastSeq) return;
    this.lastSeq = frame.seq;
    this.framesReceived++;
    this.lastInput = frame;
    this.prev = this.curr;
    this.curr = stepWalker(this.curr, frame, this.deps.heightfield(), this.deps.waterLevel(), this.deps.obstacles());
  }

  get state(): WalkerState {
    return this.curr;
  }
}

export interface DemoBotSpec {
  id: string;
  name: string;
  slot: number;
  body: RemoteAvatar["look"]["body"];
  hat: RemoteAvatar["look"]["hat"];
  /** Loop centre and radius. */
  centre: [number, number];
  radius: number;
  speed: number;
  pointAt?: Vec3;
}

/** Scripted local avatars so presence visuals can be seen offline. Labelled "(demo bot)". */
export class DemoBots {
  private readonly buffers = new Map<string, SnapshotBuffer>();
  private lastTick = 0;
  private readonly start = performance.now();

  constructor(
    private readonly specs: readonly DemoBotSpec[],
    private readonly ground: (x: number, z: number) => number,
  ) {
    for (const s of specs) this.buffers.set(s.id, new SnapshotBuffer(100));
  }

  private tick(now: number): void {
    // Simulated 10 Hz network snapshots.
    if (now - this.lastTick < 100) return;
    this.lastTick = now;
    const t = (now - this.start) / 1000;
    for (const s of this.specs) {
      const ang = (t * s.speed) / s.radius;
      const x = s.centre[0] + Math.sin(ang) * s.radius;
      const z = s.centre[1] + Math.cos(ang) * s.radius;
      const yaw = ((ang * 180) / Math.PI + 90) % 360;
      this.buffers.get(s.id)?.push({ t: now, position: [x, this.ground(x, z), z], yawDeg: yaw });
    }
  }

  sample(now: number): RemoteAvatar[] {
    this.tick(now);
    const t = (now - this.start) / 1000;
    const out: RemoteAvatar[] = [];
    for (const s of this.specs) {
      const p = this.buffers.get(s.id)?.sample(now);
      if (!p) continue;
      const pointing = s.pointAt && Math.floor(t / 6) % 2 === 1 ? s.pointAt : null;
      out.push({
        id: s.id,
        name: s.name,
        look: { body: s.body, hat: s.hat, face: "dots", colourSlot: s.slot },
        role: "builder",
        position: p.position,
        yawDeg: p.yawDeg,
        speed: p.speed,
        grounded: true,
        typing: Math.floor(t / 5) % 3 === 2,
        pointing,
      });
    }
    return out;
  }
}
