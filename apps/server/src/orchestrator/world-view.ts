/**
 * Read-only spatial view of one world revision for the agent: terrain heights from the same
 * generator + edit list the room uses, landmarks, and resolution of place / target references
 * ("hit", "tag:castle#entrance", "selected:left", ...) to concrete positions and entity ids.
 */
import {
  type Entity,
  type SelectionContext,
  type WorldState,
  canonicalJson,
  entitiesWithinRadius,
  findByTag,
  getEntity,
  resolveAnchor,
  worldBounds,
  worldTransform,
} from "@buildparty/protocol";
import { type GeneratedTerrain, avatarsInBox, buildTerrain, clearOfAvatars, heightAt, relativePosition, slopeAt } from "@buildparty/simulation";
import { ToolError } from "../ai/provider.js";
import type { Placement } from "./plan.js";

type V3 = [number, number, number];

const terrainCache = new Map<string, GeneratedTerrain>();

function terrainFor(state: WorldState): GeneratedTerrain {
  const edits = state.terrain.edits;
  const key = `${canonicalJson(state.terrain.descriptor)}|${edits.length}|${edits.at(-1)?.editId ?? ""}`;
  let t = terrainCache.get(key);
  if (!t) {
    t = buildTerrain(state.terrain.descriptor, edits);
    if (terrainCache.size > 16) terrainCache.delete(terrainCache.keys().next().value as string);
    terrainCache.set(key, t);
  }
  return t;
}

/** Output of an earlier step that later steps can reference (`step:<id>`). */
export interface StepAnchorInfo {
  position: V3;
  yawDeg: number | null;
  rootIds: string[];
  anchors: Record<string, V3>;
  bounds: { min: V3; max: V3 } | null;
}

export interface ResolvedPlace {
  position: V3;
  /** Facing of the referenced anchor (deg), when known. */
  yawDeg: number | null;
  entityId: string | null;
  label: string;
}

function yawFromQuat(q: readonly number[]): number {
  const [x, y, z, w] = q as [number, number, number, number];
  // Rotate local +Z by q and measure the XZ heading (0 = +Z, 90 = +X).
  const fx = 2 * (x * z + w * y);
  const fz = 1 - 2 * (x * x + y * y);
  return (Math.atan2(fx, fz) * 180) / Math.PI;
}

/** Synonyms tried after the exact anchor name. */
const ANCHOR_ALIASES: Record<string, string[]> = {
  gate: ["entrance", "door"],
  door: ["entrance", "gate"],
  doorway: ["entrance", "door"],
  entry: ["entrance"],
  front: ["entrance"],
  entrance: ["gate", "door"],
};

/** Gap kept between a new build's footprint and any avatar (m). */
export const AVATAR_CLEARANCE_M = 2;
/** Distance between the requesting player and the near edge of a build placed at `player` (m). */
export const PLAYER_FRONT_GAP_M = 6;

export class WorldView {
  readonly terrain: GeneratedTerrain;
  /** Every known avatar position: the requesting player, other avatars in the selection, plus `extraAvatars`. */
  readonly avatars: readonly V3[];

  constructor(
    readonly state: WorldState,
    readonly selection: Readonly<SelectionContext> | null,
    private readonly steps: ReadonlyMap<string, StepAnchorInfo> = new Map(),
    private readonly extraAvatars: readonly (readonly number[])[] = [],
  ) {
    this.terrain = terrainFor(state);
    const all: V3[] = [];
    const push = (p: readonly number[] | undefined | null) => {
      if (!p || p.length < 3 || !p.every(Number.isFinite)) return;
      if (all.some((q) => Math.abs(q[0] - p[0]!) < 0.05 && Math.abs(q[2] - p[2]!) < 0.05)) return;
      all.push([p[0]!, p[1]!, p[2]!]);
    };
    push(selection?.player?.position);
    for (const a of selection?.otherAvatars ?? []) push(a.position);
    for (const a of extraAvatars) push(a);
    this.avatars = all;
  }

