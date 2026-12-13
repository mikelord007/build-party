import { z } from "zod";

/** Largest coordinate magnitude accepted anywhere (metres). World extent limits are tighter. */
export const MAX_COORDINATE = 1_000_000;
const Coord = z.number().min(-MAX_COORDINATE).max(MAX_COORDINATE);

/** Position / direction / extent `[x, y, z]` in metres. Y-up, right-handed. */
export const Vec3 = z.tuple([Coord, Coord, Coord]);
export type Vec3 = z.infer<typeof Vec3>;

/** Ground-plane point `[x, z]` in metres. */
export const Vec2XZ = z.tuple([Coord, Coord]);
export type Vec2XZ = z.infer<typeof Vec2XZ>;

/** Tolerance on |q| - 1 for accepted quaternions. */
export const QUAT_UNIT_TOLERANCE = 1e-3;

/** Unit quaternion `[x, y, z, w]`. */
export const Quat = z
  .tuple([z.number().min(-1.01).max(1.01), z.number().min(-1.01).max(1.01), z.number().min(-1.01).max(1.01), z.number().min(-1.01).max(1.01)])
  .refine((q) => Math.abs(Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]) - 1) <= QUAT_UNIT_TOLERANCE, {
    message: "quaternion must be unit length",
  });
export type Quat = z.infer<typeof Quat>;

/** Per-axis scale; strictly positive (no mirroring), at most 1000x. */
export const Scale = z.tuple([
  z.number().gt(0).max(1000),
  z.number().gt(0).max(1000),
  z.number().gt(0).max(1000),
]);
export type Scale = z.infer<typeof Scale>;

/** Local TRS transform, relative to the entity's `parent` (world space when parent is null). */
export const Transform = z.strictObject({
  position: Vec3,
  rotation: Quat,
  scale: Scale,
});
export type Transform = z.infer<typeof Transform>;

/** Axis-aligned bounding box; `min <= max` on every axis. */
export const AABB = z
  .strictObject({ min: Vec3, max: Vec3 })
  .refine((b) => b.min[0] <= b.max[0] && b.min[1] <= b.max[1] && b.min[2] <= b.max[2], {
    message: "AABB min must be <= max on every axis",
  });
export type AABB = z.infer<typeof AABB>;

/** sRGB colour `#RRGGBB`; lowercase input is normalised to uppercase. */
export const Colour = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, "colour must be #RRGGBB")
  .toUpperCase();
export type Colour = z.infer<typeof Colour>;

/** Fraction in [0, 1]. */
export const Unit = z.number().min(0).max(1);

/** Revision counter (0 = empty world before the first operation). */
export const RevisionNumber = z.number().int().min(0);
export type RevisionNumber = z.infer<typeof RevisionNumber>;

/** Milliseconds since the Unix epoch. */
export const EpochMs = z.number().int().min(0);
/** ISO-8601 UTC timestamp string, used in persisted manifests. */
export const IsoTimestamp = z.iso.datetime();

// ---------------------------------------------------------------------------------------------
// Roles & permissions
// ---------------------------------------------------------------------------------------------

export const ROLES = ["owner", "builder", "player", "spectator"] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const ACTIONS = [
  "edit",
  "prompt",
  "play",
  "observe",
  "manageInvites",
  "manageRoles",
  "costlyOperation",
  "publish",
  "moderate",
  "startRound",
  "lockSession",
] as const;
export const Action = z.enum(ACTIONS);
export type Action = z.infer<typeof Action>;

/**
 * Permission matrix. `owner` can do everything; `builder` can build, prompt agents (including
 * costly generations), play and start rounds; `player` can play; `spectator` can only observe.
 */
export const PERMISSIONS: Readonly<Record<Role, readonly Action[]>> = {
  owner: ACTIONS,
  builder: ["edit", "prompt", "play", "observe", "costlyOperation", "startRound"],
  player: ["play", "observe"],
  spectator: ["observe"],
};

export function can(role: Role, action: Action): boolean {
  return PERMISSIONS[role].includes(action);
}

/** Roles that can be granted through an invite (ownership is never invitable). */
export const INVITABLE_ROLES = ["builder", "player", "spectator"] as const;
export const InvitableRole = z.enum(INVITABLE_ROLES);
export type InvitableRole = z.infer<typeof InvitableRole>;
