/**
 * What the local player can use right now (spec 6.7 interaction prompt): interactables come from
 * the behaviours attached in the document; the target is the nearest one in reach and roughly in
 * front of you. The server validates every interaction again (reach, line of sight, cooldowns);
 * this only decides what to offer.
 */
import type { Entity, WorldState } from "@buildparty/protocol";
import { worldBounds } from "@buildparty/protocol";
import { vehicleVerb } from "@buildparty/simulation";
import type { Vec3 } from "../engine/sources";

export type InteractAction = "use" | "mount" | "dismount" | "collect" | "talk" | "open";

export type InteractKind = "mount" | "vehicle" | "chest" | "drawbridge" | "crop" | "ride" | "interact" | "lake";

export interface Interactable {
  id: string;
  kind: InteractKind;
  name: string;
  /** `interact` verb (talk, read, open, pull, ring, trade...). */
  verb: string;
  /** Mount flies (dragon). */
  flies: boolean;
  params: Record<string, unknown>;
  /** World-space bounds of the entity and its parts (document pose). */
  bounds: { min: Vec3; max: Vec3 } | null;
}

const KINDS: Record<string, InteractKind> = { mount: "mount", vehicle: "vehicle", chest: "chest", drawbridge: "drawbridge", crop: "crop", ride: "ride", interact: "interact", frozenLake: "lake" };

/** Verbs whose `interact` behaviour is a trigger (bounce pads), not something you press E on. */
const PASSIVE_VERBS = new Set(["bounce"]);