  withSteps(steps: ReadonlyMap<string, StepAnchorInfo>): WorldView {
    return new WorldView(this.state, this.selection, steps, this.extraAvatars);
  }

  /** Same selection and step outputs over another state (e.g. the job's provisional state). */
  withState(state: WorldState): WorldView {
    return new WorldView(state, this.selection, this.steps, this.extraAvatars);
  }

  /** Avatar positions on the ground plane `[x, z]`. */
  avatarsXZ(): Array<[number, number]> {
    return this.avatars.map((a) => [a[0], a[2]]);
  }

  /** Avatars standing inside `box` (grown by the avatar clearance on X / Z). */
  avatarsIn(box: { min: readonly number[]; max: readonly number[] }, clearance = AVATAR_CLEARANCE_M): Array<[number, number]> {
    return avatarsInBox({ min: [box.min[0]!, box.min[1]!, box.min[2]!], max: [box.max[0]!, box.max[1]!, box.max[2]!] }, this.avatarsXZ(), clearance) as Array<[number, number]>;
  }

  /** Facing of the requesting player (deg, 0 = +Z), else the camera's. */
  playerYaw(): number {
    return this.selection?.player?.facingYawDeg ?? this.cameraYaw();
  }

  private insideIsland(x: number, z: number, margin = 2): boolean {
    const half = this.terrain.heightfield.size / 2 - margin;
    return Math.abs(x) <= half && Math.abs(z) <= half;
  }

  /**
   * Move a footprint (disc of `radius` around `centre`) until it is clear of every avatar, pushing
   * along `direction` first (default: away from the nearest avatar). Returns the input when it is
   * already clear; throws `noClearSpot` when nothing on the island works.
   */
  clearOfAvatars(centre: readonly [number, number], radius: number, direction: readonly [number, number] | null = null): [number, number] {
    if (this.avatars.length === 0) return [centre[0], centre[1]];
    const p = clearOfAvatars({ centre, radius, avatars: this.avatarsXZ(), clearance: AVATAR_CLEARANCE_M, direction, accept: (q) => this.insideIsland(q[0], q[1]) });
    if (!p) throw new ToolError("noClearSpot", `no spot near (${centre[0].toFixed(1)}, ${centre[1].toFixed(1)}) keeps a ${Math.round(radius)} m footprint clear of the players`, { hint: "pick an open spot away from the players" });
    return [p[0], p[1]];
  }

  /**
   * XZ offset that moves a build (its solid `boxes`) clear of every avatar: (0,0) when no avatar is
   * inside any box; otherwise the footprint disc around the boxes' union is pushed clear.
   */
  avatarShiftFor(boxes: ReadonlyArray<{ min: readonly number[]; max: readonly number[] }>, direction: readonly [number, number] | null = null): [number, number] {
    if (!boxes.some((b) => this.avatarsIn(b).length > 0)) return [0, 0];
    const box = aabbUnion(boxes.map((b) => ({ min: [b.min[0]!, b.min[1]!, b.min[2]!] as V3, max: [b.max[0]!, b.max[1]!, b.max[2]!] as V3 })))!;
    const cx = (box.min[0]! + box.max[0]!) / 2;
    const cz = (box.min[2]! + box.max[2]!) / 2;
    const radius = Math.hypot(box.max[0]! - box.min[0]!, box.max[2]! - box.min[2]!) / 2;
    const p = this.clearOfAvatars([cx, cz], radius, direction ?? this.awayFromPlayer([cx, cz]));
    return [p[0] - cx, p[1] - cz];
  }

  /** Direction from the requesting player to `p` on XZ (their facing when they stand on it). */
  awayFromPlayer(p: readonly [number, number]): [number, number] {
    const pl = this.selection?.player?.position;
    if (pl) {
      const dx = p[0] - pl[0];
      const dz = p[1] - pl[2];
      if (dx * dx + dz * dz > 0.25) return [dx, dz];
    }
    const r = (this.playerYaw() * Math.PI) / 180;
    return [Math.sin(r), Math.cos(r)];
  }

