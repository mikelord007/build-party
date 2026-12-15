/**
 * Mounts and vehicles: data-driven movement models sharing one step interface
 * (`stepMount(world, def, state, input, dt, ctx) -> state`), deterministic like `stepCharacter`.
 * Steering convention: `move[0]` > 0 steers right (yaw decreases: yaw 90 faces +X, the left of +Z),
 * `move[1]` is throttle, `flyUp`/`jump` pitch up / take off, `flyDown` pitches down / lands,
 * `sprint` boosts. Flyers also take the analog `flyVertical` (pitch axis, replaces the booleans when
 * sent; 0 levels off and holds altitude; > 0.5 takes off, < -0.5 lands near the ground) and
 * `flyHover` (brake to a standstill in mid-air, level, holding altitude). Exclusive rider ownership is enforced by the room; the helpers here refuse a
 * second rider as a safety net.
 */
import { type CharacterParams, type PhysicsSurface, DEFAULT_CHARACTER_PARAMS, MIN_TRACTION, TRACTION_REFERENCE_FRICTION } from "./tuning.js";
import { type CharacterState, type MoveInput, cloneCharacterState, flyVerticalAxis } from "./character.js";
import { type V3, DEG2RAD, RAD2DEG, approach, clampN, datan2, dcos, dsin, forwardFromYaw, hashNumbers, len2, rightFromYaw, wrapDeg } from "./dmath.js";
import type { PhysicsWorld } from "./world.js";

export interface FlyerDef {
  model: "flyer";
  /** Collision sphere radius (the body is treated as a ball for flight). */
  radius: number;
  minSpeed: number;
  cruiseSpeed: number;
  maxSpeed: number;
  boostSpeed: number;
  thrustAccel: number;
  turnRateDeg: number;
  maxPitchDeg: number;
  pitchRateDeg: number;
  /** Pitch / roll return-to-level rate with no input (deg/s). */
  autoLevelRateDeg: number;
  maxBankDeg: number;
  /** Allowed height band above the ground directly below. */
  minAltitude: number;
  maxAltitude: number;
  /** Ground walking when landed. */
  groundSpeed: number;
  gravity: number;
  takeoffSpeed: number;
  /** Speed brake while `flyHover` is held (m/s^2). Default 3 x thrustAccel. */
  hoverBrake?: number;
}

export interface GroundMountDef {
  model: "ground";
  radius: number;
  halfHeight: number;
  walkSpeed: number;
  runSpeed: number;
  reverseSpeed: number;
  accel: number;
  turnRateDeg: number;
  jumpHeight: number;
  gravity: number;
  stepHeight: number;
  maxSlopeDeg: number;
}

export interface VehicleDef {
  model: "vehicle";
  radius: number;
  halfHeight: number;
  maxSpeed: number;
  boostSpeed: number;
  reverseSpeed: number;
  accel: number;
  brakeDecel: number;
  coastDecel: number;
  /** Peak yaw rate (deg/s), reached at `turnFullSpeed`, decaying above `turnFalloffSpeed`. */
  maxTurnRateDeg: number;
  turnFullSpeed: number;
  turnFalloffSpeed: number;
  /** Lateral velocity damping rate at full traction (1/s); ice multiplies it by the traction. */
  grip: number;
  gravity: number;
  stepHeight: number;
  maxSlopeDeg: number;
  /**
   * Boat: floats on (unfrozen) water and cannot leave it under power; on land (e.g. placed on a
   * beach) it only crawls at `landSpeed` (default 2 m/s) so it can be pushed into the water.
   */
  water?: boolean;
  landSpeed?: number;
}

export type MountDef = FlyerDef | GroundMountDef | VehicleDef;

