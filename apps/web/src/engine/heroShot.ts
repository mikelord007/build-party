/**
 * Hero shot: the framing of a release's automatic cover picture, computed from WORLD DATA (entity
 * transforms and bounds, the terrain under the camera, the sun), never from where the player happens
 * to be looking. Pure maths; the render goes through `WorldView.captureCover({ pose })`.
 *
 * 1. Subjects: every built top-level thing (its own box united with its children's), skipping
 *    terrain features, water, spawn points, markers, triggers, lights, hidden and pending (ghost)
 *    things. Each gets a weight from its footprint and kind (structures count most, single plants least).
 * 2. Focus: the densest weighted group (a kernel density peak refined by mean shift), so a lone chest
 *    at the far end of the island or a stray tree never drags the frame off the castle. Boxes are
 *    clipped to the group radius so one huge scatter entity can't blow the frame up either.
 * 3. Camera: a raised three-quarter view (pitch ~27 degrees) at a few yaw candidates around the sun
 *    side (sun behind the camera keeps faces lit). Each candidate is scored by how much of the group
 *    is in frame, how much the line of sight to the centre is blocked by other things or by the
 *    terrain, and how far it turns from the sun; the best one wins.
 * 4. Distance: the group's bounding sphere fills ~78% of the frame's tighter axis (16:9: the height),
 *    then the camera is lifted above the ground and pushed out of any box it would sit inside.
 * Empty worlds fall back to the spawn area.
 */
import { type Entity, type WorldState, quatRotate } from "@buildparty/protocol";
import { framingDistance, viewDirection } from "./coverCapture";
import type { Vec3 } from "./sources";

export interface HeroItem {
  centre: Vec3;
  /** Half extents of the world-space box. */
  half: Vec3;
  type: Entity["type"];
  weight: number;
}

export interface HeroInput {
  items: readonly HeroItem[];
  /** Where players spawn (fallback subject for empty worlds). */
  spawn: Vec3 | null;
  /** Compass bearing of the sun, degrees clockwise from +Z (the renderer's time-of-day rig). */
  sunAzimuthDeg: number;
}

export interface HeroOptions {
  fovDeg: number;
  aspect: number;
  /** Degrees above the horizon (default 27). */
  pitchDeg?: number;
  /** Share of the tighter frame axis the subject's sphere fills (default 0.78). */
  fill?: number;
  /** Ground height (terrain or water surface) at a point; absent = flat ground at y 0. */
  groundAt?: (x: number, z: number) => number;
}

export interface HeroPose {
  position: Vec3;
  target: Vec3;
  fovDeg: number;
  distance: number;
  radius: number;
  azimuthDeg: number;
  /** Why this pose (tests / debugging). */
  /** inFrame: share of the group's weight in frame; blocked: occluders on the line of sight (size-weighted). */
  why: { subject: "cluster" | "spawn"; items: number; clusterItems: number; inFrame: number; blocked: number };
}

const SKIP = new Set<Entity["type"]>(["terrainFeature", "water", "spawn", "marker", "trigger", "light"]);
const TYPE_WEIGHT: Partial<Record<Entity["type"], number>> = { structure: 3, vehicle: 1.5, mount: 1.5, character: 1.2, prop: 1, checkpoint: 0.8, collectible: 0.6, vegetation: 0.5 };
const DEG = Math.PI / 180;

const hidden = (e: Pick<Entity, "tags" | "material" | "pending">) => !!e.pending || e.tags.includes("ghost") || e.tags.includes("pending") || e.tags.includes("hidden") || (e.material?.opacity ?? 1) <= 0.001;

type Box = { min: [number, number, number]; max: [number, number, number] };

function worldBox(e: Entity, byId: Readonly<Record<string, Entity>>): Box | null {
  const b = e.bounds;
  if (!b) return null;
  const corners: Vec3[] = [];
  for (let i = 0; i < 8; i++) corners.push([i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]]);
  // Walk up the parent chain applying each local TRS (bounded: a broken chain can't loop forever).
  let node: Entity | undefined = e;
  for (let depth = 0; node && depth < 32; depth++) {
    const t = node.transform;
    for (let i = 0; i < 8; i++) {
      const c = corners[i]!;
      const r = quatRotate(t.rotation, [c[0] * t.scale[0], c[1] * t.scale[1], c[2] * t.scale[2]]);
      corners[i] = [r[0] + t.position[0], r[1] + t.position[1], r[2] + t.position[2]];
    }
    node = node.parent ? byId[node.parent] : undefined;
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const c of corners)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, c[k]!);
      max[k] = Math.max(max[k]!, c[k]!);
    }
  return [...min, ...max].every(Number.isFinite) ? { min, max } : null;
}