  groundY(x: number, z: number): number {
    return heightAt(this.terrain.heightfield, x, z);
  }

  slopeDeg(x: number, z: number): number {
    return slopeAt(this.terrain.heightfield, x, z);
  }

  /** Visible entities (pending ghosts excluded only when asked). */
  entities(): Entity[] {
    return Object.values(this.state.entities);
  }

  entityCentre(id: string): V3 {
    const b = worldBounds(this.state, id);
    return [(b.min[0] + b.max[0]) / 2, b.min[1], (b.min[2] + b.max[2]) / 2];
  }

  landmark(name: string): V3 | null {
    const l = this.terrain.landmarks;
    const m = /^(forest|beach)(\d+)$/.exec(name);
    if (m) {
      const arr = m[1] === "forest" ? l.forestSites : l.beach;
      const p = arr[Number(m[2])];
      return p ? [p[0], p[1], p[2]] : null;
    }
    const v = (l as unknown as Record<string, unknown>)[name];
    if (Array.isArray(v) && v.length === 3) return [v[0], v[1], v[2]] as V3;
    return null;
  }

  /** First world entity with `tag` (roots first, then by id). */
  findTagged(tag: string): string | null {
    const ids = findByTag(this.state, tag).filter((id) => this.state.entities[id]?.pending !== true);
    if (ids.length === 0) return null;
    ids.sort((a, b) => Number(this.state.entities[a]!.parent !== null) - Number(this.state.entities[b]!.parent !== null) || a.localeCompare(b));
    return ids[0]!;
  }

  private anchorOf(id: string, anchor: string | undefined, label: string): ResolvedPlace {
    if (!getEntity(this.state, id)) throw new ToolError("entityNotFound", `${label}: entity ${id} does not exist`, { hint: "use findEntities to look up ids" });
    if (anchor) {
      // Search the entity and its descendants for the named anchor.
      const order = [id, ...Object.values(this.state.entities).filter((e) => e.parent === id).map((e) => e.id)];
      // Common words for the same anchor (models and players say "gate" or "door" for the entrance).
      const names = [anchor, ...(ANCHOR_ALIASES[anchor.toLowerCase()] ?? [])];
      for (const name of names) {
        for (const cand of order) {
          const a = resolveAnchor(this.state, cand, name);
          if (a) return { position: [a.position[0], a.position[1], a.position[2]], yawDeg: yawFromQuat(a.rotation), entityId: id, label };
        }
      }
      const available = [...new Set(order.flatMap((c) => Object.keys(this.state.entities[c]?.anchors ?? {})))];
      throw new ToolError("anchorNotFound", `${label}: entity ${id} has no anchor '${anchor}'`, { hint: `anchors: ${available.join(", ") || "none"}` });
    }
    const t = worldTransform(this.state, id);
    return { position: this.entityCentre(id), yawDeg: yawFromQuat(t.rotation), entityId: id, label };
  }

