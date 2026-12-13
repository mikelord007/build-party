/**
 * Targets (spec 4.3/4.4): what the user is pointing at, with short human chip labels written
 * relative to the viewer ("East tower", "Hill behind the lake", "Area behind the castle (140 m²)",
 * "5 trees", "Tower, wall and 3 more"). Pure functions; the server will own labels later (the
 * client copy is used offline and as the instant first label). Also builds the protocol
 * `SelectionContext` frozen at submit time.
 */
import { freezeSelection, type SelectionContext } from "@buildparty/protocol";
import type { Vec3 } from "./sources";

export const CHIP_MAX = 28;

export type Target =
  | { kind: "object"; id: string; entityId: string; label: string; point: Vec3 }
  | { kind: "spot"; id: string; point: Vec3; normal: Vec3; facingDeg: number | null; label: string }
  | { kind: "area"; id: string; polygon: [number, number][]; areaM2: number; label: string }
  | { kind: "group"; id: string; entityIds: string[]; label: string };

export interface NamedThing {
  id: string;
  name: string;
  /** Entity type or landmark kind ("lake", "hill", "village", "beach", "forest"). */
  kind: string;
  position: Vec3;
  /** True for terrain landmarks rather than entities. */
  landmark?: boolean;
  /** Approximate radius (for "on the hill"). */
  radius?: number;
}

export interface NamingContext {
  things: readonly NamedThing[];
  viewer: { position: Vec3; yawDeg: number } | null;
  /** World centre for compass directions (island centre). */
  centre?: [number, number];
}