/** Rideable dragon. */
export const DRAGON_DEF: Readonly<FlyerDef> = {
  model: "flyer",
  radius: 1.2,
  minSpeed: 5,
  cruiseSpeed: 10,
  maxSpeed: 18,
  boostSpeed: 26,
  thrustAccel: 8,
  turnRateDeg: 80,
  maxPitchDeg: 30,
  pitchRateDeg: 60,
  autoLevelRateDeg: 40,
  maxBankDeg: 35,
  minAltitude: 2,
  maxAltitude: 60,
  groundSpeed: 3,
  gravity: 20,
  takeoffSpeed: 6,
};

/** Horse. */
export const HORSE_DEF: Readonly<GroundMountDef> = {
  model: "ground",
  radius: 0.55,
  halfHeight: 0.45,
  walkSpeed: 6,
  runSpeed: 12,
  reverseSpeed: 2.5,
  accel: 14,
  turnRateDeg: 150,
  jumpHeight: 1.6,
  gravity: 20,
  stepHeight: 0.45,
  maxSlopeDeg: 42,
};

/** Arcade race kart. */
export const KART_DEF: Readonly<VehicleDef> = {
  model: "vehicle",
  radius: 0.7,
  halfHeight: 0.05,
  maxSpeed: 16,
  boostSpeed: 22,
  reverseSpeed: 5,
  accel: 12,
  brakeDecel: 25,
  coastDecel: 4,
  maxTurnRateDeg: 140,
  turnFullSpeed: 4,
  turnFalloffSpeed: 30,
  grip: 12,
  gravity: 20,
  stepHeight: 0.25,
  maxSlopeDeg: 38,
};

export interface MountState {
  model: MountDef["model"];
  /** Bottom of the body (feet / wheels contact). */
  position: V3;
  velocity: V3;
  yaw: number;
  /** Degrees, nose up positive. */
  pitch: number;
  /** Degrees, visual bank (right wing down positive). */
  roll: number;
  /** Signed forward speed. */
  speed: number;
  grounded: boolean;
  riderId: string | null;
  airTime: number;
  jumpHeld: boolean;
  surface: PhysicsSurface;
  teleports: number;
}

export interface MountStepContext {
  /** The mount's own entity collider (and rider ids) to ignore. */
  excludeIds?: readonly string[];
}

export function createMountState(def: MountDef, position: readonly [number, number, number], yaw = 0, airborne = false): MountState {
  return {
    model: def.model,
    position: [position[0], position[1], position[2]],
    velocity: [0, 0, 0],
    yaw,
    pitch: 0,
    roll: 0,
    speed: airborne && def.model === "flyer" ? def.cruiseSpeed : 0,
    grounded: !airborne,
    riderId: null,
    airTime: 0,
    jumpHeld: false,
    surface: "air",
    teleports: 0,
  };
}

function cloneMount(s: MountState): MountState {
  return { ...s, position: [...s.position], velocity: [...s.velocity] };
}

/** Body size used for collision (capsule half-height 0 = ball). */
export function mountSize(def: MountDef): { radius: number; halfHeight: number } {
  return def.model === "flyer" ? { radius: def.radius, halfHeight: 0 } : { radius: def.radius, halfHeight: def.halfHeight };
}

function traction(friction: number): number {
  return clampN(friction / TRACTION_REFERENCE_FRICTION, MIN_TRACTION, 1);
}

/** Height of the ground (any solid, incl. ice) below `p`, or the kill plane when nothing is below. */
function groundBelow(world: PhysicsWorld, p: readonly number[], ex: readonly string[] | undefined, range = 400): number {
  const hit = world.raycast([p[0] as number, (p[1] as number) + 0.5, p[2] as number], [0, -1, 0], range, ex ? { excludeIds: ex } : {});
  return hit ? hit.point[1] : world.killPlaneY;
}

