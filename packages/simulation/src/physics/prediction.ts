/**
 * Client-side prediction / reconciliation and remote-avatar interpolation. Pure logic: no rendering,
 * no networking. The local avatar runs the exact same `stepCharacter` as the room.
 */
import { type CharacterState, type MoveInput, type StepContext, cloneCharacterState, stepCharacter } from "./character.js";
import { type V3, deltaDeg, len3 } from "./dmath.js";
import { INTERP_DELAY, INTERP_MAX_EXTRAPOLATION, INTERP_TELEPORT_DISTANCE, SMOOTHING_HALF_LIFE, SMOOTHING_SNAP_DISTANCE } from "./tuning.js";
import type { PhysicsWorld } from "./world.js";

/** A movement input with its sequence number and covered time (protocol `player.input` fits). */
export type SequencedInput = MoveInput & { seq: number; dt: number };

/** Ring of unacknowledged inputs keyed by sequence number (ascending). */
export class InputBuffer<T extends { seq: number } = SequencedInput> {
  private items: T[] = [];
  constructor(readonly capacity = 256) {}

  /** Append; `seq` must increase. The oldest entries are dropped beyond capacity. */
  push(input: T): void {
    const last = this.items[this.items.length - 1];
    if (last && input.seq <= last.seq) throw new Error(`input seq ${input.seq} not after ${last.seq}`);
    this.items.push(input);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }
  /** Drop every input with seq <= `seq` (acknowledged by the server). */
  acknowledge(seq: number): void {
    let i = 0;
    while (i < this.items.length && (this.items[i] as T).seq <= seq) i++;
    if (i) this.items.splice(0, i);
  }
  /** Inputs with seq > `afterSeq` (all when omitted), oldest first. */
  pending(afterSeq = -Infinity): readonly T[] {
    return this.items.filter((x) => x.seq > afterSeq);
  }
  get(seq: number): T | undefined {
    return this.items.find((x) => x.seq === seq);
  }
  get size(): number {
    return this.items.length;
  }
  get lastSeq(): number {
    return this.items.length ? (this.items[this.items.length - 1] as T).seq : -1;
  }
  clear(): void {
    this.items = [];
  }
}

/**
 * Rewind to the authoritative state and replay every input after `lastProcessedSeq`.
 * The world is not rewound: kinematic movers stay at their current pose during replay.
 */
export function reconcile(
  world: PhysicsWorld,
  serverState: CharacterState,
  lastProcessedSeq: number,
  buffer: InputBuffer<SequencedInput>,
  ctx: StepContext = {},
): { state: CharacterState; replayed: number } {
  buffer.acknowledge(lastProcessedSeq);
  let s = cloneCharacterState(serverState);
  const pend = buffer.pending(lastProcessedSeq);
  for (const inp of pend) s = stepCharacter(world, s, inp, inp.dt, ctx);
  return { state: s, replayed: pend.length };
}

/**
 * Visual error offset: when a correction moves the predicted avatar, the renderer keeps drawing
 * it where it was and decays the offset exponentially. Large errors (teleports) snap.
 */
export class ErrorSmoother {
  offset: V3 = [0, 0, 0];
  constructor(
    readonly halfLife = SMOOTHING_HALF_LIFE,
    readonly snapDistance = SMOOTHING_SNAP_DISTANCE,
  ) {}
  /** Record a correction `previousPredicted - correctedPredicted`. */
  add(delta: readonly number[]): void {
    const o: V3 = [this.offset[0] + (delta[0] as number), this.offset[1] + (delta[1] as number), this.offset[2] + (delta[2] as number)];
    this.offset = len3(o) > this.snapDistance ? [0, 0, 0] : o;
  }
  /** Decay by a render frame of `dt` seconds; returns the current offset. */
  update(dt: number): V3 {
    const k = Math.pow(0.5, dt / this.halfLife);
    this.offset = [this.offset[0] * k, this.offset[1] * k, this.offset[2] * k];
    if (len3(this.offset) < 1e-4) this.offset = [0, 0, 0];
    return this.offset;
  }
  reset(): void {
    this.offset = [0, 0, 0];
  }
}

export interface ReconcileReport {
  state: CharacterState;
  replayed: number;
  /** Predicted-position change caused by the correction (0 when prediction was exact). */
  error: number;
}

/** The locally controlled avatar: input buffer + prediction + reconciliation + smoothing. */
export class PredictedCharacter {
  state: CharacterState;
  readonly buffer: InputBuffer<SequencedInput>;
  readonly smoother: ErrorSmoother;
  private nextSeq: number;

  constructor(
    readonly world: PhysicsWorld,
    initial: CharacterState,
    private readonly ctx: () => StepContext = () => ({}),
    opts: { capacity?: number; firstSeq?: number; smoother?: ErrorSmoother } = {},
  ) {
    this.state = cloneCharacterState(initial);
    this.buffer = new InputBuffer(opts.capacity ?? 256);
    this.smoother = opts.smoother ?? new ErrorSmoother();
    this.nextSeq = opts.firstSeq ?? 1;
  }

  /** Stamp a sequence number, buffer the input, predict one step. Returns the input to send. */
  applyInput(input: MoveInput, dt: number): SequencedInput {
    const seq: SequencedInput = { ...input, seq: this.nextSeq++, dt };
    this.buffer.push(seq);
    this.state = stepCharacter(this.world, this.state, seq, dt, this.ctx());
    return seq;
  }

