/**
 * Pure models for the milestone 6 UI (unit-tested): alternatives tray state, compare highlights,
 * publish form rules, import selection, and the camera framing used by "Show me".
 */
import { isPendingEntity, worldBounds } from "@buildparty/protocol";
import type { AlternativeSetDto, AlternativeVariantDto, CompareDto, Entity, GalleryCardDto, ReleaseDto, WorldState } from "@buildparty/protocol";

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

/**
 * A tray tile. `name` is how this option differs from the others ("Tall, red roof"), or "" when no
 * difference is known (the tile then shows only its letter). No triangle counts (review P1-14).
 */
export function tileOf(v: AlternativeVariantDto, name = ""): AltTile {
  const state = v.status === "ready" ? "ready" : v.status === "failed" ? "failed" : "building";
  const fact = state === "ready" ? "" : state === "failed" ? "This one didn't work out" : "Building…";
  return { index: v.index, letter: LETTERS[v.index] ?? String(v.index + 1), name, fact, state, thumbnail: v.thumbnail?.url ?? null };
}

/** The style a variant's label names ("gothic"), or null for generic labels ("House #2", "v1"). */
export function styleOf(v: Pick<AlternativeVariantDto, "style" | "label">): string | null {
  if (v.style) return v.style;
  const l = v.label.trim();
  if (!l || /#\s*\d+$|^v\d+$|\b\d+$|^(option|variant|alternative)\b/i.test(l)) return null;
  return l.toLowerCase();
}

/** "3 options for your house". */
export function altHeader(count: number, kind: string): string {
  const what = kind.trim().toLowerCase() || "build";
  return `${count} ${count === 1 ? "option" : "options"} for your ${what}`;
}

// --------------------------------------------------------------------- naming by difference

/** What a variant looks like, from its preview state (see `variantTraits`). */
export interface VariantTraits {
  /** Height of the variant's own pieces, metres. */
  height: number;
  /** Footprint area (x by z of the bounds), square metres. */
  footprint: number;
  /** Roof colour when the build has one, else its main colour (`#RRGGBB`). */
  colour: string | null;
  /** True when `colour` is a roof colour. */
  roof: boolean;
  /** The generator's style, when it reports one ("gothic"). */
  style: string | null;
}

/** A plain colour word for a hex colour ("red", "dark blue"…), by hue, saturation and lightness. */
export function colourWord(hex: string): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.12) return "black";
  if (l > 0.88 && d < 0.15) return "white";
  if (sat < 0.15) return l < 0.35 ? "dark grey" : l > 0.7 ? "light grey" : "grey";
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const dark = l < 0.3;
  let word: string;
  if (h < 15 || h >= 345) word = "red";
  else if (h < 40) word = dark || (l < 0.45 && sat < 0.6) ? "brown" : "orange";
  else if (h < 65) word = dark ? "olive" : "yellow";
  else if (h < 160) word = "green";
  else if (h < 195) word = "teal";
  else if (h < 255) word = "blue";
  else if (h < 290) word = "purple";
  else word = "pink";
  return dark && word !== "brown" && word !== "olive" ? `dark ${word}` : word;
}

/** Traits of the entities `ids` (a variant's own pieces) in `state`; null when they have no bounds. */
export function variantTraits(state: WorldState, ids: readonly string[], style: string | null = null): VariantTraits | null {
  let min: number[] | null = null, max: number[] | null = null;
  let roofColour: string | null = null;
  let main: { colour: string; volume: number } | null = null;
  for (const id of ids) {
    const e = state.entities[id];
    if (!e) continue;
    let b: { min: number[]; max: number[] };
    try {
      b = worldBounds(state, id);
    } catch {
      continue;
    }
    min = min ? min.map((v, i) => Math.min(v, b.min[i]!)) : [...b.min];
    max = max ? max.map((v, i) => Math.max(v, b.max[i]!)) : [...b.max];
    const mat = e.material as unknown as Record<string, unknown>;
    if (!roofColour && typeof mat["roofColour"] === "string") roofColour = mat["roofColour"];
    const vol = (b.max[0]! - b.min[0]!) * (b.max[1]! - b.min[1]!) * (b.max[2]! - b.min[2]!);
    if (!main || vol > main.volume) main = { colour: e.material.baseColour, volume: vol };
  }
  if (!min || !max) return null;
  return { height: max[1]! - min[1]!, footprint: (max[0]! - min[0]!) * (max[2]! - min[2]!), colour: roofColour ?? main?.colour ?? null, roof: roofColour !== null, style };
}

/**
 * Names that say how each option differs from the others: "Tall, red roof", "Low, blue roof".
 * Only traits that actually differ are used (height or size, colour, style), at most two per name.
 * Null where nothing distinguishes an option (the tile shows only its letter).
 */