/** Advance a mount / vehicle by `dt`. */
export function stepMount(world: PhysicsWorld, def: MountDef, state: MountState, input: MoveInput, dt: number, ctx: MountStepContext = {}): MountState {
  if (!(dt > 0)) return cloneMount(state);
  let out: MountState;
  if (def.model === "flyer") out = stepFlyer(world, def, state, input, dt, ctx);
  else if (def.model === "ground") out = stepGround(world, def, state, input, dt, ctx);
  else out = stepVehicle(world, def, state, input, dt, ctx);
  if (out.position[1] < world.killPlaneY) {
    out.position = world.safeSpawn(mountSize(def).halfHeight > 0 ? mountSize(def) : { radius: def.radius, halfHeight: 0.01 });
    out.velocity = [0, 0, 0];
    out.speed = 0;
    out.grounded = def.model !== "flyer";
    out.teleports++;
  }
  return out;
}

function stepFlyer(world: PhysicsWorld, d: FlyerDef, state: MountState, input: MoveInput, dt: number, ctx: MountStepContext): MountState {
  const s = cloneMount(state);
  const ex = ctx.excludeIds;
  const size = { radius: d.radius, halfHeight: 0 };
  // Same vertical semantics as the character: analog `flyVertical` when sent, else the booleans.
  const vAxis = flyVerticalAxis(input);
  const hasAxis = typeof input.flyVertical === "number";
  const wantDown = hasAxis ? vAxis < -0.5 : input.flyDown;
  const hover = input.flyHover === true;
  const takeoff = (input.jump && !s.jumpHeld) || input.flyUp || (input.flyVertical ?? 0) > 0.5;
  s.jumpHeld = input.jump;
  const steer = clampN(input.move[0], -1, 1);
  const throttle = clampN(input.move[1], -1, 1);
  s.yaw = wrapDeg(s.yaw - steer * d.turnRateDeg * dt);

  if (s.grounded) {
    if (takeoff) {
      s.grounded = false;
      s.speed = Math.max(d.minSpeed, d.takeoffSpeed);
      s.pitch = d.maxPitchDeg;
    } else {
      // Slow ground walk.
      s.pitch = approach(s.pitch, 0, d.autoLevelRateDeg * dt);
      s.roll = approach(s.roll, 0, d.autoLevelRateDeg * dt);
      s.speed = approach(s.speed, throttle * d.groundSpeed, 10 * dt);
      const f = forwardFromYaw(s.yaw);
      const mv = world.moveCapsule(s.position, size, [f[0] * s.speed * dt, -0.5 * dt, f[2] * s.speed * dt], { stepHeight: 0.5, maxSlopeDeg: 45, snap: 0.5, excludeIds: ex, shape: "ball" });
      s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
      if (!mv.grounded) {
        s.grounded = false;
        s.speed = Math.max(s.speed, d.minSpeed);
      }
      s.velocity = [mv.movement[0] / dt, mv.movement[1] / dt, mv.movement[2] / dt];
      s.surface = world.surfaceAt(s.position, 1).surface;
      return s;
    }
  }

  // Thrust. Hover brakes to a standstill (the dragon hangs in the air, flapping).
  const top = input.sprint ? d.boostSpeed : d.maxSpeed;
  const target = throttle > 0 ? d.cruiseSpeed + (top - d.cruiseSpeed) * throttle : throttle < 0 ? d.minSpeed : d.cruiseSpeed;
  if (hover) s.speed = Math.max(0, approach(s.speed, 0, (d.hoverBrake ?? 3 * d.thrustAccel) * dt));
  else s.speed = clampN(approach(s.speed, target, d.thrustAccel * dt), d.minSpeed * 0.5, d.boostSpeed);

  // Altitude band above the ground directly below.
  const ground = groundBelow(world, s.position, ex);
  const alt = s.position[1] - ground;
  const landing = !hover && wantDown && throttle <= 0 && alt <= d.minAltitude + 0.75;
  // Analog pitch: 0 auto-levels (level flight holds altitude), +/-1 climbs / dives at max pitch.
  const pitchIn = hover ? 0 : vAxis;
  let pitchTarget = pitchIn * d.maxPitchDeg;
  if (!landing && alt < d.minAltitude && pitchTarget < 0) pitchTarget = 0;
  if (alt > d.maxAltitude && pitchTarget > 0) pitchTarget = 0;
  const rate = pitchIn === 0 ? d.autoLevelRateDeg : d.pitchRateDeg;
  s.pitch = approach(s.pitch, pitchTarget, rate * dt);
  s.roll = approach(s.roll, steer * d.maxBankDeg, (steer === 0 ? d.autoLevelRateDeg : d.pitchRateDeg) * dt);

  const pr = s.pitch * DEG2RAD;
  const f = forwardFromYaw(s.yaw);
  const horiz = s.speed * dcos(pr);
  let vy = s.speed * dsin(pr);
  if (landing) {
    vy = -3;
  } else {
    // Soft limits: push back into the band.
    if (alt < d.minAltitude) vy = Math.max(vy, Math.min(6, (d.minAltitude - alt) * 3));
    if (alt > d.maxAltitude) vy = Math.min(vy, -Math.min(6, (alt - d.maxAltitude) * 3));
  }
  const delta: V3 = [f[0] * horiz * dt, vy * dt, f[2] * horiz * dt];
  const mv = world.moveCapsule(s.position, size, delta, { stepHeight: 0, maxSlopeDeg: 45, snap: null, excludeIds: ex, shape: "ball" });
  s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
  if (mv.hitWall) s.speed = Math.max(d.minSpeed * 0.5, len2(mv.movement[0], mv.movement[2]) / dt);
  s.velocity = [mv.movement[0] / dt, mv.movement[1] / dt, mv.movement[2] / dt];
  if (landing && mv.grounded) {
    s.grounded = true;
    s.speed = 0;
    s.pitch = 0;
    s.velocity = [0, 0, 0];
  }
  s.surface = "air";
  return s;
}