/** The subjects of a world (see the module comment, step 1). */
export function heroItemsOf(state: Pick<WorldState, "entities">): HeroItem[] {
  const byId = state.entities;
  const rootOf = (e: Entity): Entity => {
    let n = e;
    for (let i = 0; i < 32 && n.parent && byId[n.parent]; i++) n = byId[n.parent]!;
    return n;
  };
  const acc = new Map<string, { box: Box; root: Entity }>();
  for (const e of Object.values(byId)) {
    const root = rootOf(e);
    if (hidden(e) || hidden(root) || SKIP.has(e.type) || SKIP.has(root.type)) continue;
    const box = worldBox(e, byId);
    if (!box) continue;
    const a = acc.get(root.id);
    if (!a) acc.set(root.id, { box, root });
    else
      for (let k = 0; k < 3; k++) {
        a.box.min[k] = Math.min(a.box.min[k]!, box.min[k]!);
        a.box.max[k] = Math.max(a.box.max[k]!, box.max[k]!);
      }
  }
  const out: HeroItem[] = [];
  for (const { box, root } of acc.values()) {
    const half: Vec3 = [(box.max[0] - box.min[0]) / 2, (box.max[1] - box.min[1]) / 2, (box.max[2] - box.min[2]) / 2];
    const centre: Vec3 = [box.min[0] + half[0], box.min[1] + half[1], box.min[2] + half[2]];
    const foot = Math.max(half[0], half[2]) * 2;
    const type = root.type === "group" ? "structure" : root.type;
    out.push({ centre, half, type, weight: (TYPE_WEIGHT[type] ?? 1) * Math.pow(Math.min(24, Math.max(0.5, foot)), 0.7) });
  }
  return out;
}

/** Where players spawn: the first spawn entity (rules order first), else null. */
export function spawnOf(state: Pick<WorldState, "entities" | "rules">): Vec3 | null {
  const ids = [...state.rules.spawnPoints, ...Object.keys(state.entities)];
  for (const id of ids) {
    const e = state.entities[id];
    if (e && e.type === "spawn" && e.parent === null) return [e.transform.position[0], e.transform.position[1], e.transform.position[2]];
  }
  return null;
}

const dxz = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const kernel = (d: number, r: number) => Math.max(0, 1 - (d / r) * (d / r));

/** Densest weighted group (see the module comment, step 2). */
export function heroCluster(items: readonly HeroItem[]): { items: HeroItem[]; radius: number; centre: Vec3 } | null {
  if (!items.length) return null;
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const it of items) {
    x0 = Math.min(x0, it.centre[0]);
    x1 = Math.max(x1, it.centre[0]);
    z0 = Math.min(z0, it.centre[2]);
    z1 = Math.max(z1, it.centre[2]);
  }
  const R = Math.min(60, Math.max(18, 0.25 * Math.max(x1 - x0, z1 - z0)));
  let best = items[0]!, bestD = -1;
  for (const a of items) {
    let d = 0;
    for (const b of items) d += b.weight * kernel(dxz(a.centre, b.centre), R);
    if (d > bestD) {
      bestD = d;
      best = a;
    }
  }
  let c: Vec3 = [...best.centre];
  for (let iter = 0; iter < 6; iter++) {
    let sw = 0, sx = 0, sz = 0;
    for (const b of items) {
      const w = b.weight * kernel(dxz(c, b.centre), R);
      sw += w;
      sx += w * b.centre[0];
      sz += w * b.centre[2];
    }
    if (sw <= 0) break;
    c = [sx / sw, c[1], sz / sw];
  }
  const group = items.filter((b) => dxz(c, b.centre) <= R * 1.15);
  return { items: group.length ? group : [best], radius: R, centre: c };
}

interface Frame {
  pos: Vec3;
  f: Vec3;
  r: Vec3;
  u: Vec3;
  tv: number;
  th: number;
}

function frameOf(pos: Vec3, target: Vec3, fovDeg: number, aspect: number): Frame {
  const f = norm([target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]]);
  const r = norm(cross(f, [0, 1, 0]));
  const u = cross(r, f);
  const tv = Math.tan((fovDeg / 2) * DEG);
  return { pos, f, r, u, tv, th: tv * aspect };
}

function inFrame(fr: Frame, p: Vec3, margin = 0.92): boolean {
  const v: Vec3 = [p[0] - fr.pos[0], p[1] - fr.pos[1], p[2] - fr.pos[2]];
  const z = dot(v, fr.f);
  if (z <= 0.1) return false;
  return Math.abs(dot(v, fr.r) / (z * fr.th)) <= margin && Math.abs(dot(v, fr.u) / (z * fr.tv)) <= margin;
}