export function differenceNames(traits: readonly (VariantTraits | null)[]): (string | null)[] {
  const known = traits.filter((t): t is VariantTraits => t !== null);
  if (known.length < 2) return traits.map(() => null);
  const parts: string[][] = traits.map(() => []);
  // Style, when the generator gave different ones.
  const styles = new Set(known.map((t) => t.style ?? ""));
  if (styles.size > 1) traits.forEach((t, i) => t?.style && parts[i]!.push(titleCase1(t.style.replace(/-/g, " "))));
  // Height: the tallest and the lowest, when they differ by 15% or more.
  const hs = known.map((t) => t.height);
  const hMax = Math.max(...hs), hMin = Math.min(...hs);
  if (hMin > 0 && hMax / hMin >= 1.15) {
    traits.forEach((t, i) => {
      if (!t) return;
      if (t.height === hMax) parts[i]!.push("Tall");
      else if (t.height === hMin) parts[i]!.push("Low");
    });
  } else {
    // Otherwise size: the biggest and smallest footprint, 25% apart or more.
    const fs = known.map((t) => t.footprint);
    const fMax = Math.max(...fs), fMin = Math.min(...fs);
    if (fMin > 0 && fMax / fMin >= 1.25)
      traits.forEach((t, i) => {
        if (!t) return;
        if (t.footprint === fMax) parts[i]!.push("Big");
        else if (t.footprint === fMin) parts[i]!.push("Small");
      });
  }
  // Colour, when the colour words differ.
  const words = traits.map((t) => (t?.colour ? colourWord(t.colour) : null));
  if (new Set(words.filter(Boolean)).size > 1)
    traits.forEach((t, i) => {
      const w = words[i];
      if (t && w) parts[i]!.push(t.roof ? `${w} roof` : w);
    });
  return parts.map((p) => {
    const two = p.slice(0, 2);
    if (!two.length) return null;
    const s = two.map((x, k) => (k === 0 ? titleCase1(x) : x.charAt(0).toLowerCase() + x.slice(1))).join(", ");
    return s;
  });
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
  const ents = Object.values(state?.entities ?? {});
  for (const e of ents) if (e.parent) kids.set(e.parent, (kids.get(e.parent) ?? 0) + 1);
  const skip = new Set(["terrainFeature", "spawn", "marker"]);
  return ents
    .filter((e) => e.parent === null && !skip.has(e.type) && !e.tags.includes("hidden") && !isPendingEntity(e))
    .map((e) => ({ id: e.id, name: e.name || e.type, type: e.type, parts: kids.get(e.id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A published game listed as a "Bring to my world" source. */
export interface ReleaseSource {
  releaseId: string;
  title: string;
  creatorName: string;
  /** One of the player's own releases (importable even with remixing off, if they are a member). */
  mine: boolean;
}

/**
 * Release sources: the player's own live releases first, then the gallery's games that allow
 * remixing (others cannot be imported from). One row per release. Whether a pick can really be
 * imported is the server's `canImport` from `GET /api/releases/:id/state`.
 */
export function releaseSources(mine: readonly Pick<ReleaseDto, "releaseId" | "title" | "creatorName" | "unpublishedAt">[], gallery: readonly Pick<GalleryCardDto, "releaseId" | "title" | "creatorName" | "remixAllowed">[]): ReleaseSource[] {
  const out = new Map<string, ReleaseSource>();
  for (const r of mine) if (!r.unpublishedAt) out.set(r.releaseId, { releaseId: r.releaseId, title: r.title, creatorName: r.creatorName, mine: true });
  for (const c of gallery) if (c.remixAllowed && !out.has(c.releaseId)) out.set(c.releaseId, { releaseId: c.releaseId, title: c.title, creatorName: c.creatorName, mine: false });
  return [...out.values()];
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
export function framingFor(box: { min: readonly number[]; max: readonly number[] }, pivot: readonly number[], fovDeg: number = CAMERA.fovDeg, fit?: number): Framing {
  const c = [0, 1, 2].map((i) => (box.min[i]! + box.max[i]!) / 2);
  const r = Math.max(0.5, Math.hypot(box.max[0]! - box.min[0]!, box.max[1]! - box.min[1]!, box.max[2]! - box.min[2]!) / 2);
  const dx = c[0]! - pivot[0]!, dz = c[2]! - pivot[2]!;
  const flat = Math.hypot(dx, dz);
  const yawDeg = flat < 0.01 ? 0 : (Math.atan2(dx, dz) * 180) / Math.PI;
  const half = ((fovDeg / 2) * Math.PI) / 180;
  // Distance from the camera to the box centre for the sphere to fill ~70% of the view.
  // With `fit`, the view's half-height at the box is `fit` x its radius (1.6: review P1-14).
  const need = fit !== undefined ? (r * fit) / Math.tan(half) : r / (Math.tan(half) * 0.7);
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