function stepGround(world: PhysicsWorld, d: GroundMountDef, state: MountState, input: MoveInput, dt: number, ctx: MountStepContext): MountState {
  const s = cloneMount(state);
  const ex = ctx.excludeIds;
  const size = { radius: d.radius, halfHeight: d.halfHeight };
  const jumpPressed = input.jump && !s.jumpHeld;
  s.jumpHeld = input.jump;
  const steer = clampN(input.move[0], -1, 1);
  const throttle = clampN(input.move[1], -1, 1);
  s.yaw = wrapDeg(s.yaw - steer * d.turnRateDeg * dt);
  const pre = world.probeGround(s.position, size, 0.15, ex);
  const onGround = s.grounded && pre !== null;
  const tr = onGround && pre ? traction(pre.friction) : 0.25;
  const target = throttle >= 0 ? throttle * (input.sprint ? d.runSpeed : d.walkSpeed) : throttle * d.reverseSpeed;
  s.speed = approach(s.speed, target, d.accel * tr * dt);
  const f = forwardFromYaw(s.yaw);
  let vy = s.velocity[1];
  let dy: number;
  let snap: number | null = null;
  if (onGround && jumpPressed) {
    vy = Math.sqrt(2 * d.gravity * d.jumpHeight);
  }
  if (onGround && vy <= 0) {
    vy = 0;
    dy = -0.5 * dt;
    snap = 0.4;
  } else {
    const vy0 = vy;
    vy = Math.max(vy - d.gravity * dt, -50);
    dy = ((vy0 + vy) / 2) * dt;
  }
  const mv = world.moveCapsule(s.position, size, [f[0] * s.speed * dt, dy, f[2] * s.speed * dt], {
    stepHeight: d.stepHeight,
    maxSlopeDeg: d.maxSlopeDeg,
    snap: vy > 0 ? null : snap,
    excludeIds: ex,
  });
  s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
  const wantH = Math.abs(s.speed) * dt;
  if (mv.hitWall || (wantH > 1e-4 && len2(mv.movement[0], mv.movement[2]) < wantH * 0.5)) s.speed = clampN(mv.movement[0] * f[0] / dt + (mv.movement[2] * f[2]) / dt, -Math.abs(s.speed), Math.abs(s.speed));
  if (mv.hitCeiling && vy > 0) vy = 0;
  const post = world.probeGround(s.position, size, 0.1, ex);
  s.grounded = vy <= 0.01 && (mv.grounded || (post !== null && post.distance < 0.06));
  if (s.grounded) {
    vy = 0;
    s.airTime = 0;
  } else s.airTime = Math.min(10, s.airTime + dt);
  s.velocity = [f[0] * s.speed, vy, f[2] * s.speed];
  s.surface = post ? post.surface : "air";
  if (post && s.grounded) s.pitch = datan2(-(post.normal[0] * f[0] + post.normal[2] * f[2]), post.normal[1]) * RAD2DEG;
  return s;
}