  /** Apply an authoritative snapshot for this avatar. */
  reconcile(serverState: CharacterState, lastProcessedSeq: number): ReconcileReport {
    const before = this.state.position;
    const teleportsBefore = this.state.teleports;
    const r = reconcile(this.world, serverState, lastProcessedSeq, this.buffer, this.ctx());
    this.state = r.state;
    const d: V3 = [before[0] - r.state.position[0], before[1] - r.state.position[1], before[2] - r.state.position[2]];
    if (r.state.teleports !== teleportsBefore) this.smoother.reset();
    else this.smoother.add(d);
    return { state: r.state, replayed: r.replayed, error: len3(d) };
  }

  /** Position to draw this frame (predicted + decaying correction offset). */
  renderPosition(frameDt: number): V3 {
    const o = this.smoother.update(frameDt);
    return [this.state.position[0] + o[0], this.state.position[1] + o[1], this.state.position[2] + o[2]];
  }
}

// ---------------------------------------------------------------------------------------------
// Remote avatars
// ---------------------------------------------------------------------------------------------

export interface RemoteSnapshot {
  /** Server time (seconds) of the snapshot. */
  time: number;
  position: V3;
  yaw: number;
  velocity?: V3;
  /** Teleport counter from the character state; a change means "do not interpolate". */
  teleports?: number;
}

export interface InterpolatedPose {
  position: V3;
  yaw: number;
  extrapolated: boolean;
  /** The sample sits on a teleport segment (rendered without smearing across it). */
  teleported: boolean;
}

export interface InterpolatorOptions {
  delay?: number;
  maxExtrapolation?: number;
  teleportDistance?: number;
  capacity?: number;
}

/** Snapshot buffer rendering remote avatars `delay` seconds in the past. */
export class SnapshotInterpolator {
  private snaps: RemoteSnapshot[] = [];
  readonly delay: number;
  readonly maxExtrapolation: number;
  readonly teleportDistance: number;
  readonly capacity: number;

  constructor(opts: InterpolatorOptions = {}) {
    this.delay = opts.delay ?? INTERP_DELAY;
    this.maxExtrapolation = opts.maxExtrapolation ?? INTERP_MAX_EXTRAPOLATION;
    this.teleportDistance = opts.teleportDistance ?? INTERP_TELEPORT_DISTANCE;
    this.capacity = opts.capacity ?? 64;
  }

  /** Add a snapshot (out-of-order arrivals are inserted; duplicates by time are ignored). */
  push(s: RemoteSnapshot): void {
    let i = this.snaps.length;
    while (i > 0 && (this.snaps[i - 1] as RemoteSnapshot).time > s.time) i--;
    if (i > 0 && (this.snaps[i - 1] as RemoteSnapshot).time === s.time) return;
    this.snaps.splice(i, 0, s);
    if (this.snaps.length > this.capacity) this.snaps.splice(0, this.snaps.length - this.capacity);
  }

  get size(): number {
    return this.snaps.length;
  }

  private isTeleport(a: RemoteSnapshot, b: RemoteSnapshot): boolean {
    if (a.teleports !== undefined && b.teleports !== undefined && a.teleports !== b.teleports) return true;
    const dx = b.position[0] - a.position[0];
    const dy = b.position[1] - a.position[1];
    const dz = b.position[2] - a.position[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz) > this.teleportDistance;
  }

  /** Pose at client time `now` (rendered at `now - delay`). Null before the first snapshot. */
  sample(now: number): InterpolatedPose | null {
    const n = this.snaps.length;
    if (!n) return null;
    const t = now - this.delay;
    const first = this.snaps[0] as RemoteSnapshot;
    if (t <= first.time) return { position: [...first.position], yaw: first.yaw, extrapolated: false, teleported: false };
    // Drop snapshots that can no longer be needed (keep one before t).
    let k = 0;
    while (k + 1 < n && (this.snaps[k + 1] as RemoteSnapshot).time <= t) k++;
    if (k > 1) this.snaps.splice(0, k - 1);
    const m = this.snaps.length;
    for (let i = 0; i + 1 < m; i++) {
      const a = this.snaps[i] as RemoteSnapshot;
      const b = this.snaps[i + 1] as RemoteSnapshot;
      if (t >= a.time && t <= b.time) {
        if (this.isTeleport(a, b)) {
          const s = t < b.time ? a : b;
          return { position: [...s.position], yaw: s.yaw, extrapolated: false, teleported: true };
        }
        const u = b.time > a.time ? (t - a.time) / (b.time - a.time) : 1;
        return {
          position: [a.position[0] + (b.position[0] - a.position[0]) * u, a.position[1] + (b.position[1] - a.position[1]) * u, a.position[2] + (b.position[2] - a.position[2]) * u],
          yaw: a.yaw + deltaDeg(a.yaw, b.yaw) * u,
          extrapolated: false,
          teleported: false,
        };
      }
    }
    // Past the newest snapshot: extrapolate with its velocity (or the last segment's), capped.
    const last = this.snaps[m - 1] as RemoteSnapshot;
    const prev = m > 1 ? (this.snaps[m - 2] as RemoteSnapshot) : null;
    let v: V3 = last.velocity ? [...last.velocity] : [0, 0, 0];
    if (!last.velocity && prev && last.time > prev.time && !this.isTeleport(prev, last)) {
      const dt = last.time - prev.time;
      v = [(last.position[0] - prev.position[0]) / dt, (last.position[1] - prev.position[1]) / dt, (last.position[2] - prev.position[2]) / dt];
    }
    const e = Math.min(t - last.time, this.maxExtrapolation);
    return { position: [last.position[0] + v[0] * e, last.position[1] + v[1] * e, last.position[2] + v[2] * e], yaw: last.yaw, extrapolated: true, teleported: false };
  }

  clear(): void {
    this.snaps = [];
  }
}