  /** Resolve a place reference to a world position. Throws ToolError with a typed code. */
  resolvePlace(ref: string): ResolvedPlace {
    const sel = this.selection;
    const [head, anchor] = ref.split("#", 2) as [string, string | undefined];
    if (head === "hit") {
      const p = sel?.hit?.point ?? sel?.markedGround;
      if (!p) throw new ToolError("noHitPoint", "the player was not pointing at anything when they asked", { hint: "use selection, player or a landmark" });
      return { position: [p[0], p[1], p[2]], yawDeg: null, entityId: sel?.hit?.entityId ?? null, label: "the point you aimed at" };
    }
    if (head === "selection") {
      const ids = (sel?.selected ?? []).map((s) => s.id).filter((id) => this.state.entities[id]);
      if (ids.length === 0) {
        if (sel?.hit) return this.resolvePlace("hit");
        throw new ToolError("noSelection", "nothing is selected");
      }
      if (ids.length === 1) return { ...this.anchorOf(ids[0]!, anchor, "selection"), label: "the selection" };
      const cs = ids.map((id) => this.entityCentre(id));
      const c: V3 = [cs.reduce((s, p) => s + p[0], 0) / cs.length, 0, cs.reduce((s, p) => s + p[2], 0) / cs.length];
      c[1] = this.groundY(c[0], c[2]);
      return { position: c, yawDeg: null, entityId: null, label: "the selection" };
    }
    if (head === "player") {
      const p = sel?.player?.position ?? sel?.camera.position;
      if (!p) throw new ToolError("noPlayer", "player position unknown");
      return { position: [p[0], this.groundY(p[0], p[2]), p[2]], yawDeg: sel?.player?.facingYawDeg ?? null, entityId: null, label: "you" };
    }
    if (head.startsWith("landmark:")) {
      const name = head.slice(9);
      const p = this.landmark(name);
      if (!p) throw new ToolError("landmarkNotFound", `no landmark '${name}' on this terrain`, { hint: "hilltop, lakeCentre, villageSite, spawn, forest0.., beach0.." });
      return { position: p, yawDeg: null, entityId: null, label: name };
    }
    if (head.startsWith("entity:")) return this.anchorOf(head.slice(7), anchor, head);
    if (head.startsWith("tag:")) {
      const tag = head.slice(4);
      const id = this.findTagged(tag);
      if (!id) throw new ToolError("tagNotFound", `no entity tagged '${tag}' exists yet`, { retryable: true, hint: "if another job is building it, set waitFor to the tag" });
      return this.anchorOf(id, anchor, `the ${tag}`);
    }
    if (head.startsWith("step:")) {
      const s = this.steps.get(head.slice(5));
      if (!s) throw new ToolError("stepNotReady", `step ${head.slice(5)} has no output yet`, { hint: "add it to dependsOn" });
      if (anchor) {
        const a = s.anchors[anchor] ?? (ANCHOR_ALIASES[anchor.toLowerCase()] ?? []).map((n) => s.anchors[n]).find((x) => x);
        if (!a) throw new ToolError("anchorNotFound", `step ${head.slice(5)} has no anchor '${anchor}'`, { hint: `anchors: ${Object.keys(s.anchors).join(", ") || "none"}` });
        return { position: a, yawDeg: s.yawDeg, entityId: s.rootIds[0] ?? null, label: head };
      }
      return { position: s.position, yawDeg: s.yawDeg, entityId: s.rootIds[0] ?? null, label: head };
    }
    const xz = /^xz:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(head);
    if (xz) {
      const x = Number(xz[1]);
      const z = Number(xz[2]);
      return { position: [x, this.groundY(x, z), z], yawDeg: null, entityId: null, label: `(${x}, ${z})` };
    }
    throw new ToolError("badPlaceRef", `unknown place reference '${ref}'`, { hint: "hit, selection, player, landmark:<name>, entity:<id>[#anchor], tag:<tag>[#anchor], step:<id>[#anchor], xz:<x>,<z>" });
  }