/** Does the segment a -> b pass through the box (slab test)? */
function segmentHitsBox(a: Vec3, b: Vec3, min: Vec3, max: Vec3): boolean {
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    const d = b[k]! - a[k]!;
    if (Math.abs(d) < 1e-9) {
      if (a[k]! < min[k]! || a[k]! > max[k]!) return false;
      continue;
    }
    let ta = (min[k]! - a[k]!) / d, tb = (max[k]! - a[k]!) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

const angleDiff = (a: number, b: number) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/** The cover camera for a world (see the module comment). */
export function heroPose(input: HeroInput, o: HeroOptions): HeroPose {
  const ground = o.groundAt ?? (() => 0);
  const pitch = o.pitchDeg ?? 27;
  const fill = Math.min(0.95, Math.max(0.4, o.fill ?? 0.78));
  const cluster = heroCluster(input.items);
  let target: Vec3, radius: number, subjects: HeroItem[];
  if (cluster) {
    const R = cluster.radius;
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const it of cluster.items) {
      const h: Vec3 = [Math.min(it.half[0], R), Math.min(it.half[1], R), Math.min(it.half[2], R)];
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, it.centre[k]! - h[k]!);
        max[k] = Math.max(max[k]!, it.centre[k]! + h[k]!);
      }
    }
    // Ground under the group: never aim below it (a box can reach under the terrain).
    const gy = ground((min[0] + max[0]) / 2, (min[2] + max[2]) / 2);
    min[1] = Math.max(min[1], gy - 1);
    max[1] = Math.min(Math.max(max[1], min[1] + 2), min[1] + 2 * R);
    const half: Vec3 = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2];
    const sphereY = min[1] + half[1];
    target = [min[0] + half[0], min[1] + (max[1] - min[1]) * 0.38, min[2] + half[2]];
    radius = Math.max(6, Math.hypot(half[0], half[1], half[2])) + Math.abs(sphereY - target[1]) * 0.5;
    subjects = cluster.items;
  } else {
    const s = input.spawn ?? [0, ground(0, 0), 0];
    target = [s[0], Math.max(s[1], ground(s[0], s[2])) + 1.5, s[2]];
    radius = 14;
    subjects = [];
  }
  const fovDeg = o.fovDeg;
  const distance = framingDistance(radius, fovDeg, o.aspect, 1 / fill);
  const preferred = input.sunAzimuthDeg + 35;
  const offsets = [0, 30, -30, 60, -60, 95, -95, 140, -140, 180];
  const totalW = subjects.reduce((n, it) => n + it.weight, 0) || 1;
  let best: { score: number; pos: Vec3; az: number; inFrame: number; blocked: number } | null = null;
  for (const off of offsets) {
    const az = preferred + off;
    const d = viewDirection(pitch, az);
    let pos: Vec3 = [target[0] + d[0] * distance, target[1] + d[1] * distance, target[2] + d[2] * distance];
    pos = [pos[0], Math.max(pos[1], ground(pos[0], pos[2]) + 3), pos[2]];
    const fr = frameOf(pos, target, fovDeg, o.aspect);
    let seen = 0;
    for (const it of subjects) if (inFrame(fr, it.centre)) seen += it.weight;
    let blocked = 0;
    for (const it of input.items) {
      const min: Vec3 = [it.centre[0] - it.half[0] * 0.85, it.centre[1] - it.half[1] * 0.85, it.centre[2] - it.half[2] * 0.85];
      const max: Vec3 = [it.centre[0] + it.half[0] * 0.85, it.centre[1] + it.half[1] * 0.85, it.centre[2] + it.half[2] * 0.85];
      const holdsTarget = target.every((v, k) => v >= min[k]! - 0.5 && v <= max[k]! + 0.5);
      // An occluder hides the subject by its size on screen, not by how interesting it is.
      if (!holdsTarget && segmentHitsBox(pos, target, min, max)) blocked += Math.min(1, Math.max(it.half[0], it.half[1], it.half[2]) / (radius * 0.25));
    }
    let terrain = 0;
    for (let i = 1; i < 12; i++) {
      const t = i / 12;
      const p: Vec3 = [pos[0] + (target[0] - pos[0]) * t, pos[1] + (target[1] - pos[1]) * t, pos[2] + (target[2] - pos[2]) * t];
      if (ground(p[0], p[2]) > p[1] - 0.5) terrain++;
    }
    const score = (2 * seen) / totalW - 1.5 * blocked - terrain * 0.6 - (angleDiff(az, preferred) / 180) * 0.6;
    if (!best || score > best.score + 1e-9) best = { score, pos, az, inFrame: seen / totalW, blocked };
  }
  let pos = best!.pos;
  // Never inside a thing: step back along the view line (then re-lift above the ground).
  for (let tries = 0; tries < 6; tries++) {
    const inside = input.items.some((it) => pos.every((v, k) => Math.abs(v - it.centre[k]!) <= it.half[k]! + 1.5));
    if (!inside) break;
    pos = [target[0] + (pos[0] - target[0]) * 1.15, target[1] + (pos[1] - target[1]) * 1.15, target[2] + (pos[2] - target[2]) * 1.15];
    pos = [pos[0], Math.max(pos[1], ground(pos[0], pos[2]) + 3), pos[2]];
  }
  return {
    position: pos,
    target,
    fovDeg,
    distance: Math.hypot(pos[0] - target[0], pos[1] - target[1], pos[2] - target[2]),
    radius,
    azimuthDeg: ((best!.az % 360) + 360) % 360,
    why: { subject: cluster ? "cluster" : "spawn", items: input.items.length, clusterItems: subjects.length, inFrame: best!.inFrame, blocked: best!.blocked },
  };
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