function stepVehicle(world: PhysicsWorld, d: VehicleDef, state: MountState, input: MoveInput, dt: number, ctx: MountStepContext): MountState {
  const s = cloneMount(state);
  const ex = ctx.excludeIds;
  const size = { radius: d.radius, halfHeight: d.halfHeight };
  s.jumpHeld = input.jump;
  const steer = clampN(input.move[0], -1, 1);
  const throttle = clampN(input.move[1], -1, 1);
  const pre = world.probeGround(s.position, size, 0.2, ex);
  // Boats: afloat when on the water surface (they float there and steer with full traction).
  const wl0 = d.water ? world.liquidLevelAt(s.position[0], s.position[2]) : null;
  const afloat = wl0 !== null && s.position[1] <= wl0 + 0.3;
  const onGround = afloat || (s.grounded && pre !== null);
  const tr = afloat ? 1 : onGround && pre ? traction(pre.friction) : 0;

  // Steering: speed-dependent yaw rate (none when stopped, softer at very high speed).
  const sp = Math.abs(s.speed);
  // Stalled under throttle (pressed against a too-steep slope or a wall, where each tick's bump
  // leaves almost no speed): steer as if rolling slowly, in the throttle's direction, so the
  // vehicle can turn off the obstacle instead of steering going dead. Starting from rest on flat
  // ground this only applies for the first ~0.1 s.
  const stalled = onGround && throttle !== 0 && !input.jump && sp < 0.5;
  const steerSp = stalled ? Math.max(sp, d.turnFullSpeed * 0.6 * Math.abs(throttle)) : sp;
  const turnRate = (d.maxTurnRateDeg * clampN(steerSp / d.turnFullSpeed, 0, 1)) / (1 + sp / d.turnFalloffSpeed);
  const steerDir = stalled ? Math.sign(throttle) : s.speed >= 0 ? 1 : -1;
  if (onGround) s.yaw = wrapDeg(s.yaw - steer * turnRate * dt * steerDir * (0.3 + 0.7 * tr));
  const f = forwardFromYaw(s.yaw);
  const r = rightFromYaw(s.yaw);
  // Re-project the old horizontal velocity on the new heading: low grip keeps it as lateral slide.
  let vf = s.velocity[0] * f[0] + s.velocity[2] * f[2];
  let vl = s.velocity[0] * r[0] + s.velocity[2] * r[2];
  if (onGround) {
    const top = d.water && !afloat ? Math.min(d.landSpeed ?? 2, d.maxSpeed) : input.sprint ? d.boostSpeed : d.maxSpeed;
    if (input.jump) vf = approach(vf, 0, d.brakeDecel * tr * dt); // handbrake
    else if (throttle > 0) vf = vf < -0.1 ? approach(vf, 0, d.brakeDecel * tr * dt) : approach(vf, top * throttle, d.accel * tr * dt);
    else if (throttle < 0) vf = vf > 0.1 ? approach(vf, 0, d.brakeDecel * tr * dt) : approach(vf, d.reverseSpeed * throttle, d.accel * tr * dt);
    else vf = approach(vf, 0, d.coastDecel * Math.max(tr, 0.25) * dt);
    vl = vl / (1 + d.grip * tr * dt);
  }
  let vy = s.velocity[1];
  let dy: number;
  let snap: number | null = null;
  if (onGround && vy <= 0) {
    vy = 0;
    dy = -0.5 * dt;
    snap = 0.5;
  } else {
    const vy0 = vy;
    vy = Math.max(vy - d.gravity * dt, -50);
    dy = ((vy0 + vy) / 2) * dt;
  }
  const vx = f[0] * vf + r[0] * vl;
  const vz = f[2] * vf + r[2] * vl;
  const mv = world.moveCapsule(s.position, size, [vx * dt, dy, vz * dt], { stepHeight: d.stepHeight, maxSlopeDeg: d.maxSlopeDeg, snap, excludeIds: ex });
  s.position = [s.position[0] + mv.movement[0], s.position[1] + mv.movement[1], s.position[2] + mv.movement[2]];
  let hx = vx;
  let hz = vz;
  const wantH = len2(vx * dt, vz * dt);
  if (mv.hitWall || (wantH > 1e-4 && len2(mv.movement[0], mv.movement[2]) < wantH * 0.5)) {
    // Bump (wall or too-steep slope): keep only the movement that happened, plus a speed penalty.
    hx = (mv.movement[0] / dt) * 0.8;
    hz = (mv.movement[2] / dt) * 0.8;
  }
  if (d.water) {
    let wl = world.liquidLevelAt(s.position[0], s.position[2]);
    if (afloat && wl === null) {
      // Under power a boat never leaves the water: it stops at the shoreline.
      s.position = [state.position[0], s.position[1], state.position[2]];
      hx = 0;
      hz = 0;
      wl = wl0;
    }
    if (wl !== null && s.position[1] <= wl + 0.3) {
      s.position = [s.position[0], wl, s.position[2]];
      s.velocity = [hx, 0, hz];
      s.speed = hx * f[0] + hz * f[2];
      s.grounded = true;
      s.airTime = 0;
      s.surface = "water";
      s.pitch = 0;
      s.roll = 0;
      return s;
    }
  }
  const post = world.probeGround(s.position, size, 0.15, ex);
  s.grounded = vy <= 0.01 && (mv.grounded || (post !== null && post.distance < 0.08));
  if (s.grounded) {
    vy = 0;
    s.airTime = 0;
  } else s.airTime = Math.min(10, s.airTime + dt);
  s.velocity = [hx, vy, hz];
  s.speed = hx * f[0] + hz * f[2];
  s.surface = post ? post.surface : "air";
  if (post && s.grounded) {
    const n = post.normal;
    s.pitch = datan2(-(n[0] * f[0] + n[2] * f[2]), n[1]) * RAD2DEG;
    s.roll = datan2(n[0] * r[0] + n[2] * r[2], n[1]) * RAD2DEG;
  }
  return s;
}