export function truncateLabel(s: string, max = CHIP_MAX): string {
  const t = s.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).trimEnd()}…`;
}

function sentenceCase(s: string): string {
  return s.length ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** "East tower" → "the east tower" (keeps capitals that look like proper nouns after the first word). */
export function theName(name: string): string {
  const words = name.trim().split(/\s+/);
  if (words.length === 0) return name;
  const first = words[0]!;
  const lowered = first.length > 1 && first[1] === first[1]!.toUpperCase() && /[A-Z]/.test(first[1]!) ? first : first.toLowerCase();
  return `the ${[lowered, ...words.slice(1)].join(" ")}`;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"] as const;

/** 8-way compass of (dx, dz): north = +Z, east = +X. */
export function compass8(dx: number, dz: number): (typeof COMPASS)[number] {
  const deg = ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8]!;
}

function compass4(dx: number, dz: number): "north" | "east" | "south" | "west" {
  const deg = ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
  return (["north", "east", "south", "west"] as const)[Math.round(deg / 90) % 4]!;
}

/** Plural of an entity type for group labels. */
export function pluralType(type: string): string {
  const t = type.toLowerCase().replace(/_/g, " ");
  if (t.endsWith("y") && !/[aeiou]y$/.test(t)) return `${t.slice(0, -1)}ies`;
  if (/(s|x|ch|sh)$/.test(t)) return `${t}es`;
  return `${t}s`;
}

/** A name that is just the type ("Tree", "Rock 3") counts as unnamed. */
export function isGenericName(name: string, type: string): boolean {
  const n = name.trim().toLowerCase().replace(/\s*\d+$/, "");
  return n === type.toLowerCase() || n === `${type.toLowerCase()}s`;
}

function dist2(a: Vec3, b: Vec3): number {
  return (a[0] - b[0]) ** 2 + (a[2] - b[2]) ** 2;
}

/** Viewer-relative relation of `point` to `ref`: behind (far side), in front of (near side) or by. */
export function relationTo(point: Vec3, ref: Vec3, viewer: { position: Vec3 } | null): "behind" | "in front of" | "by" {
  if (!viewer) return "by";
  const vx = ref[0] - viewer.position[0], vz = ref[2] - viewer.position[2];
  const vl = Math.hypot(vx, vz);
  const px = point[0] - ref[0], pz = point[2] - ref[2];
  const pl = Math.hypot(px, pz);
  if (vl < 1 || pl < 1.5) return "by";
  const cos = (vx * px + vz * pz) / (vl * pl);
  if (cos > 0.5) return "behind";
  if (cos < -0.5) return "in front of";
  return "by";
}

function nearest(ctx: NamingContext, point: Vec3, maxDist: number, exclude?: (t: NamedThing) => boolean): NamedThing | null {
  let best: NamedThing | null = null;
  let bd = maxDist * maxDist;
  for (const t of ctx.things) {
    if (exclude?.(t)) continue;
    if (!t.landmark && isGenericName(t.name, t.kind)) continue;
    const r = t.radius ?? 0;
    const d = Math.max(0, Math.sqrt(dist2(t.position, point)) - r) ** 2;
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

export function objectLabel(entity: { id: string; name: string; type: string; position: Vec3 }, ctx: NamingContext): string {
  if (!isGenericName(entity.name, entity.type)) return truncateLabel(sentenceCase(entity.name));
  const ref = nearest(ctx, entity.position, 40, (t) => t.id === entity.id);
  const base = sentenceCase(entity.name.replace(/\s*\d+$/, ""));
  return truncateLabel(ref ? `${base} by ${theName(ref.name)}` : base);
}

/** What kind of ground the point is on, if it is a named landmark area. */
function groundNoun(point: Vec3, ctx: NamingContext): { noun: string; on: NamedThing | null } {
  for (const t of ctx.things) {
    if (!t.landmark) continue;
    const within = Math.sqrt(dist2(t.position, point)) <= (t.radius ?? 10);
    if (!within) continue;
    if (t.kind === "hill") return { noun: "Hill", on: t };
    if (t.kind === "beach") return { noun: "Beach", on: t };
  }
  return { noun: "Spot", on: null };
}

export function spotLabel(point: Vec3, ctx: NamingContext): string {
  const centre = ctx.centre ?? [0, 0];
  const { noun, on } = groundNoun(point, ctx);
  if (noun === "Beach") return truncateLabel(`Beach, ${compass4(point[0] - centre[0], point[2] - centre[1])} side`);
  const ref = nearest(ctx, point, 30, (t) => t === on || (on !== null && t.id === on.id));
  if (!ref) {
    if (noun === "Hill") return truncateLabel("Hill");
    return truncateLabel(`Open ground, ${compass8(point[0] - centre[0], point[2] - centre[1])}`);
  }
  const rel = relationTo(point, ref.position, ctx.viewer);
  return truncateLabel(`${noun} ${rel} ${theName(ref.name)}`);
}

export function polygonArea(poly: readonly (readonly [number, number])[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!, q = poly[(i + 1) % poly.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
}

export function polygonCentroid(poly: readonly (readonly [number, number])[]): [number, number] {
  let x = 0, z = 0;
  for (const p of poly) {
    x += p[0];
    z += p[1];
  }
  return [x / Math.max(1, poly.length), z / Math.max(1, poly.length)];
}

/** "Area behind the castle (140 m²)". The phrase is truncated to 28 characters; the size is always kept. */
export function areaLabel(poly: readonly (readonly [number, number])[], ctx: NamingContext, y = 0): string {
  const [cx, cz] = polygonCentroid(poly);
  const m2 = Math.round(polygonArea(poly));
  const point: Vec3 = [cx, y, cz];
  const ref = nearest(ctx, point, 40);
  const centre = ctx.centre ?? [0, 0];
  const phrase = ref ? `Area ${relationTo(point, ref.position, ctx.viewer)} ${theName(ref.name)}` : `Area, ${compass8(cx - centre[0], cz - centre[1])}`;
  return `${truncateLabel(phrase)} (${m2} m²)`;
}

export function groupLabel(entities: readonly { name: string; type: string }[]): string {
  const n = entities.length;
  if (n === 0) return "Nothing";
  if (n === 1) return truncateLabel(sentenceCase(entities[0]!.name));
  const types = new Set(entities.map((e) => e.type));
  if (types.size === 1) return truncateLabel(`${n} ${pluralType(entities[0]!.type)}`);
  const short = (e: { name: string; type: string }) => (isGenericName(e.name, e.type) ? e.type.replace(/_/g, " ") : e.name);
  const first = sentenceCase(short(entities[0]!));
  const second = short(entities[1]!).toLowerCase();
  if (n === 2) return truncateLabel(`${first} and ${second}`);
  return truncateLabel(`${first}, ${second} and ${n - 2} more`);
}

// ----------------------------------------------------------------------------- selection context

export interface SelectionCapture {
  revision: number;
  now: number;
  camera: { position: Vec3; rotation: [number, number, number, number]; fovDeg: number };
  ray: { origin: Vec3; direction: Vec3 } | null;
  hit: { point: Vec3; normal: Vec3; kind: "terrain" | "entity" | "water"; entityId: string | null } | null;
  targets: readonly Target[];
  versionOf: (id: string) => number | undefined;
  groupOf?: (ids: readonly string[]) => string | null;
  player: { position: Vec3; facingYawDeg: number } | null;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const v3 = (v: Vec3): Vec3 => [r3(v[0]), r3(v[1]), r3(v[2])];

/**
 * Build and freeze the protocol SelectionContext from the current targets. Objects and groups go
 * into `selected` (deduplicated, with the versions the user saw); the latest spot becomes
 * `markedGround`; the latest area becomes `paintedRegion` (simplified to at most 64 points).
 */
export function buildSelectionContext(c: SelectionCapture): Readonly<SelectionContext> {
  const ids: string[] = [];
  for (const t of c.targets) {
    if (t.kind === "object") ids.push(t.entityId);
    if (t.kind === "group") ids.push(...t.entityIds);
  }
  const unique = [...new Set(ids)];
  const selected = unique.flatMap((id) => {
    const v = c.versionOf(id);
    return v ? [{ id, version: v }] : [];
  });
  const spots = c.targets.filter((t): t is Extract<Target, { kind: "spot" }> => t.kind === "spot");
  const areas = c.targets.filter((t): t is Extract<Target, { kind: "area" }> => t.kind === "area");
  const lastArea = areas[areas.length - 1];
  let paintedRegion: SelectionContext["paintedRegion"] = null;
  if (lastArea && lastArea.polygon.length >= 3) {
    const poly = simplifyPolygon(lastArea.polygon, 64).map(([x, z]) => [r3(x), r3(z)] as [number, number]);
    const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
    paintedRegion = { polygon: poly, bounds: { min: [Math.min(...xs), -1000, Math.min(...zs)], max: [Math.max(...xs), 1000, Math.max(...zs)] } };
  }
  const groups = c.targets.filter((t): t is Extract<Target, { kind: "group" }> => t.kind === "group");
  const lastGroup = groups[groups.length - 1];
  const input = {
    revision: c.revision,
    capturedAt: Math.round(c.now),
    camera: { position: v3(c.camera.position), rotation: normaliseQuat(c.camera.rotation), fovDeg: c.camera.fovDeg },
    ray: c.ray ? { origin: v3(c.ray.origin), direction: v3(c.ray.direction) } : null,
    hit: c.hit ? { point: v3(c.hit.point), normal: v3(c.hit.normal), kind: c.hit.kind, entityId: c.hit.entityId } : null,
    selected: selected.slice(0, 256),
    markedGround: spots.length ? v3(spots[spots.length - 1]!.point) : null,
    paintedRegion,
    groupSelection: lastGroup && c.groupOf ? c.groupOf(lastGroup.entityIds) : null,
    player: c.player ? { position: v3(c.player.position), facingYawDeg: r3(wrapDeg(c.player.facingYawDeg)) } : null,
  };
  return freezeSelection(input);
}

/** Wrap degrees into (-180, 180]. */
export function wrapDeg(d: number): number {
  let x = ((d % 360) + 360) % 360;
  if (x > 180) x -= 360;
  return x;
}

function normaliseQuat(q: readonly number[]): [number, number, number, number] {
  const l = Math.hypot(q[0]!, q[1]!, q[2]!, q[3]!) || 1;
  return [r3(q[0]! / l), r3(q[1]! / l), r3(q[2]! / l), r3(q[3]! / l)] as [number, number, number, number];
}

/** Reduce a polygon to at most `max` points by uniform decimation (keeps shape for chip outlines). */
export function simplifyPolygon(poly: readonly (readonly [number, number])[], max: number): [number, number][] {
  if (poly.length <= max) return poly.map((p) => [p[0], p[1]]);
  const out: [number, number][] = [];
  const step = poly.length / max;
  for (let i = 0; i < max; i++) {
    const p = poly[Math.floor(i * step)]!;
    out.push([p[0], p[1]]);
  }
  return out;
}

/** Outline of a set of painted disc stamps: convex hull (good enough for brush areas). */
export function hullOfStamps(stamps: readonly { x: number; z: number; r: number }[]): [number, number][] {
  const pts: [number, number][] = [];
  for (const s of stamps) {
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      pts.push([s.x + Math.sin(a) * s.r, s.z + Math.cos(a) * s.r]);
    }
  }
  return convexHull(pts);
}

export function convexHull(points: readonly [number, number][]): [number, number][] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const pt of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, pt) <= 0) lower.pop();
    lower.push(pt);
  }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const pt = p[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, pt) <= 0) upper.pop();
    upper.push(pt);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

export type Stamp = { x: number; z: number; r: number };

/**
 * Shift-erase for painted areas: drop every brush stamp the eraser stroke covers (its centre lies
 * within the eraser radius plus half its own radius). Returns the stamps that survive.
 */
export function eraseStamps(stamps: readonly Stamp[], eraser: readonly Stamp[]): Stamp[] {
  return stamps.filter((s) => !eraser.some((e) => Math.hypot(e.x - s.x, e.z - s.z) < e.r + s.r * 0.5));
}

/** Even-odd point in polygon test on screen or XZ points. */
export function pointInPolygon2(p: readonly [number, number], poly: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1] || 1e-9) + a[0]) inside = !inside;
  }
  return inside;
}