  /**
   * Resolve a placement to a ground position + yaw (relation/distance in the viewer frame).
   *
   * With `footprintRadius` (a new build), the result never lands on an avatar: `at: "player"`
   * without a relation means in front of the player (half the footprint + {@link PLAYER_FRONT_GAP_M}
   * along their facing), and any position whose footprint would cover an avatar is pushed clear.
   */
  resolvePlacement(p: Placement, o: { footprintRadius?: number } = {}): { position: V3; yawDeg: number | null; faceToward: [number, number] | null; label: string; movedForAvatars: boolean } {
    const base = this.resolvePlace(p.at);
    let pos = base.position;
    const head = p.at.split("#", 1)[0];
    const radius = o.footprintRadius;
    if (radius !== undefined && head === "player" && !p.relation) {
      const r = (this.playerYaw() * Math.PI) / 180;
      const d = radius + PLAYER_FRONT_GAP_M;
      pos = [pos[0] + Math.sin(r) * d, pos[1], pos[2] + Math.cos(r) * d];
    } else if (p.relation && p.relation !== "near") {
      const viewer = this.selection?.player?.position ?? this.selection?.camera.position;
      const r = relativePosition({
        relation: p.relation,
        target: base.position,
        distance: p.distance ?? 12,
        ...(viewer ? { viewer: { position: [viewer[0], viewer[1], viewer[2]], ...(this.selection?.player ? { yawDeg: this.selection.player.facingYawDeg } : {}) } } : {}),
        terrain: this.terrain.heightfield,
      });
      pos = [r[0], r[1], r[2]];
    } else if (p.relation === "near" && p.distance) {
      pos = [base.position[0] + p.distance, 0, base.position[2]];
    }
    const hf = this.terrain.heightfield;
    const half = hf.size / 2 - 2;
    if (Math.abs(pos[0]) > half || Math.abs(pos[2]) > half) throw new ToolError("outsideTerrain", `position (${pos[0].toFixed(1)}, ${pos[2].toFixed(1)}) is outside the island`);
    let moved = false;
    if (radius !== undefined && this.avatars.length) {
      const c = this.clearOfAvatars([pos[0], pos[2]], radius, this.awayFromPlayer([pos[0], pos[2]]));
      moved = c[0] !== pos[0] || c[1] !== pos[2];
      pos = [c[0], pos[1], c[1]];
    }
    pos = [pos[0], this.groundY(pos[0], pos[2]), pos[2]];
    let face: [number, number] | null = null;
    if (p.faceToward) {
      const f = this.resolvePlace(p.faceToward).position;
      // Facing "the player" from on top of them is meaningless; keep the requested yaw instead.
      if (Math.hypot(f[0] - pos[0], f[2] - pos[2]) > 0.5) face = [f[0], f[2]];
    }
    return { position: pos, yawDeg: p.yawDeg ?? null, faceToward: face, label: base.label, movedForAvatars: moved };
  }

  /** Resolve a target reference to entity ids (roots). */
  resolveTargets(ref: string, lastJobRoots: readonly string[] = []): string[] {
    const sel = this.selection;
    const selectedIds = (sel?.selected ?? []).map((s) => s.id);
    const present = (ids: string[]) => ids.filter((id) => this.state.entities[id]);
    if (ref === "selected") {
      const ids = present(selectedIds);
      if (ids.length === 0) throw new ToolError("noSelection", "nothing is selected (or the selected objects no longer exist)");
      return ids;
    }
    if (ref.startsWith("selected:")) {
      const which = ref.slice(9);
      const ids = present(selectedIds);
      if (ids.length === 0) throw new ToolError("noSelection", "nothing is selected");
      if (/^\d+$/.test(which)) {
        const id = ids[Number(which) - 1];
        if (!id) throw new ToolError("selectionIndex", `only ${ids.length} objects are selected`);
        return [id];
      }
      const cam = sel!.camera.position;
      const yaw = sel?.player?.facingYawDeg ?? this.cameraYaw();
      const rad = (yaw * Math.PI) / 180;
      // Right vector of a viewer facing yaw (0 = +Z, 90 = +X), Y up: right = forward x up = (-cos, sin) in XZ.
      const right: [number, number] = [-Math.cos(rad), Math.sin(rad)];
      const scored = ids.map((id) => {
        const c = this.entityCentre(id);
        const dx = c[0] - cam[0];
        const dz = c[2] - cam[2];
        return { id, side: dx * right[0] + dz * right[1], dist: Math.hypot(dx, dz) };
      });
      if (which === "left") return [scored.sort((a, b) => a.side - b.side)[0]!.id];
      if (which === "right") return [scored.sort((a, b) => b.side - a.side)[0]!.id];
      if (which === "nearest") return [scored.sort((a, b) => a.dist - b.dist)[0]!.id];
      throw new ToolError("badTargetRef", `unknown selection qualifier '${which}'`);
    }
    if (ref === "lastJob") {
      const ids = present([...lastJobRoots]);
      if (ids.length === 0) throw new ToolError("nothingToTarget", "your previous agent job left nothing that still exists");
      return ids;
    }
    if (ref.startsWith("entity:")) {
      const id = ref.slice(7);
      if (!this.state.entities[id]) throw new ToolError("entityNotFound", `entity ${id} does not exist`);
      return [id];
    }
    if (ref.startsWith("tag:")) {
      const ids = findByTag(this.state, ref.slice(4)).filter((id) => this.state.entities[id]!.parent === null || !findByTag(this.state, ref.slice(4)).includes(this.state.entities[id]!.parent!));
      if (ids.length === 0) throw new ToolError("tagNotFound", `no entity tagged '${ref.slice(4)}'`);
      return ids;
    }
    if (ref.startsWith("step:")) {
      const s = this.steps.get(ref.slice(5));
      if (!s) throw new ToolError("stepNotReady", `step ${ref.slice(5)} has no output yet`);
      return [...s.rootIds];
    }
    throw new ToolError("badTargetRef", `unknown target reference '${ref}'`, { hint: "selected, selected:left|right|nearest|<n>, entity:<id>, tag:<tag>, lastJob, step:<id>" });
  }

