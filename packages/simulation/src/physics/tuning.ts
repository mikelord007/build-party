/**
 * Every movement / physics tuning constant lives here so designers (and tests) have one place to
 * look. Units: metres, seconds, degrees. Change values here, not inline in the controllers.
 */
import type { SurfaceType } from "@buildparty/protocol";

/** Fixed simulation step (the room runs at 30 Hz). */
export const DEFAULT_TIMESTEP = 1 / 30;

/** Rapier KCC skin offset (gap kept between the capsule and the world). */
export const KCC_OFFSET = 0.02;

/** Surface kinds the movement code distinguishes: terrain surfaces plus entity geometry. */
export type PhysicsSurface = SurfaceType | "solid" | "air";

/** Friction per terrain surface (entity colliders use their own `collision.friction`). */
export const SURFACE_FRICTION: Readonly<Record<PhysicsSurface, number>> = {
  grass: 0.8,
  dirt: 0.75,
  sand: 0.65,
  rock: 0.9,
  snow: 0.45,
  ice: 0.05,
  water: 0,
  solid: 0.6,
  air: 0,
};

/** Friction of frozen lake / sea ice colliders. */
export const ICE_FRICTION = 0.05;
/** Entity colliders with friction at or below this read as "ice". */
export const ICE_FRICTION_THRESHOLD = 0.12;
/** Friction that gives full traction; traction = clamp(friction / ref, min, 1). */
export const TRACTION_REFERENCE_FRICTION = 0.6;
export const MIN_TRACTION = 0.04;

export interface CharacterParams {
  /** Capsule radius and half-height of the cylindrical segment (total height = 2 * (halfHeight + radius)). */
  radius: number;
  halfHeight: number;
  walkSpeed: number;
  sprintSpeed: number;
  /** Ground acceleration at full traction (m/s^2); also the braking rate with no input. */
  groundAccel: number;
  /** Horizontal acceleration in the air. */
  airAccel: number;
  gravity: number;
  /** Apex height of a jump from flat ground. */
  jumpHeight: number;
  /** Seconds after leaving the ground during which a jump is still allowed. */
  coyoteTime: number;
  maxFallSpeed: number;
  /** Autostep height and min landing width. */
  stepHeight: number;
  stepMinWidth: number;
  /** Steepest walkable slope; steeper ground makes the character slide. */
  maxSlopeDeg: number;
  snapDistance: number;
  /** Extra downhill acceleration factor while sliding (1 = full gravity along the slope). */
  slideGravityScale: number;
  flySpeed: number;
  flySprintSpeed: number;
  flyVerticalSpeed: number;
  /** Acceleration toward the flight target velocity; also the idle braking rate (no move / no climb input). */
  flyAccel: number;
  /** Braking rate while `flyHover` is held (all velocity damps to zero, the avatar holds position). Default 60. */
  flyHoverBrake?: number;
  swimSpeed: number;
  swimAccel: number;
  /** Feet depth below the water surface at which wading starts / swimming starts. */
  wadeDepth: number;
  swimDepth: number;
  /** Speed multiplier while wading. */
  wadeSpeedScale: number;
  /** Server-side hard cap on horizontal speed (anything above is clamped). */
  maxHorizontalSpeed: number;
  maxVerticalSpeed: number;
}

export const DEFAULT_CHARACTER_PARAMS: Readonly<CharacterParams> = {
  radius: 0.35,
  halfHeight: 0.55,
  walkSpeed: 4.5,
  sprintSpeed: 7.5,
  groundAccel: 40,
  airAccel: 10,
  gravity: 20,
  jumpHeight: 1.25,
  coyoteTime: 0.12,
  maxFallSpeed: 50,
  stepHeight: 0.3,
  stepMinWidth: 0.2,
  maxSlopeDeg: 40,
  snapDistance: 0.3,
  slideGravityScale: 0.8,
  flySpeed: 10,
  flySprintSpeed: 18,
  flyVerticalSpeed: 7,
  flyAccel: 25,
  flyHoverBrake: 60,
  swimSpeed: 2.6,
  swimAccel: 10,
  wadeDepth: 0.35,
  swimDepth: 1.15,
  wadeSpeedScale: 0.6,
  maxHorizontalSpeed: 20,
  maxVerticalSpeed: 55,
};

/** Respawn when the feet fall this far below the lowest terrain sample. */
export const KILL_PLANE_MARGIN = 40;

/** Interaction reach / placement defaults (server validation). */
export const INTERACTION_REACH = 4;

/** Search ring step and default radius for "closest walkable point" / safe-spot queries. */
export const SAFE_SEARCH_STEP = 0.75;
export const SAFE_SEARCH_RADIUS = 40;
/** Hard cap on candidate samples per safe-spot search (keeps queries budgeted). */
export const SAFE_SEARCH_MAX_SAMPLES = 2500;

/** Remote avatar interpolation defaults. */
export const INTERP_DELAY = 0.1;
export const INTERP_MAX_EXTRAPOLATION = 0.25;
export const INTERP_TELEPORT_DISTANCE = 6;

/** Error smoothing for the locally predicted avatar. */
export const SMOOTHING_HALF_LIFE = 0.08;
export const SMOOTHING_SNAP_DISTANCE = 4;
