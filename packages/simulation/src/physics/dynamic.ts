/**
 * Dynamic object registry: server-simulated things that move at runtime but are not authored state
 * (kinematic movers driven by behaviours, mounts, vehicles, NPCs, round-scoped pickups / spawns).
 * The room keeps one registry, replicates the compact packed form, and clients interpolate it with
 * {@link DynamicInterpolator}. Everything here is plain data + deterministic helpers.
 */
import { type V3, hashNumbers } from "./dmath.js";

export const DYNAMIC_KINDS = ["mover", "mount", "vehicle", "npc", "pickup", "spawned"] as const;
export type DynamicKind = (typeof DYNAMIC_KINDS)[number];

/** Bits of {@link DynamicObject.flags}. */
export const DYNAMIC_FLAGS = {
  /** Hidden for everyone (round-scoped removal / hide). */
  hidden: 1,
  /** Has a rider / driver. */
  ridden: 2,
  /** Airborne (flyer in the air, kart mid-jump). */
  airborne: 4,
  /** Grounded. */
  grounded: 8,
  /** Hostile disposition (NPCs). */
  hostile: 16,
  /** Collider disabled for this round. */
  noCollide: 32,
} as const;

export interface DynamicObject {
  id: string;
  kind: DynamicKind;
  /** Entity origin (movers) or body bottom (mounts, NPCs, vehicles). */
  position: V3;
  /** Unit quaternion [x, y, z, w]. */
  rotation: [number, number, number, number];
  velocity: V3;
  /** Current animation clip name ("" = default / idle). */
  anim: string;
  /** Session id of the rider / driver, null when none. */
  riderId: string | null;
  /** {@link DYNAMIC_FLAGS} bit set. */
  flags: number;
  /** Bumps on every teleport (clients snap instead of interpolating). */
  teleports: number;
  /** Prefab reference for spawned objects (`prefab|canonicalParamsJson`), "" for authored ones. */
  prefab: string;
  /** Mounts / vehicles: body pitch (degrees, nose up positive). Absent = 0. */
  pitch?: number;
  /** Mounts / vehicles: visual bank / roll (degrees, right side down positive). Absent = 0. */
  roll?: number;
  /** Mounts / vehicles: signed forward speed (m/s). Absent = 0. */
  speed?: number;
}

/** Compact JSON-safe array form: 16 entries. */
export type PackedDynamic = [string, number, number, number, number, number, number, number, number, number, number, number, number, number, string, string | null];

export function createDynamicObject(id: string, kind: DynamicKind, position: readonly number[], rotation: readonly number[] = [0, 0, 0, 1]): DynamicObject {
  return {
    id,
    kind,
    position: [position[0] as number, position[1] as number, position[2] as number],
    rotation: [rotation[0] as number, rotation[1] as number, rotation[2] as number, rotation[3] as number],
    velocity: [0, 0, 0],
    anim: "",
    riderId: null,
    flags: 0,
    teleports: 0,
    prefab: "",
  };
}

export function packDynamic(o: DynamicObject): PackedDynamic {
  return [
    o.id,
    Math.max(0, DYNAMIC_KINDS.indexOf(o.kind)),
    o.position[0],
    o.position[1],
    o.position[2],
    o.rotation[0],
    o.rotation[1],
    o.rotation[2],
    o.rotation[3],
    o.velocity[0],
    o.velocity[1],
    o.velocity[2],
    o.flags,
    o.teleports,
    o.anim,
    o.riderId,
  ];
}

export function unpackDynamic(a: PackedDynamic, prefab = ""): DynamicObject {
  return {
    id: a[0],
    kind: DYNAMIC_KINDS[a[1]] ?? "mover",
    position: [a[2], a[3], a[4]],
    rotation: [a[5], a[6], a[7], a[8]],
    velocity: [a[9], a[10], a[11]],
    flags: a[12],
    teleports: a[13],
    anim: a[14],
    riderId: a[15],
    prefab,
  };
}

/** Bit-exact hash of a dynamic object (determinism checks). */
export function hashDynamic(o: DynamicObject): string {
  return `${hashNumbers([...o.position, ...o.rotation, ...o.velocity, o.flags, o.teleports])}:${o.kind}:${o.anim}:${o.riderId ?? "-"}`;
}

/**
 * Registry of dynamic objects keyed by id. Iteration is always in sorted id order (determinism),
 * and `changedSince` gives the ids touched after a version (cheap replication diffs).
 */
export class DynamicRegistry {
  private readonly objects = new Map<string, DynamicObject>();
  private readonly versions = new Map<string, number>();
  private readonly removedAt = new Map<string, number>();
  private version = 0;

  upsert(o: DynamicObject): void {
    this.version++;
    this.objects.set(o.id, o);
    this.versions.set(o.id, this.version);
    this.removedAt.delete(o.id);
  }

  /** Mutate in place (bumps the version). Returns false when unknown. */
  update(id: string, fn: (o: DynamicObject) => void): boolean {
    const o = this.objects.get(id);
    if (!o) return false;
    fn(o);
    this.version++;
    this.versions.set(id, this.version);
    return true;
  }

  remove(id: string): boolean {
    if (!this.objects.delete(id)) return false;
    this.version++;
    this.versions.delete(id);
    this.removedAt.set(id, this.version);
    return true;
  }

  get(id: string): DynamicObject | undefined {
    return this.objects.get(id);
  }

  has(id: string): boolean {
    return this.objects.has(id);
  }

  get size(): number {
    return this.objects.size;
  }

