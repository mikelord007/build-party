/**
 * Pure models for the milestone 6 UI (unit-tested): alternatives tray state, compare highlights,
 * publish form rules, import selection, and the camera framing used by "Show me".
 */
import { isPendingEntity } from "@buildparty/protocol";
import type { AlternativeSetDto, AlternativeVariantDto, CompareDto, Entity, WorldState } from "@buildparty/protocol";

// ------------------------------------------------------------------------------- alternatives

export const LETTERS = ["A", "B", "C", "D"] as const;

export interface AltTile {
  index: number;
  letter: string;
  name: string;
  fact: string;
  state: "building" | "ready" | "failed";
  thumbnail: string | null;
}

/** Sets worth showing in the tray: still running or ready, newest first (chosen/discarded are done). */
export function openSets(sets: readonly AlternativeSetDto[], now = Date.now(), maxAgeMs = 6 * 3600_000): AlternativeSetDto[] {
  return sets.filter((s) => (s.status === "running" || s.status === "ready") && now - Date.parse(s.createdAt) < maxAgeMs).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function titleCase1(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

export function tileOf(v: AlternativeVariantDto): AltTile {
  const state = v.status === "ready" ? "ready" : v.status === "failed" ? "failed" : "building";
  const tris = v.stats?.triangles;
  const fact = state === "ready" ? (typeof tris === "number" && tris > 0 ? `${tris.toLocaleString("en-GB")} triangles` : v.stats ? `${v.stats.entities} pieces` : "Ready") : state === "failed" ? "This one didn't work out" : "Building…";
  return { index: v.index, letter: LETTERS[v.index] ?? String(v.index + 1), name: titleCase1(v.label), fact, state, thumbnail: v.thumbnail?.url ?? null };
}

export function setProgress(s: AlternativeSetDto): { ready: number; failed: number; total: number } {
  return { ready: s.variants.filter((v) => v.status === "ready").length, failed: s.variants.filter((v) => v.status === "failed").length, total: s.variants.length };
}

export function fanoutLabel(s: AlternativeSetDto): string {
  return s.fanout.mode === "archil-fork" ? "Archil sandbox forks" : "Local parallel runners";
}

/** Entities in a preview state that the base world does not have (the variant's own pieces). */
export function variantEntityIds(preview: WorldState, base: WorldState): string[] {
  return Object.keys(preview.entities).filter((id) => !base.entities[id]);
}

// ------------------------------------------------------------------------------------ compare

export interface CompareItem {
  id: string;
  name: string;
  type: string;
  change: "added" | "removed" | "changed";
  detail: string;
}

export function compareItems(c: CompareDto): CompareItem[] {
  return [
    ...c.entities.added.map((e) => ({ id: e.id, name: e.name, type: e.type, change: "added" as const, detail: "Added" })),
    ...c.entities.removed.map((e) => ({ id: e.id, name: e.name, type: e.type, change: "removed" as const, detail: "Removed" })),
    ...c.entities.changed.map((e) => ({ id: e.id, name: e.name, type: e.type, change: "changed" as const, detail: e.groups.length ? `Changed ${e.groups.join(", ")}` : "Changed" })),
  ];
}

/** One-line summary: "4 added, 1 removed, 7 changed · terrain changed". */
export function compareSummary(c: CompareDto): string {
  const k = c.entities.counts;
  const parts = [`${k.added} added`, `${k.removed} removed`, `${k.changed} changed`];
  const extra = [c.terrain.descriptorChanged || c.terrain.heightsChanged || c.terrain.editsFrom !== c.terrain.editsTo ? "terrain changed" : null, c.environment.changed ? `sky and weather changed (${c.environment.fields.join(", ")})` : null, c.rules.changed ? "game rules changed" : null].filter(Boolean);
  return `${parts.join(", ")}${extra.length ? ` · ${extra.join(" · ")}` : ""}`;
}

/** Removed entities (from the older state) to draw as ghosts in the newer one. */
export function removedEntities(c: CompareDto, from: WorldState): Entity[] {
  return c.entities.removed.map((r) => from.entities[r.id]).filter((e): e is Entity => !!e);
}

// ------------------------------------------------------------------------------------ publish

export type Visibility = "private" | "link" | "public";

export interface PublishForm {
  title: string;
  description: string;
  visibility: Visibility;
  remix: boolean;
}

export const PUBLISH_LIMITS = { title: 40, description: 140 } as const;

export function publishProblems(f: PublishForm): string[] {
  const out: string[] = [];
  if (!f.title.trim()) out.push("Give it a title.");
  if (f.title.trim().length > PUBLISH_LIMITS.title) out.push(`Keep the title under ${PUBLISH_LIMITS.title} characters.`);
  if (f.description.length > PUBLISH_LIMITS.description) out.push(`Keep the pitch under ${PUBLISH_LIMITS.description} characters.`);
  return out;
}

/** What actually goes to the server: private games can't be remixed (spec 7.6). */
export function publishBody(f: PublishForm): { title: string; description: string; visibility: Visibility; remixAllowed: boolean } {
  return { title: f.title.trim(), description: f.description.trim(), visibility: f.visibility, remixAllowed: f.visibility !== "private" && f.remix };
}

export function playLink(origin: string, releaseId: string): string {
  return `${origin.replace(/\/$/, "")}/play/${encodeURIComponent(releaseId)}`;
}

// ------------------------------------------------------------------------------------- import

/** Top-level things a player would recognise as "a thing" to bring over. */
export function importableRoots(state: WorldState): { id: string; name: string; type: string; parts: number }[] {
  const kids = new Map<string, number>();
  for (const e of Object.values(state.entities)) if (e.parent) kids.set(e.parent, (kids.get(e.parent) ?? 0) + 1);
  const skip = new Set(["terrainFeature", "spawn", "marker"]);
  return Object.values(state.entities)
    .filter((e) => e.parent === null && !skip.has(e.type) && !e.tags.includes("hidden") && !isPendingEntity(e))
    .map((e) => ({ id: e.id, name: e.name || e.type, type: e.type, parts: kids.get(e.id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------------------------- camera

export interface Framing {
  yawDeg: number;
  pitchDeg: number;
  distance: number;
}

export const CAMERA = { minDistance: 2.2, maxDistance: 38, minPitch: -25, maxPitch: 80, fovDeg: 55 } as const;

/**
 * Orbit-camera framing (the follow camera pivots on the player) that puts a box in view: face it,
 * tilt down so the aim line passes through its centre, and pull back far enough that its bounding
 * sphere fits the field of view (with a margin), within the camera's limits.
 */
export function framingFor(box: { min: readonly number[]; max: readonly number[] }, pivot: readonly number[], fovDeg: number = CAMERA.fovDeg): Framing {
  const c = [0, 1, 2].map((i) => (box.min[i]! + box.max[i]!) / 2);
  const r = Math.max(0.5, Math.hypot(box.max[0]! - box.min[0]!, box.max[1]! - box.min[1]!, box.max[2]! - box.min[2]!) / 2);
  const dx = c[0]! - pivot[0]!, dz = c[2]! - pivot[2]!;
  const flat = Math.hypot(dx, dz);
  const yawDeg = flat < 0.01 ? 0 : (Math.atan2(dx, dz) * 180) / Math.PI;
  const half = ((fovDeg / 2) * Math.PI) / 180;
  // Distance from the camera to the box centre for the sphere to fill ~70% of the view.
  const need = r / (Math.tan(half) * 0.7);
  const distance = Math.max(CAMERA.minDistance, Math.min(CAMERA.maxDistance, need - flat));
  // Aim through the centre: the camera sits `distance` behind the pivot along the view direction.
  const drop = pivot[1]! - c[1]!;
  const reach = Math.max(0.5, flat);
  let pitchDeg = (Math.atan2(drop, reach) * 180) / Math.PI;
  // A slight overview for big things helps to read them.
  pitchDeg = Math.max(pitchDeg, Math.min(35, 8 + r));
  pitchDeg = Math.max(CAMERA.minPitch, Math.min(CAMERA.maxPitch, pitchDeg));
  return { yawDeg, pitchDeg, distance };
}

/** Shortest signed angle from a to b in degrees. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

export function easeInOut(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}
