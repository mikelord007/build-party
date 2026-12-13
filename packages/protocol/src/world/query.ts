import type { Entity, EntityType } from "../entity.js";
import {
  type AABBLike,
  type QuatTuple,
  type TransformLike,
  type Vec3Tuple,
  QUAT_IDENTITY,
  TRANSFORM_IDENTITY,
  aabbCorners,
  aabbDistanceSq,
  aabbIntersects,
  aabbOfPoints,
  composeTransforms,
  quatMultiply,
  quatNormalize,
  transformPoint,
} from "../math.js";
import type { AABB, Vec3 } from "../primitives.js";
import { type WorldState, getEntity } from "./state.js";

type EntityMap = WorldState["entities"];

const childIndexCache = new WeakMap<EntityMap, ReadonlyMap<string | null, readonly string[]>>();

/** parent id (or null for roots) -> child ids sorted by id. Cached per (immutable) entities map. */
export function childIndex(state: WorldState): ReadonlyMap<string | null, readonly string[]> {
  const cached = childIndexCache.get(state.entities);
  if (cached) return cached;
  const index = new Map<string | null, string[]>();
  for (const id of Object.keys(state.entities).sort()) {
    const e = state.entities[id] as Entity;
    const list = index.get(e.parent);
    if (list) list.push(id);
    else index.set(e.parent, [id]);
  }
  childIndexCache.set(state.entities, index);
  return index;
}

export function childrenOf(state: WorldState, id: string | null): readonly string[] {
  return childIndex(state).get(id) ?? [];
}

/** All descendants, depth-first pre-order (parents before children). Excludes `id`. */
export function descendantsOf(state: WorldState, id: string): string[] {
  const out: string[] = [];
  const index = childIndex(state);
  const visit = (pid: string): void => {
    for (const c of index.get(pid) ?? []) {
      out.push(c);
      visit(c);
    }
  };
  visit(id);
  return out;
}

/** Ancestor ids from the parent up to the root. Stops (without throwing) on missing parents or cycles. */
export function ancestorsOf(state: WorldState, id: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([id]);
  let cur = getEntity(state, id)?.parent ?? null;
  while (cur !== null && !seen.has(cur)) {
    out.push(cur);
    seen.add(cur);
    cur = getEntity(state, cur)?.parent ?? null;
  }
  return out;
}

function chain(state: WorldState, id: string): Entity[] {
  const e = getEntity(state, id);
  if (!e) throw new Error(`unknown entity ${id}`);
  return [e, ...ancestorsOf(state, id).map((a) => getEntity(state, a)).filter((x): x is Entity => x !== undefined)];
}

/**
 * World TRS of an entity (parent chain composed). Rotation and position are exact; scale is the
 * lossy component-wise product (see `composeTransforms`).
 */
export function worldTransform(state: WorldState, id: string): TransformLike {
  const c = chain(state, id);
  let t: TransformLike = TRANSFORM_IDENTITY;
  for (let i = c.length - 1; i >= 0; i--) t = composeTransforms(t, (c[i] as Entity).transform);
  return t;
}

/** World rotation of an entity (exact). */
export function worldRotation(state: WorldState, id: string): QuatTuple {
  const c = chain(state, id);
  let q: QuatTuple = QUAT_IDENTITY;
  for (let i = c.length - 1; i >= 0; i--) q = quatNormalize(quatMultiply(q, (c[i] as Entity).transform.rotation));
  return q;
}

/** Exact local-space point -> world space through the full TRS chain. */
export function localToWorldPoint(state: WorldState, id: string, p: Vec3Tuple): [number, number, number] {
  let out: [number, number, number] = [p[0], p[1], p[2]];
  for (const e of chain(state, id)) out = transformPoint(e.transform, out);
  return out;
}

/** World-space AABB enclosing the entity's local `bounds` (exact corners through the chain). */
export function worldBounds(state: WorldState, id: string): { min: [number, number, number]; max: [number, number, number] } {
  const e = getEntity(state, id);
  if (!e) throw new Error(`unknown entity ${id}`);
  const c = chain(state, id);
  return aabbOfPoints(
    aabbCorners(e.bounds).map((corner) => {
      let p: [number, number, number] = corner;
      for (const x of c) p = transformPoint(x.transform, p);
      return p;
    }),
  );
}

export interface ResolvedAnchor {
  position: [number, number, number];
  rotation: QuatTuple;
}

/** Named anchor of an entity in world space; null if the entity or anchor does not exist. */
export function resolveAnchor(state: WorldState, id: string, anchor: string): ResolvedAnchor | null {
  const e = getEntity(state, id);
  const a = e && Object.prototype.hasOwnProperty.call(e.anchors, anchor) ? e.anchors[anchor] : undefined;
  if (!e || !a) return null;
  const rot = worldRotation(state, id);
  return {
    position: localToWorldPoint(state, id, a.position),
    rotation: a.rotation ? quatNormalize(quatMultiply(rot, a.rotation)) : rot,
  };
}

/** Entities whose world bounds come within `radius` of `centre`, sorted by distance then id. */
export function entitiesWithinRadius(state: WorldState, centre: Vec3, radius: number): string[] {
  const hits: { id: string; d: number }[] = [];
  for (const id of Object.keys(state.entities)) {
    const d = aabbDistanceSq(worldBounds(state, id), centre);
    if (d <= radius * radius) hits.push({ id, d });
  }
  hits.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.map((h) => h.id);
}

/** Entities whose world bounds intersect `box`, sorted by id. */
export function entitiesInAABB(state: WorldState, box: AABB | AABBLike): string[] {
  return Object.keys(state.entities)
    .filter((id) => aabbIntersects(worldBounds(state, id), box))
    .sort();
}

/** Case-insensitive name match: exact matches first, then substring matches; each group sorted by id. */
export function findByName(state: WorldState, name: string): string[] {
  const q = name.trim().toLowerCase();
  const exact: string[] = [];
  const partial: string[] = [];
  for (const id of Object.keys(state.entities).sort()) {
    const n = (state.entities[id] as Entity).name.toLowerCase();
    if (n === q) exact.push(id);
    else if (q.length > 0 && n.includes(q)) partial.push(id);
  }
  return [...exact, ...partial];
}

export function findByTag(state: WorldState, tag: string): string[] {
  return Object.keys(state.entities)
    .filter((id) => (state.entities[id] as Entity).tags.includes(tag))
    .sort();
}

export function findByType(state: WorldState, type: EntityType): string[] {
  return Object.keys(state.entities)
    .filter((id) => (state.entities[id] as Entity).type === type)
    .sort();
}