export function interactablesOf(state: WorldState): Interactable[] {
  const out: Interactable[] = [];
  for (const e of Object.values(state.entities)) {
    for (const b of e.behaviours) {
      if (b.enabled === false) continue;
      const kind = KINDS[b.key];
      if (!kind) continue;
      const params = (b.params ?? {}) as Record<string, unknown>;
      const verb = typeof params["verb"] === "string" ? (params["verb"] as string) : "use";
      if (kind === "interact" && PASSIVE_VERBS.has(verb)) continue;
      let bounds: Interactable["bounds"] = null;
      try {
        const wb = worldBounds(state, e.id);
        bounds = { min: [...wb.min] as Vec3, max: [...wb.max] as Vec3 };
      } catch {
        bounds = null;
      }
      out.push({ id: e.id, kind, name: e.name || "thing", verb, flies: kind === "mount" && (params["fly"] === true || e.tags.includes("flying")), params, bounds });
      break;
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

function the(name: string): string {
  const n = name.trim();
  if (!n) return "it";
  // Proper names (two capitalised words, "Old Tom") keep their case; things get "the".
  if (/^[A-Z][a-z]+ [A-Z]/.test(n)) return n;
  return `the ${n.toLowerCase()}`;
}

export interface PromptState {
  /** Session ids -> display names, for "Priya is riding". */
  riderName: string | null;
  /** Drawbridge lowered (walkable). */
  bridgeOpen: boolean;
  /** Crop growth stage and stage count. */
  cropStage: number;
  /** I am riding this one. */
  ridingThis: boolean;
}

export interface Prompt {
  text: string;
  action: InteractAction;
  disabled: boolean;
}

/** The prompt shown for a target ("Ride the dragon", "Priya is riding"). */
export function promptFor(it: Interactable, s: PromptState): Prompt {
  if (s.ridingThis) return { text: it.kind === "ride" ? "Get off the ride" : it.kind === "vehicle" && vehicleVerb(typeof it.params["kind"] === "string" ? (it.params["kind"] as string) : null) === "drive" ? "Get out" : "Get off", action: "dismount", disabled: false };
  switch (it.kind) {
    case "mount":
      if (s.riderName) return { text: `${s.riderName} is riding`, action: "mount", disabled: true };
      return { text: `Ride ${the(it.name)}`, action: "mount", disabled: false };
    case "vehicle": {
      // Wording by vehicle kind: drive the tractor, ride the motorbike, sail the boat, fly the plane.
      const verb = vehicleVerb(typeof it.params["kind"] === "string" ? (it.params["kind"] as string) : null);
      const doing = { drive: "driving", ride: "riding", sail: "sailing", fly: "flying" }[verb];
      if (s.riderName) return { text: `${s.riderName} is ${doing}`, action: "mount", disabled: true };
      return { text: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${the(it.name)}`, action: "mount", disabled: false };
    }
    case "ride":
      return { text: `Board ${the(it.name)}`, action: "mount", disabled: false };
    case "chest":
      return { text: "Open the chest", action: "open", disabled: false };
    case "drawbridge":
      return { text: s.bridgeOpen ? "Raise the drawbridge" : "Lower the drawbridge", action: "use", disabled: false };
    case "crop": {
      const crop = typeof it.params["crop"] === "string" ? (it.params["crop"] as string) : "crop";
      const stages = typeof it.params["stages"] === "number" ? (it.params["stages"] as number) : 4;
      const many = crop.endsWith("s") ? crop : `${crop}s`;
      if (s.cropStage <= 0) return { text: `Plant ${many}`, action: "use", disabled: false };
      if (s.cropStage >= stages - 1) return { text: `Harvest the ${many}`, action: "use", disabled: false };
      return { text: `Check the ${many}`, action: "use", disabled: false };
    }
    case "lake":
      return { text: "Thaw the lake", action: "use", disabled: false };
    case "interact":
    default: {
      const v = it.verb;
      if (v === "talk") return { text: `Talk to ${the(it.name)}`, action: "talk", disabled: false };
      if (v === "trade") return { text: `Trade with ${the(it.name)}`, action: "talk", disabled: false };
      if (v === "open") return { text: `Open ${the(it.name)}`, action: "open", disabled: false };
      if (v === "use") return { text: `Use ${the(it.name)}`, action: "use", disabled: false };
      const verb = v.charAt(0).toUpperCase() + v.slice(1);
      return { text: v.includes(" ") ? verb : `${verb} ${the(it.name)}`, action: "use", disabled: false };
    }
  }
}

/** Distance from a point to an AABB (0 inside). */
export function distToBox(p: Vec3, b: { min: Vec3; max: Vec3 }): number {
  const dx = Math.max(b.min[0] - p[0], 0, p[0] - b.max[0]);
  const dy = Math.max(b.min[1] - p[1], 0, p[1] - b.max[1]);
  const dz = Math.max(b.min[2] - p[2], 0, p[2] - b.max[2]);
  return Math.hypot(dx, dy, dz);
}

/** Reach the client offers (the server allows 4 m from the eye with line of sight). */
export const OFFER_REACH = 2.6;
/** Half-angle in front of the player that counts as "facing" (spec: 35 deg, a little looser for big things). */
export const FACING_DEG = 60;

export interface Candidate {
  it: Interactable;
  distance: number;
}

/**
 * Best target: the nearest interactable within reach of the body (chest height probe), preferring
 * the one you face. `box(id)` gives live bounds (moving mounts); `skip(id)` hides claimed things.
 */
export function pickTarget(
  list: readonly Interactable[],
  feet: Vec3,
  yawDeg: number,
  box: (it: Interactable) => { min: Vec3; max: Vec3 } | null,
  skip: (id: string) => boolean,
  /** Distance the server's reach check would measure (closest point of the entity's own live box); defaults to the AABB. */
  reach?: (it: Interactable, probe: Vec3) => number | null,
): Candidate | null {
  const probe: Vec3 = [feet[0], feet[1] + 0.9, feet[2]];
  const fy = (yawDeg * Math.PI) / 180;
  const fwd = [Math.sin(fy), Math.cos(fy)];
  let best: Candidate | null = null;
  let bestScore = Infinity;
  for (const it of list) {
    if (skip(it.id)) continue;
    const b = box(it);
    if (!b) continue;
    const d = reach?.(it, probe) ?? distToBox(probe, b);
    if (d > OFFER_REACH) continue;
    const cx = (b.min[0] + b.max[0]) / 2 - feet[0];
    const cz = (b.min[2] + b.max[2]) / 2 - feet[2];
    const len = Math.hypot(cx, cz);
    const ang = len < 0.5 || d < 0.6 ? 0 : (Math.acos(Math.max(-1, Math.min(1, (cx * fwd[0]! + cz * fwd[1]!) / len))) * 180) / Math.PI;
    if (ang > FACING_DEG && d > 1.2) continue;
    const score = d + ang / 90;
    if (score < bestScore) {
      bestScore = score;
      best = { it, distance: d };
    }
  }
  return best;
}

/** Ids of an entity and every descendant. */
export function subtreeOf(state: WorldState, rootId: string): string[] {
  const kids = new Map<string, string[]>();
  for (const e of Object.values(state.entities) as Entity[]) {
    if (e.parent === null) continue;
    const l = kids.get(e.parent);
    if (l) l.push(e.id);
    else kids.set(e.parent, [e.id]);
  }
  const out: string[] = [];
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop() as string;
    if (!state.entities[id]) continue;
    out.push(id);
    for (const k of kids.get(id) ?? []) stack.push(k);
  }
  return out.sort();
}