  /** Like resolveTargets, but never throws; `selected` comes back ordered left to right from the camera. */
  resolveTargetsSafe(ref: string): string[] {
    try {
      const ids = this.resolveTargets(ref);
      if (ref !== "selected" || ids.length < 2 || !this.selection) return ids;
      const cam = this.selection.camera.position;
      const rad = ((this.selection.player?.facingYawDeg ?? this.cameraYaw()) * Math.PI) / 180;
      const side = (id: string) => {
        const c = this.entityCentre(id);
        return -(c[0] - cam[0]) * Math.cos(rad) + (c[2] - cam[2]) * Math.sin(rad);
      };
      return [...ids].sort((a, b) => side(a) - side(b));
    } catch {
      return [];
    }
  }

  cameraYaw(): number {
    const q = this.selection?.camera.rotation;
    if (!q) return 0;
    // Camera looks down its local -Z.
    return (yawFromQuat(q) + 180) % 360;
  }

  /** "40 m ahead-left" style description of a point relative to the player. */
  bearing(p: readonly number[]): string {
    const sel = this.selection;
    const origin = sel?.player?.position ?? sel?.camera.position;
    if (!origin) return `at (${p[0]!.toFixed(0)}, ${p[2]!.toFixed(0)})`;
    const yaw = sel?.player?.facingYawDeg ?? this.cameraYaw();
    const dx = p[0]! - origin[0];
    const dz = p[2]! - origin[2];
    const dist = Math.hypot(dx, dz);
    const heading = (Math.atan2(dx, dz) * 180) / Math.PI;
    let rel = (((heading - yaw) % 360) + 540) % 360 - 180;
    rel = Math.round(rel);
    const dir = Math.abs(rel) <= 22 ? "ahead" : Math.abs(rel) >= 158 ? "behind you" : rel > 0 ? (rel < 68 ? "ahead-right" : rel <= 112 ? "to your right" : "behind-right") : rel > -68 ? "ahead-left" : rel >= -112 ? "to your left" : "behind-left";
    return `${dist.toFixed(0)} m ${dir}`;
  }

  nearby(centre: V3, radius: number, limit: number): string[] {
    return entitiesWithinRadius(this.state, centre, radius).slice(0, limit);
  }
}

export function aabbUnion(boxes: Array<{ min: V3; max: V3 }>): { min: V3; max: V3 } | null {
  if (boxes.length === 0) return null;
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, b.min[i]!);
      max[i] = Math.max(max[i]!, b.max[i]!);
    }
  }
  return { min, max };
}

export function expand(b: { min: V3; max: V3 }, m: number): { min: V3; max: V3 } {
  return { min: [b.min[0] - m, b.min[1] - m, b.min[2] - m], max: [b.max[0] + m, b.max[1] + m, b.max[2] + m] };
}