export function hashMountState(s: MountState): string {
  return `${hashNumbers([...s.position, ...s.velocity, s.yaw, s.pitch, s.roll, s.speed, s.airTime, s.teleports, s.grounded ? 1 : 0])}:${s.riderId ?? "-"}`;
}

// ---------------------------------------------------------------------------------------------
// Mount / dismount
// ---------------------------------------------------------------------------------------------

export type MountResult = { ok: true; character: CharacterState; mount: MountState } | { ok: false; reason: "occupied" | "already-mounted" };

/** Seat a rider. Refuses when the mount has another rider or the character already rides. */
export function mount(character: CharacterState, mountState: MountState, seatAnchorWorld: readonly [number, number, number], riderId: string, mountId: string): MountResult {
  if (mountState.riderId !== null && mountState.riderId !== riderId) return { ok: false, reason: "occupied" };
  if (character.mountId !== null && character.mountId !== mountId) return { ok: false, reason: "already-mounted" };
  const c = seatRider({ ...cloneCharacterState(character), mountId }, mountState, seatAnchorWorld);
  c.teleports++;
  return { ok: true, character: c, mount: { ...cloneMount(mountState), riderId } };
}

/** Keep a mounted rider on the seat (call every tick after stepping the mount). */
export function seatRider(character: CharacterState, mountState: MountState, seatAnchorWorld: readonly [number, number, number]): CharacterState {
  const c = cloneCharacterState(character);
  c.position = [seatAnchorWorld[0], seatAnchorWorld[1], seatAnchorWorld[2]];
  c.velocity = [...mountState.velocity];
  c.yaw = mountState.yaw;
  c.grounded = false;
  c.flying = false;
  c.swimming = false;
  c.wading = false;
  c.sliding = false;
  c.platformId = null;
  c.platformLocal = null;
  return c;
}

