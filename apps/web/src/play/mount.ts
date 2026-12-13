/**
 * Client prediction for the mount / vehicle the local player rides. The server steps the mount with
 * the shared `stepMount` from the rider's `player.input`; the client runs the same function on the
 * same inputs immediately, and on every server patch rebuilds from the replicated mount pose and
 * replays the inputs the server hasn't simulated yet (`lastSeq`). Corrections are smoothed visually.
 *
 * Replicated: position, yaw (rotation), velocity, airborne. Not replicated (pitch, roll, air time,
 * held jump) is carried over from the client's own prediction.
 */
import { DRAGON_DEF, HORSE_DEF, KART_DEF, type MountDef, type MountState, type MoveInput, type PhysicsWorld, createMountState, stepMount } from "@buildparty/simulation";
import type { WorldState } from "@buildparty/protocol";
import type { Vec3 } from "../engine/sources";
import { DYN, type DynRow, type Quat } from "./roomView";
import { yawOfQuat } from "./dynamics";

export type MountModel = "dragon" | "horse" | "kart" | "hoverKart" | "boat" | "seat";

/** Same table as the server's session `defFor` (game-sdk). */
export function defForModel(model: MountModel): MountDef | null {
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

/** Model of a rideable entity from its behaviours (mount: dragon / horse / boat; vehicle: kart...; ride: seat). */
export function modelOf(state: WorldState, id: string): MountModel | null {
  const e = state.entities[id];
  if (!e) return null;
  for (const b of e.behaviours) {
    if (b.enabled === false) continue;
    const p = (b.params ?? {}) as Record<string, unknown>;
    if (b.key === "mount") return p["fly"] === true ? "dragon" : p["swim"] === true ? "boat" : "horse";
    if (b.key === "vehicle") return p["kind"] === "hover-kart" ? "hoverKart" : p["kind"] === "boat" ? "boat" : "kart";
    if (b.key === "ride") return "seat";
  }
  if (e.tags.includes("vehicle")) return "kart";
  return null;
}

export function lookKind(model: MountModel | null): "flyer" | "ground" | "vehicle" | "seat" | null {
  if (!model) return null;
  if (model === "dragon") return "flyer";
  if (model === "horse" || model === "boat") return "ground";
  if (model === "seat") return "seat";
  return "vehicle";
}

interface Buffered {
  seq: number;
  input: MoveInput;
  dt: number;
}

const SMOOTH_RATE = 10;

export class MountPredictor {
  readonly id: string;
  readonly model: MountModel;
  readonly def: MountDef;
  state: MountState;
  private prevPos: Vec3;
  private buffer: Buffered[] = [];
  private offset: Vec3 = [0, 0, 0];
  private lastKey = "";
  readonly stats = { reconciles: 0, replayed: 0, lastError: 0, maxError: 0 };

  constructor(id: string, model: MountModel, def: MountDef, row: DynRow | null, fallback: Vec3, private readonly exclude: () => readonly string[]) {
    this.id = id;
    this.model = model;
    this.def = def;
    this.state = row ? fromRow(def, row, null) : createMountState(def, fallback, 0, false);
    this.prevPos = [...this.state.position];
  }

  /** Predict one input step locally (same function and inputs as the server). */
  step(world: PhysicsWorld, seq: number, input: MoveInput, dt: number): void {
    this.buffer.push({ seq, input, dt });
    if (this.buffer.length > 240) this.buffer.splice(0, this.buffer.length - 240);
    this.prevPos = [...this.state.position];
    this.state = stepMount(world, this.def, this.state, input, dt, { excludeIds: this.exclude() });
  }

  /** Server patch: rebuild from the replicated mount and replay unacknowledged inputs. */
  reconcile(world: PhysicsWorld, row: DynRow, lastSeq: number): void {
    const key = `${row.position.join(",")}|${row.rotation.join(",")}|${lastSeq}|${row.teleports}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.buffer = this.buffer.filter((b) => b.seq > lastSeq);
    const before = this.state.position;
    let s = fromRow(this.def, row, this.state);
    for (const b of this.buffer) s = stepMount(world, this.def, s, b.input, b.dt, { excludeIds: this.exclude() });
    const err = Math.hypot(before[0] - s.position[0], before[1] - s.position[1], before[2] - s.position[2]);
    this.stats.reconciles++;
    this.stats.replayed = this.buffer.length;
    this.stats.lastError = err;
    this.stats.maxError = Math.max(this.stats.maxError, err);
    if (row.teleports !== this.state.teleports || err > 6) this.offset = [0, 0, 0];
    else this.offset = [this.offset[0] + before[0] - s.position[0], this.offset[1] + before[1] - s.position[1], this.offset[2] + before[2] - s.position[2]];
    s.teleports = row.teleports;
    this.state = s;
    this.prevPos = [...s.position];
  }

  /** Drawn position: predicted state plus a decaying correction offset. */
  shown(dt: number): Vec3 {
    const k = Math.exp(-SMOOTH_RATE * Math.max(0, dt));
    this.offset = [this.offset[0] * k, this.offset[1] * k, this.offset[2] * k];
    const p = this.state.position;
    return [p[0] + this.offset[0], p[1] + this.offset[1], p[2] + this.offset[2]];
  }

  /** Body rotation: yaw, nose-up pitch, bank (as the sandbox draws mounts). */
  rotation(): Quat {
    return bodyRotation(this.state.yaw, this.state.pitch, this.state.roll);
  }
}

/** Mount state from a replicated row; unreplicated fields come from `prev`. */
export function fromRow(def: MountDef, row: DynRow, prev: MountState | null): MountState {
  const yaw = yawOfQuat(row.rotation);
  const airborne = (row.flags & DYN.airborne) !== 0;
  const s = createMountState(def, row.position, yaw, airborne);
  s.velocity = [...row.velocity];
  const f = [Math.sin((yaw * Math.PI) / 180), Math.cos((yaw * Math.PI) / 180)];
  s.speed = row.velocity[0] * f[0]! + row.velocity[2] * f[1]!;
  s.grounded = !airborne;
  s.teleports = row.teleports;
  if (prev) {
    s.pitch = prev.pitch;
    s.roll = prev.roll;
    s.airTime = airborne ? prev.airTime : 0;
    s.jumpHeld = prev.jumpHeld;
    s.surface = prev.surface;
    s.riderId = prev.riderId;
  }
  return s;
}

function axisQ(ax: number, ay: number, az: number, rad: number): Quat {
  const s = Math.sin(rad / 2);
  return [ax * s, ay * s, az * s, Math.cos(rad / 2)];
}

function qmul(a: Quat, b: Quat): Quat {
  return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}

export function bodyRotation(yawDeg: number, pitchDeg: number, rollDeg: number): Quat {
  const D = Math.PI / 180;
  return qmul(qmul(axisQ(0, 1, 0, yawDeg * D), axisQ(1, 0, 0, -pitchDeg * D)), axisQ(0, 0, 1, rollDeg * D));
}
