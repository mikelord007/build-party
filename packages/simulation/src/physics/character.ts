/**
 * Capsule character controller shared by the room (authority) and the client (prediction):
 * `stepCharacter(world, state, input, dt, ctx)` is a deterministic function of its arguments and
 * the world's geometry. The state is a small plain object that packs to a short array.
 */
import type { GameRules, PlayerInput } from "@buildparty/protocol";
import { type V3, approach, clampN, forwardFromYaw, hashNumbers, len2, qconj, qrot, rightFromYaw, wrapDeg, DEG2RAD, dcos } from "./dmath.js";
import { type CharacterParams, type PhysicsSurface, DEFAULT_CHARACTER_PARAMS, KCC_OFFSET, MIN_TRACTION, TRACTION_REFERENCE_FRICTION } from "./tuning.js";
import type { PhysicsWorld } from "./world.js";
import { SURFACE_TYPES } from "@buildparty/protocol";

/** The movement-relevant part of the protocol `player.input` (`flyVertical` / `flyHover` are optional). */
export type MoveInput = Pick<PlayerInput, "move" | "yawDeg" | "jump" | "sprint" | "flyUp" | "flyDown"> & Partial<Pick<PlayerInput, "flyVertical" | "flyHover">>;

/**
 * Vertical flight / swim axis in [-1, 1]: `flyVertical` when the client sends it (analog, 0 = hold
 * altitude), else the legacy booleans (`flyUp` or `jump` climbs, `flyDown` descends).
 */
export function flyVerticalAxis(input: MoveInput): number {
  const fv = input.flyVertical;
  if (typeof fv === "number" && Number.isFinite(fv)) return clampN(fv, -1, 1);
  return (input.flyUp || input.jump ? 1 : 0) - (input.flyDown ? 1 : 0);
}

export interface CharacterState {
  /** Feet position (bottom of the capsule). */
  position: V3;
  velocity: V3;
  /** Facing, degrees (0 = +Z, 90 = +X). */
  yaw: number;
  grounded: boolean;
  flying: boolean;
  swimming: boolean;
  wading: boolean;
  sliding: boolean;
  /** Entity id of the mount being ridden (movement is then driven by the mount controller). */
  mountId: string | null;
  surface: PhysicsSurface;
  /** Seconds since last grounded (coyote time); set past the window after a jump. */
  airTime: number;
  /** Jump button state last tick (jumps trigger on press). */
  jumpHeld: boolean;
  /** Kinematic collider the character stands on and the feet position in its local frame. */
  platformId: string | null;
  platformLocal: V3 | null;
  /** Increments on every teleport / respawn / relocation (lets interpolation snap). */
  teleports: number;
}

export interface StepContext {
  params?: CharacterParams;
  /** Result of {@link canFly} for this player. Default false. */
  canFly?: boolean;
  /** Collider ids to ignore (e.g. the character's own NPC collider). */
  excludeIds?: readonly string[];
}

export function createCharacterState(position: readonly [number, number, number], yaw = 0): CharacterState {
  return {
    position: [position[0], position[1], position[2]],
    velocity: [0, 0, 0],
    yaw,
    grounded: false,
    flying: false,
    swimming: false,
    wading: false,
    sliding: false,
    mountId: null,
    surface: "air",
    airTime: 0,
    jumpHeld: false,
    platformId: null,
    platformLocal: null,
    teleports: 0,
  };
}

export function cloneCharacterState(s: CharacterState): CharacterState {
  return {
    ...s,
    position: [s.position[0], s.position[1], s.position[2]],
    velocity: [s.velocity[0], s.velocity[1], s.velocity[2]],
    platformLocal: s.platformLocal ? [s.platformLocal[0], s.platformLocal[1], s.platformLocal[2]] : null,
  };
}

/** Flight permission: a per-player grant (true/false) overrides the rules' `flightAllowed`. */
export function canFly(rules: Pick<GameRules, "flightAllowed">, grant?: boolean | null): boolean {
  return grant === undefined || grant === null ? rules.flightAllowed : grant;
}

/** Jump launch speed for the configured apex height. */
export function jumpSpeed(p: CharacterParams): number {
  return Math.sqrt(2 * p.gravity * p.jumpHeight);
}

