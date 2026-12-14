/**
 * The interpreter's view of the world. Graphs run against this interface only, so they run the same
 * in the server room, in headless tests and in the worker's simulate tool. Reads are queries; every
 * effect is a resolved, serialisable {@link HostOp} (all expressions evaluated, selectors resolved
 * to ids), which also feeds the deterministic event log.
 */
import type { GameEvent } from "@buildparty/protocol";
import type { MountModel } from "./schema.js";

export type V3 = [number, number, number];
export type Q4 = [number, number, number, number];
export type Easing = "linear" | "easeIn" | "easeOut" | "easeInOut";
export type Role = "owner" | "builder" | "player" | "spectator";

export interface HostPlayer {
  id: string;
  role: Role;
  team: string | null;
  /** Feet position. */
  position: V3;
  /** Entity id of the mount / seat being ridden. */
  mountedOn: string | null;
  connected: boolean;
}

export type NpcMode =
  | { kind: "idle" }
  | { kind: "path"; points: V3[]; loop: boolean; speed: number }
  | { kind: "orbit"; centre: V3; radius: number; altitude: number; speed: number; clockwise: boolean }
  | { kind: "follow"; playerId: string; distance: number; speed: number };

export type HostOp =
  | { op: "spawn"; prefab: string; position: V3; yaw: number; tags: string[]; npc: { hostile: boolean; flying: boolean } | null; snap: boolean }
  | { op: "move"; id: string; position: V3; ticks: number; easing: Easing }
  | { op: "rotate"; id: string; axis: V3; degrees: number; pivot: V3 | string | null; ticks: number; easing: Easing }
  | { op: "resetPose"; id: string; ticks: number }
  | { op: "periodic"; id: string; kind: "spin" | "swing" | "slide"; axis: V3; periodTicks: number; degrees: number; offset: V3 }
  | { op: "remove"; id: string }
  | { op: "restore"; id: string }
  | { op: "visibility"; id: string; visible: boolean; userId: string | null }
  | { op: "weather"; kind: "clear" | "rain" | "snow" | "fog"; intensity: number }
  | { op: "timeOfDay"; hours: number }
  | { op: "lakeFrozen"; frozen: boolean | "auto" }
  | { op: "emit"; event: GameEvent }
  | { op: "flight"; userId: string; allowed: boolean | null }
  | { op: "item"; userId: string; item: string; delta: number }
  | { op: "mount"; userId: string; id: string }
  | { op: "dismount"; userId: string; reason: "player" | "disconnect" | "round" | "safety" }
  | { op: "teleport"; userId: string; position: V3; yaw: number | null }
  | { op: "respawn"; userId: string; position: V3 | null }
  | { op: "speed"; userId: string; multiplier: number; ticks: number }
  | { op: "impulse"; userId: string; velocity: V3 }
  | { op: "effect"; userId: string; effect: string; ticks: number }
  | { op: "npc"; id: string; mode: NpcMode }
  | { op: "react"; id: string; radius: number; reaction: "face" | "approach" | "flee" | "none" }
  | { op: "disposition"; id: string; hostile: boolean }
  /** `preset`: vehicle kind (simulation `vehiclePreset`) that tunes the model; absent = the model's default tuning. */
  | { op: "mountable"; id: string; model: MountModel; seat: string; seats: number; preset?: string }
  | { op: "spawnPoint"; id: string; anchorPrefix: string | null; vehicle: string | null }
  | { op: "respawnPoint"; userId: string; position: V3 };

export type HostResult = { ok: true; id?: string } | { ok: false; reason: "occupied" | "notAllowed" | "outOfReach" | "budget" | "missing" };

export interface GameHost {
  readonly tickHz: number;
  /** Current fixed-step tick. */
  readonly tick: number;
  hasEntity(id: string): boolean;
  /** Live (possibly gameplay-driven) world position of the entity origin. */
  entityPosition(id: string): V3 | null;
  entityTags(id: string): readonly string[];
  /** Live world position of an anchor on the entity (or on the moving part carrying it). */
  anchorPosition(id: string, anchor: string): V3 | null;
  /** Prefab part id of `id` for `key`, or null. */
  childId(id: string, key: string): string | null;
  /** Is `id` the entity or one of its descendants (prefab parts)? */
  isWithin(id: string, rootId: string): boolean;
  /** Entities with the tag (sorted), excluding round-removed ones. */
  tagged(tag: string): string[];
  /** Entities whose origin is within `radius` of `pos` (sorted), optionally with a tag. */
  near(pos: V3, radius: number, tag: string | null): string[];
  isRemoved(id: string): boolean;
  isHiddenFor(id: string, userId: string | null): boolean;
  /** Players in stable order (join order). */
  players(): readonly HostPlayer[];
  player(id: string): HostPlayer | null;
  itemCount(userId: string, item: string): number;
  /** Prefab id the entity was built from (for replacement spawns), or null. */
  prefabOf(id: string): string | null;
  /** Apply an effect. */
  perform(op: HostOp): HostResult;
}