export interface DismountOptions {
  params?: CharacterParams;
  def?: MountDef;
  /** Ids to ignore in clearance checks (the mount's own collider). */
  excludeIds?: readonly string[];
}

/**
 * Get off: grounded mounts try right, left, behind, front of the body; airborne mounts drop the
 * rider straight down if the ground below is dry, walkable and free; otherwise the closest
 * walkable point. The rider is teleported (velocity zeroed).
 */
export function dismount(world: PhysicsWorld, character: CharacterState, mountState: MountState, opts: DismountOptions = {}): { character: CharacterState; mount: MountState; spot: "side" | "below" | "nearest" | "none" } {
  const P = opts.params ?? DEFAULT_CHARACTER_PARAMS;
  const ex = opts.excludeIds;
  const minNy = dcos(P.maxSlopeDeg * DEG2RAD);
  const m = mountState.position;
  const bodyR = opts.def ? opts.def.radius : 1;
  const ok = (feet: V3): boolean => {
    if (!world.isCapsuleFree(feet, P, { excludeIds: ex, margin: 0.02 })) return false;
    const w = world.liquidLevelAt(feet[0], feet[2]);
    return w === null || feet[1] >= w - P.wadeDepth;
  };
  const dropAt = (x: number, fromY: number, z: number, range: number): V3 | null => {
    const hit = world.raycast([x, fromY, z], [0, -1, 0], range, ex ? { excludeIds: ex } : {});
    if (!hit || hit.distance < 1e-4 || hit.normal[1] < minNy) return null;
    const feet: V3 = [x, hit.point[1] + 0.02, z];
    return ok(feet) ? feet : null;
  };
  let spot: V3 | null = null;
  let kind: "side" | "below" | "nearest" | "none" = "none";
  if (!mountState.grounded) {
    spot = dropAt(m[0], m[1] - 0.05, m[2], 500);
    if (spot) kind = "below";
  } else {
    const dist = bodyR + P.radius + 0.3;
    const f = forwardFromYaw(mountState.yaw);
    const r = rightFromYaw(mountState.yaw);
    const dirs: V3[] = [r, [-r[0], 0, -r[2]], [-f[0], 0, -f[2]], f];
    for (const dir of dirs) {
      spot = dropAt(m[0] + dir[0] * dist, m[1] + 1.5, m[2] + dir[2] * dist, 4);
      if (spot) {
        kind = "side";
        break;
      }
    }
  }
  if (!spot) {
    spot = world.closestWalkablePoint(m, { size: P, excludeIds: ex });
    if (spot) kind = "nearest";
  }
  const c = cloneCharacterState(character);
  c.mountId = null;
  c.velocity = [0, 0, 0];
  if (spot) c.position = spot;
  c.teleports++;
  return { character: c, mount: { ...cloneMount(mountState), riderId: null }, spot: kind };
}