function approachVec(x: number, z: number, tx: number, tz: number, maxDelta: number): [number, number] {
  const dx = tx - x;
  const dz = tz - z;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d <= maxDelta || d === 0) return [tx, tz];
  const k = maxDelta / d;
  return [x + dx * k, z + dz * k];
}

/** Teleport (keeps everything else, zeroes velocity, bumps the teleport counter). */
export function teleportCharacter(s: CharacterState, position: readonly [number, number, number], yaw?: number): CharacterState {
  const out = cloneCharacterState(s);
  out.position = [position[0], position[1], position[2]];
  out.velocity = [0, 0, 0];
  if (yaw !== undefined) out.yaw = yaw;
  out.grounded = false;
  out.sliding = false;
  out.platformId = null;
  out.platformLocal = null;
  out.airTime = 0;
  out.teleports = s.teleports + 1;
  return out;
}

/** Respawn at the world's safe spawn (never inside geometry). */
export function respawnCharacter(world: PhysicsWorld, s: CharacterState, params: CharacterParams = DEFAULT_CHARACTER_PARAMS): CharacterState {
  const out = teleportCharacter(s, world.safeSpawn(params));
  out.flying = false;
  out.swimming = false;
  out.wading = false;
  out.mountId = null;
  return out;
}

/**
 * Advance one character by `dt` seconds. Pure with respect to its inputs: same world geometry,
 * state, input and dt give a bit-identical result (server authority == client prediction).
 */
