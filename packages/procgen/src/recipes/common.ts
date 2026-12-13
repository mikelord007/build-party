/** Shared helpers for recipes: ids, behaviour hooks, collision shorthands, tags. */
import type { BehaviourInstance, Collision, Params } from "@buildparty/protocol";
import { hashString } from "@buildparty/simulation";
import { contentHashOfJsonSync } from "../util/sha256.js";
import type { V3 } from "../mesh/types.js";

/**
 * Stable child id: `<rootId>-<partKey>`. When that exceeds the protocol's 64 characters the root id
 * is shortened and a 6-hex hash of the full root id keeps it unique. Deterministic.
 */
export function childId(rootId: string, partKey: string): string {
  const s = `${rootId}-${partKey}`;
  if (s.length <= 64) return s;
  const h = (hashString(rootId) >>> 0).toString(16).padStart(8, "0").slice(0, 6);
  const keep = Math.max(1, 64 - partKey.length - 8);
  return `${rootId.slice(0, keep)}-${h}-${partKey}`.slice(0, 64);
}

/**
 * Built-in behaviour hooks. Each is referenced by the content hash of a tiny descriptor document
 * (`{ schemaVersion: 1, kind: "behaviour", builtin: <name> }`) so entities satisfy the protocol's
 * `BehaviourInstance.ref`; the game runtime maps these hashes to its built-in implementations.
 */
export const BUILTIN_BEHAVIOURS = [
  "drawbridge",
  "hinge",
  "spin",
  "swing",
  "mover",
  "bob",
  "checkpoint",
  "startGrid",
  "respawn",
  "spawnPoint",
  "pickup",
  "chest",
  "mount",
  "vehicle",
  "crop",
  "ride",
  "light",
  "interact",
] as const;
export type BuiltinBehaviour = (typeof BUILTIN_BEHAVIOURS)[number];

export function builtinBehaviourDoc(name: BuiltinBehaviour): { schemaVersion: 1; kind: "behaviour"; builtin: BuiltinBehaviour } {
  return { schemaVersion: 1, kind: "behaviour", builtin: name };
}

const refCache = new Map<string, `sha256:${string}`>();
export function builtinBehaviourRef(name: BuiltinBehaviour): `sha256:${string}` {
  let r = refCache.get(name);
  if (!r) {
    r = contentHashOfJsonSync(builtinBehaviourDoc(name));
    refCache.set(name, r);
  }
  return r;
}

export function behaviour(name: BuiltinBehaviour, params: Params = {}, key: string = name): BehaviourInstance {
  return { key, ref: builtinBehaviourRef(name), params, enabled: true };
}

export const NO_COLLISION: Collision = { shape: { kind: "none" }, mode: "solid", friction: 0.6 };

export function boxCollision(halfExtents?: V3, centre?: V3, mode: Collision["mode"] = "solid"): Collision {
  return { shape: { kind: "box", ...(halfExtents ? { halfExtents } : {}), ...(centre ? { centre } : {}) }, mode, friction: 0.6 };
}
export function cylinderCollision(radius: number, height: number, centre?: V3, mode: Collision["mode"] = "solid"): Collision {
  return { shape: { kind: "cylinder", radius, height, ...(centre ? { centre } : {}) }, mode, friction: 0.6 };
}
export function sphereCollision(radius: number, centre?: V3, mode: Collision["mode"] = "solid"): Collision {
  return { shape: { kind: "sphere", radius, ...(centre ? { centre } : {}) }, mode, friction: 0.6 };
}
export function capsuleCollision(radius: number, height: number, centre?: V3): Collision {
  return { shape: { kind: "capsule", radius, height, ...(centre ? { centre } : {}) }, mode: "solid", friction: 0.6 };
}

/** Coerce free text to a protocol tag (NameKey). */
export function tag(s: string): string {
  let t = s.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[^A-Za-z]+/, "");
  if (!t) t = "x";
  return t.slice(0, 32);
}

export function round3(v: V3): V3 {
  return v.map((x) => {
    const r = Math.round(x * 1e5) / 1e5;
    return Object.is(r, -0) ? 0 : r;
  }) as V3;
}