  get currentVersion(): number {
    return this.version;
  }

  /** All objects, sorted by id. */
  list(): DynamicObject[] {
    return [...this.objects.keys()].sort().map((k) => this.objects.get(k) as DynamicObject);
  }

  /** Packed form of every object (sorted by id). */
  pack(): PackedDynamic[] {
    return this.list().map(packDynamic);
  }

  /** Ids upserted/updated after `version` and ids removed after it. */
  changedSince(version: number): { changed: string[]; removed: string[] } {
    const changed: string[] = [];
    for (const [id, v] of this.versions) if (v > version) changed.push(id);
    const removed: string[] = [];
    for (const [id, v] of this.removedAt) if (v > version) removed.push(id);
    return { changed: changed.sort(), removed: removed.sort() };
  }

  clear(): void {
    for (const id of [...this.objects.keys()]) this.remove(id);
  }

  /** Order-independent hash of the whole registry. */
  hash(): string {
    return hashNumbers(this.list().map((o) => parseInt(hashDynamic(o).slice(0, 8), 16)));
  }
}

// ---------------------------------------------------------------------------------------------
// Client-side interpolation
// ---------------------------------------------------------------------------------------------

export interface DynamicSnapshot {
  /** Server time (seconds). */
  time: number;
  position: V3;
  rotation: [number, number, number, number];
  velocity?: V3;
  teleports?: number;
}

export interface DynamicPose {
  position: V3;
  rotation: [number, number, number, number];
  extrapolated: boolean;
  teleported: boolean;
}

/** Normalised lerp of two quaternions along the shorter arc. */
export function nlerpQuat(a: readonly number[], b: readonly number[], t: number): [number, number, number, number] {
  const dot = (a[0] as number) * (b[0] as number) + (a[1] as number) * (b[1] as number) + (a[2] as number) * (b[2] as number) + (a[3] as number) * (b[3] as number);
  const s = dot < 0 ? -1 : 1;
  const q = [0, 1, 2, 3].map((i) => (a[i] as number) + ((b[i] as number) * s - (a[i] as number)) * t);
  const l = Math.sqrt(q[0]! * q[0]! + q[1]! * q[1]! + q[2]! * q[2]! + q[3]! * q[3]!) || 1;
  return [q[0]! / l, q[1]! / l, q[2]! / l, q[3]! / l];
}

/**
 * Snapshot buffer for one dynamic object, rendered `delay` seconds in the past (position lerp +
 * rotation nlerp). Teleports (counter change or a jump beyond `teleportDistance`) snap.
 */
export class DynamicInterpolator {
  private snaps: DynamicSnapshot[] = [];
  constructor(
    readonly delay = 0.1,
    readonly maxExtrapolation = 0.25,
    readonly teleportDistance = 8,
    readonly capacity = 32,
  ) {}

  push(s: DynamicSnapshot): void {
    let i = this.snaps.length;
    while (i > 0 && (this.snaps[i - 1] as DynamicSnapshot).time > s.time) i--;
    if (i > 0 && (this.snaps[i - 1] as DynamicSnapshot).time === s.time) return;
    this.snaps.splice(i, 0, s);
    if (this.snaps.length > this.capacity) this.snaps.splice(0, this.snaps.length - this.capacity);
  }

  get size(): number {
    return this.snaps.length;
  }

  private jump(a: DynamicSnapshot, b: DynamicSnapshot): boolean {
    if (a.teleports !== undefined && b.teleports !== undefined && a.teleports !== b.teleports) return true;
    const dx = b.position[0] - a.position[0];
    const dy = b.position[1] - a.position[1];
    const dz = b.position[2] - a.position[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz) > this.teleportDistance;
  }

  sample(now: number): DynamicPose | null {
    const n = this.snaps.length;
    if (!n) return null;
    const t = now - this.delay;
    const first = this.snaps[0] as DynamicSnapshot;
    if (t <= first.time) return { position: [...first.position], rotation: [...first.rotation], extrapolated: false, teleported: false };
    let k = 0;
    while (k + 1 < n && (this.snaps[k + 1] as DynamicSnapshot).time <= t) k++;
    if (k > 1) this.snaps.splice(0, k - 1);
    const m = this.snaps.length;
    for (let i = 0; i + 1 < m; i++) {
      const a = this.snaps[i] as DynamicSnapshot;
      const b = this.snaps[i + 1] as DynamicSnapshot;
      if (t >= a.time && t <= b.time) {
        if (this.jump(a, b)) {
          const s = t < b.time ? a : b;
          return { position: [...s.position], rotation: [...s.rotation], extrapolated: false, teleported: true };
        }
        const u = b.time > a.time ? (t - a.time) / (b.time - a.time) : 1;
        return {
          position: [a.position[0] + (b.position[0] - a.position[0]) * u, a.position[1] + (b.position[1] - a.position[1]) * u, a.position[2] + (b.position[2] - a.position[2]) * u],
          rotation: nlerpQuat(a.rotation, b.rotation, u),
          extrapolated: false,
          teleported: false,
        };
      }
    }
    const last = this.snaps[m - 1] as DynamicSnapshot;
    const v = last.velocity ?? [0, 0, 0];
    const e = Math.min(t - last.time, this.maxExtrapolation);
    return { position: [last.position[0] + v[0] * e, last.position[1] + v[1] * e, last.position[2] + v[2] * e], rotation: [...last.rotation], extrapolated: true, teleported: false };
  }

  clear(): void {
    this.snaps = [];
  }
}