export function stepCharacter(world: PhysicsWorld, state: CharacterState, input: MoveInput, dt: number, ctx: StepContext = {}): CharacterState {
  const P = ctx.params ?? DEFAULT_CHARACTER_PARAMS;
  const ex = ctx.excludeIds;
  const s = cloneCharacterState(state);
  s.yaw = wrapDeg(input.yawDeg);
  const jumpPressed = input.jump && !s.jumpHeld;
  s.jumpHeld = input.jump;
  if (!(dt > 0)) return s;
  if (s.mountId !== null) {
    s.velocity = [0, 0, 0];
    s.grounded = false;
    s.flying = false;
    s.swimming = false;
    s.platformId = null;
    s.platformLocal = null;
    return s;
  }

  // 1. Ride kinematic platforms: re-anchor to the platform's current pose.
  if (s.platformId !== null && s.platformLocal) {
    const pose = world.getEntityPose(s.platformId);
    if (pose) {
      const o = qrot(pose.rotation, s.platformLocal);
      s.position = [pose.position[0] + o[0], pose.position[1] + o[1], pose.position[2] + o[2]];
    }
  }

  // 2. Never stay inside geometry that appeared / moved into us.
  const dp = world.depenetrateCapsule(s.position, P, ex);
  if (dp.moved) {
    s.position = dp.position;
    if (dp.relocated) {
      s.velocity = [0, 0, 0];
      s.teleports++;
    }
  }

  // 3. Mode selection.
  const flyOk = ctx.canFly === true;
  const vAxis = flyVerticalAxis(input);
  const wantDown = typeof input.flyVertical === "number" ? vAxis < -0.5 : input.flyDown;
  if (!flyOk) s.flying = false;
  else if ((input.flyUp || (input.flyVertical ?? 0) > 0.5) && !s.flying) s.flying = true;
  const water = world.liquidLevelAt(s.position[0], s.position[2]);
  const depth = water === null ? -Infinity : water - s.position[1];
  s.swimming = !s.flying && depth > (s.swimming ? P.swimDepth - 0.15 : P.swimDepth);
  s.wading = !s.flying && !s.swimming && depth > P.wadeDepth;

  const cosMax = dcos(P.maxSlopeDeg * DEG2RAD);
  const pre = s.flying || s.swimming ? null : world.probeGround(s.position, P, 0.12, ex);
  const onGround = s.grounded && pre !== null;
  const steep = pre !== null && pre.normal[1] < cosMax;
  const walkable = onGround && !steep;
  const slidingNow = onGround && steep;
  const traction = walkable && pre ? clampN(pre.friction / TRACTION_REFERENCE_FRICTION, MIN_TRACTION, 1) : 1;

  // 4. Wish direction in the facing frame (x = strafe right, z = forward), length <= 1.
  let mx = input.move[0];
  let mz = input.move[1];
  const ml = len2(mx, mz);
  if (ml > 1) {
    mx /= ml;
    mz /= ml;
  }
  const f = forwardFromYaw(s.yaw);
  const r = rightFromYaw(s.yaw);
  const wx = r[0] * mx + f[0] * mz;
  const wz = r[2] * mx + f[2] * mz;
  const hasWish = wx !== 0 || wz !== 0;

  let vx = s.velocity[0];
  let vy = s.velocity[1];
  let vz = s.velocity[2];
  let dy: number;
  let snap: number | null = null;
  let jumped = false;

  if (s.flying && input.flyHover === true) {
    // Hover: brake everything to a standstill and hold position (no gravity while flying).
    const brake = (P.flyHoverBrake ?? 60) * dt;
    [vx, vz] = approachVec(vx, vz, 0, 0, brake);
    vy = approach(vy, 0, brake);
    dy = vy * dt;
  } else if (s.flying) {
    // No move and no climb input: velocity damps to zero at flyAccel and the avatar holds altitude.
    const sp = input.sprint ? P.flySprintSpeed : P.flySpeed;
    [vx, vz] = approachVec(vx, vz, wx * sp, wz * sp, P.flyAccel * dt);
    vy = approach(vy, vAxis * P.flyVerticalSpeed, P.flyAccel * dt);
    dy = vy * dt;
  } else if (s.swimming && water !== null) {
    const sp = P.swimSpeed * (input.sprint ? 1.35 : 1);
    [vx, vz] = approachVec(vx, vz, wx * sp, wz * sp, P.swimAccel * dt);
    const target = water - (P.swimDepth + 0.1) + (input.jump || input.flyUp || vAxis > 0.5 ? 0.35 : 0) - (wantDown ? 1.2 : 0);
    vy = approach(vy, clampN((target - s.position[1]) * 3, -3, 3), 12 * dt);
    dy = vy * dt;
  } else {
    const speed = (input.sprint ? P.sprintSpeed : P.walkSpeed) * (s.wading ? P.wadeSpeedScale : 1);
    if (walkable) {
      [vx, vz] = approachVec(vx, vz, wx * speed, wz * speed, P.groundAccel * traction * dt);
    } else if (slidingNow && pre) {
      const n = pre.normal;
      const g = P.gravity * P.slideGravityScale;
      vx += g * n[0] * n[1] * dt;
      vz += g * n[2] * n[1] * dt;
      if (hasWish) {
        vx += wx * P.airAccel * 0.3 * dt;
        vz += wz * P.airAccel * 0.3 * dt;
      }
    } else if (hasWish) {
      [vx, vz] = approachVec(vx, vz, wx * speed, wz * speed, P.airAccel * dt);
    }
    const coyote = !s.grounded && s.airTime < P.coyoteTime && vy <= 0;
    if (jumpPressed && (walkable || coyote)) {
      vy = jumpSpeed(P);
      jumped = true;
      s.airTime = P.coyoteTime + 1;
    }
    if (walkable && !jumped) {
      vy = 0;
      dy = -0.5 * dt;
      snap = P.snapDistance;
    } else {
      const vy0 = vy;
      vy = Math.max(vy - P.gravity * dt, -P.maxFallSpeed);
      dy = ((vy0 + vy) / 2) * dt;
      if (slidingNow && vy <= 0) snap = P.snapDistance;
    }
  }

  // 5. Collide and slide.
  const mv = world.moveCapsule(s.position, P, [vx * dt, dy, vz * dt], {
    stepHeight: s.flying || s.swimming ? 0 : P.stepHeight,
    stepMinWidth: P.stepMinWidth,
    maxSlopeDeg: P.maxSlopeDeg,
    snap: vy > 0 || s.flying || s.swimming ? null : snap,
    excludeIds: ex,
  });
  s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
  const wantH = len2(vx * dt, vz * dt);
  if (mv.hitWall || (wantH > 1e-4 && len2(mv.movement[0], mv.movement[2]) < wantH * 0.5)) {
    vx = mv.movement[0] / dt;
    vz = mv.movement[2] / dt;
  }
  if (mv.hitCeiling && vy > 0) vy = 0;

  // 6. Ground state, surface, platform attachment.
  const post = s.swimming ? null : world.probeGround(s.position, P, 0.1, ex);
  const grounded = vy <= 0.01 && (mv.grounded || (post !== null && post.distance < 0.06));
  s.grounded = grounded && !(s.flying && !wantDown && vy > 0);
  if (s.flying && s.grounded && wantDown && input.flyHover !== true) s.flying = false;
  s.sliding = s.grounded && post !== null && post.normal[1] < cosMax;
  // Feet sunk a few cm into walkable ground (the KCC's down-cast occasionally misses a flat face
  // from inside its skin, e.g. on lake ice): lift back to the skin offset so sinks never
  // accumulate into bumps or sideways "wall" contacts that stop a slide.
  const sunk = post?.signedDistance;
  if (s.grounded && !s.sliding && !s.flying && post && sunk !== undefined && sunk < -0.002 && sunk > -0.07 && post.normal[1] >= cosMax) {
    s.position = [s.position[0], s.position[1] - sunk + KCC_OFFSET, s.position[2]];
  }
  if (s.grounded) {
    if (s.sliding) vy = Math.min(0, mv.movement[1] / dt);
    else if (!s.flying) vy = 0;
    s.airTime = 0;
  } else {
    s.airTime = Math.min(s.airTime + dt, 10);
  }
  if (s.swimming) s.surface = "water";
  else if (post && post.distance < 0.3) s.surface = s.wading ? "water" : post.surface;
  else s.surface = "air";
  if (s.grounded && post && post.kinematic) {
    const pose = world.getEntityPose(post.id);
    if (pose) {
      s.platformId = post.id;
      s.platformLocal = qrot(qconj(pose.rotation), [s.position[0] - pose.position[0], s.position[1] - pose.position[1], s.position[2] - pose.position[2]]);
    }
  } else {
    s.platformId = null;
    s.platformLocal = null;
  }

  // 7. Server speed clamps.
  const hs = len2(vx, vz);
  if (hs > P.maxHorizontalSpeed) {
    vx *= P.maxHorizontalSpeed / hs;
    vz *= P.maxHorizontalSpeed / hs;
  }
  vy = clampN(vy, -P.maxVerticalSpeed, P.maxVerticalSpeed);
  s.velocity = [vx, vy, vz];

  // 8. Kill plane.
  if (s.position[1] < world.killPlaneY) return respawnCharacter(world, s, P);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Serialisation and hashing
// ---------------------------------------------------------------------------------------------

const SURFACES: readonly PhysicsSurface[] = [...SURFACE_TYPES, "solid", "air"];

/** Compact JSON-safe array form (16 entries; numbers are exact float64). */
export type PackedCharacterState = [number, number, number, number, number, number, number, number, number, number, number, string | null, string | null, number, number, number];

export function packCharacterState(s: CharacterState): PackedCharacterState {
  const flags = (s.grounded ? 1 : 0) | (s.flying ? 2 : 0) | (s.swimming ? 4 : 0) | (s.wading ? 8 : 0) | (s.sliding ? 16 : 0) | (s.jumpHeld ? 32 : 0) | (s.platformLocal ? 64 : 0);
  const pl = s.platformLocal ?? [0, 0, 0];
  return [s.position[0], s.position[1], s.position[2], s.velocity[0], s.velocity[1], s.velocity[2], s.yaw, flags, s.airTime, s.teleports, Math.max(0, SURFACES.indexOf(s.surface)), s.mountId, s.platformId, pl[0], pl[1], pl[2]];
}

export function unpackCharacterState(a: PackedCharacterState): CharacterState {
  const flags = a[7];
  return {
    position: [a[0], a[1], a[2]],
    velocity: [a[3], a[4], a[5]],
    yaw: a[6],
    grounded: (flags & 1) !== 0,
    flying: (flags & 2) !== 0,
    swimming: (flags & 4) !== 0,
    wading: (flags & 8) !== 0,
    sliding: (flags & 16) !== 0,
    jumpHeld: (flags & 32) !== 0,
    airTime: a[8],
    teleports: a[9],
    surface: SURFACES[a[10]] ?? "air",
    mountId: a[11],
    platformId: a[12],
    platformLocal: flags & 64 ? [a[13], a[14], a[15]] : null,
  };
}

/** Bit-exact hash of a character state (for determinism checks / desync detection). */
export function hashCharacterState(s: CharacterState): string {
  const p = packCharacterState(s);
  const nums = p.filter((v): v is number => typeof v === "number");
  return `${hashNumbers(nums)}:${p[11] ?? "-"}:${p[12] ?? "-"}`;
}

// ---------------------------------------------------------------------------------------------
// Server-side input validation
// ---------------------------------------------------------------------------------------------

export type InputRejection = "non-finite" | "seq-not-increasing" | "dt-out-of-range" | "time-budget-exceeded" | "fly-input-invalid";

export interface InputValidatorOptions {
  /** Expected client tick (default 1/30). Inputs may cover 0.25x..2x of it. */
  tickDt?: number;
  /** Seconds of input a client may run ahead of real time (default 0.25). */
  maxLead?: number;
}

/**
 * Validates `player.input` before it is simulated: monotonically increasing `seq`, sane `dt`, and a
 * time budget so a client cannot move faster by claiming more simulated time than has elapsed
 * (speed hack). Move axes longer than 1 are normalised (diagonals are not faster). The optional
 * flight fields are rejected (`fly-input-invalid`) unless `flyVertical` is a finite number in
 * [-1, 1] and `flyHover` a boolean.
 */
export class InputValidator {
  private lastSeq = -1;
  private simulated = 0;
  private startNow: number | null = null;
  private readonly tickDt: number;
  private readonly maxLead: number;

  constructor(opts: InputValidatorOptions = {}) {
    this.tickDt = opts.tickDt ?? 1 / 30;
    this.maxLead = opts.maxLead ?? 0.25;
  }

  /** `nowSec` is the server clock in seconds. */
  accept<T extends MoveInput & { seq: number; dt: number }>(input: T, nowSec: number): { ok: true; input: T } | { ok: false; reason: InputRejection } {
    const nums = [input.seq, input.dt, input.move[0], input.move[1], input.yawDeg];
    if (!nums.every(Number.isFinite)) return { ok: false, reason: "non-finite" };
    // Optional flight fields: absent is fine; present must be well-typed and in range.
    const fv: unknown = (input as { flyVertical?: unknown }).flyVertical;
    const fh: unknown = (input as { flyHover?: unknown }).flyHover;
    if (fv !== undefined && (typeof fv !== "number" || !Number.isFinite(fv) || fv < -1 || fv > 1)) return { ok: false, reason: "fly-input-invalid" };
    if (fh !== undefined && typeof fh !== "boolean") return { ok: false, reason: "fly-input-invalid" };
    if (input.seq <= this.lastSeq) return { ok: false, reason: "seq-not-increasing" };
    if (input.dt < this.tickDt * 0.25 || input.dt > this.tickDt * 2) return { ok: false, reason: "dt-out-of-range" };
    if (this.startNow === null) this.startNow = nowSec - this.tickDt;
    if (this.simulated + input.dt > nowSec - this.startNow + this.maxLead) return { ok: false, reason: "time-budget-exceeded" };
    this.lastSeq = input.seq;
    this.simulated += input.dt;
    const l = len2(input.move[0], input.move[1]);
    const move: [number, number] = l > 1 ? [input.move[0] / l, input.move[1] / l] : [clampN(input.move[0], -1, 1), clampN(input.move[1], -1, 1)];
    return { ok: true, input: { ...input, move } };
  }

  get lastProcessedSeq(): number {
    return this.lastSeq;
  }
}

/** True when moving `from` → `to` in `dt` would exceed `maxSpeed` (plus tolerance); for checking client-reported poses. */
export function exceedsSpeed(from: readonly number[], to: readonly number[], dt: number, maxSpeed: number, tolerance = 1.1): boolean {
  const dx = (to[0] as number) - (from[0] as number);
  const dy = (to[1] as number) - (from[1] as number);
  const dz = (to[2] as number) - (from[2] as number);
  return Math.sqrt(dx * dx + dy * dy + dz * dz) > maxSpeed * tolerance * dt + 1e-6;
}
