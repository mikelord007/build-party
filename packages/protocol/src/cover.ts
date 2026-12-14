/**
 * Release covers (gallery thumbnails, play page, link previews).
 *
 *   POST /api/releases/:releaseId/cover   world owner   raw image/png | image/webp body -> { release: ReleaseDto }
 *   GET  /api/releases/:releaseId/thumbnail[?v=<hash prefix>]   (existing; signed out: public + link releases)
 *
 * A {@link CoverLook} is a tiny, public summary of how a released world looks (sky, time of day,
 * weather, theme, terrain kind and a landmark motif). The gallery draws designed fallback art from it
 * when a release has no cover picture. It is derived from the release's (scrubbed) state only and
 * carries no names, ids or text from the world.
 */
import { z } from "zod";
import { GAME_MODES, WEATHER_KINDS, WORLD_THEMES } from "./environment.js";
import type { WorldState } from "./world/state.js";
import type { ReleaseDto } from "./branching.js";

/** Limits of an uploaded release cover (checked by the server on the decoded image). */
export const RELEASE_COVER = {
  /** Size the client renders covers at (16:9). */
  width: 1280,
  height: 720,
  /** Encoded size the client aims for. */
  targetBytes: 200 * 1024,
  /** Hard server cap (same as the revision thumbnail cap). */
  maxBytes: 256 * 1024,
  maxWidth: 1920,
  maxHeight: 1080,
  minWidth: 160,
  minHeight: 90,
  mimes: ["image/webp", "image/png"] as const,
} as const;

export const COVER_MOTIFS = ["castle", "tower", "ship", "village", "rocket", "farm", "race", "treasure", "forest", "none"] as const;
export type CoverMotif = (typeof COVER_MOTIFS)[number];
export const COVER_EXTRAS = ["trees", "dragon", "sparkle"] as const;
export type CoverExtra = (typeof COVER_EXTRAS)[number];

const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

export const CoverLook = z.strictObject({
  v: z.literal(1),
  zenith: Hex,
  horizon: Hex,
  /** Hours in [0, 24). */
  timeOfDay: z.number().min(0).lt(24),
  weather: z.enum(WEATHER_KINDS),
  theme: z.enum(WORLD_THEMES),
  terrain: z.enum(["island", "flat", "floatingIsland"]),
  water: Hex.nullable(),
  mode: z.enum(GAME_MODES),
  motif: z.enum(COVER_MOTIFS),
  extras: z.array(z.enum(COVER_EXTRAS)).max(COVER_EXTRAS.length),
});
export type CoverLook = z.infer<typeof CoverLook>;

/** The stored picture, as `POST /api/releases/:releaseId/cover` reports it. */
export interface ReleaseCoverUploadResult {
  thumbnail: { hash: string; url: string };
  mime: (typeof RELEASE_COVER.mimes)[number];
  bytes: number;
  width: number;
  height: number;
}

/** Response of `POST /api/releases/:releaseId/cover` (`?source=auto|view` labels the audit entry only). */
export interface ReleaseCoverResponse {
  release: ReleaseDto;
  cover: ReleaseCoverUploadResult;
}

/** Cache-busting thumbnail URL of a release cover (the URL changes when the cover does). */
export function releaseCoverUrl(releaseId: string, hash: string): string {
  return `/api/releases/${encodeURIComponent(releaseId)}/thumbnail?v=${hash.replace(/^sha256:/, "").slice(0, 16)}`;
}

const SKIP_TYPES = new Set(["terrainFeature", "spawn", "marker", "trigger", "light", "group", "checkpoint"]);

/** How a world looks, for designed fallback cover art (pure; see the module comment). */
export function coverLookOf(state: Pick<WorldState, "environment" | "rules" | "terrain" | "entities">): CoverLook {
  const env = state.environment;
  let castle = 0, tower = 0, house = 0, tree = 0, forest = 0, dragon = 0, ship = 0, farm = 0, treasure = 0, rocket = 0, checkpoints = 0;
  for (const e of Object.values(state.entities)) {
    if (e.pending || e.tags.includes("ghost") || e.tags.includes("pending") || e.tags.includes("hidden")) continue;
    if (e.type === "checkpoint") checkpoints++;
    if (SKIP_TYPES.has(e.type)) continue;
    const s = `${e.name} ${e.tags.join(" ")} ${e.group ?? ""}`.toLowerCase();
    if (/castle|keep|fortress|\bfort\b|citadel|palace|rampart|gatehouse|drawbridge/.test(s)) castle++;
    if (/tower|lighthouse|spire|windmill/.test(s)) tower++;
    if (/house|\bhut\b|cottage|cabin|\bhome\b|shop|tavern|\binn\b|chapel|church/.test(s)) house++;
    if (/forest|woods|grove/.test(s)) forest++;
    if (e.type === "vegetation" || /\btree|pine|\boak|palm|birch/.test(s)) tree++;
    if (/dragon|wyvern/.test(s)) dragon++;
    if (/\bship|\bboat|pirate|galleon|raft/.test(s)) ship++;
    if (/\bfarm|\bbarn|\bcrop|wheat|field|orchard/.test(s)) farm++;
    if (e.type === "collectible" || /chest|treasure|\bcoin|\bgem/.test(s)) treasure++;
    if (/rocket|spaceship|\bufo\b|space station|satellite/.test(s)) rocket++;
  }
  const mode = state.rules.mode;
  const theme = env.theme ?? "medieval";
  const motif: CoverMotif =
    castle > 0 ? "castle"
    : tower > 0 ? "tower"
    : ship > 0 ? "ship"
    : rocket > 0 || theme === "scifi" ? "rocket"
    : house >= 2 ? "village"
    : farm > 0 || mode === "farm" ? "farm"
    : mode === "race" || checkpoints >= 3 ? "race"
    : treasure >= 3 || mode === "treasureHunt" ? "treasure"
    : forest > 0 || tree >= 6 ? "forest"
    : house === 1 ? "village"
    : "none";
  const extras: CoverExtra[] = [];
  if ((forest > 0 || tree >= 4) && motif !== "forest") extras.push("trees");
  if (dragon > 0) extras.push("dragon");
  if ((treasure >= 3 || mode === "treasureHunt") && motif !== "treasure") extras.push("sparkle");
  const hex = (c: string | undefined, d: string) => (c && /^#[0-9A-Fa-f]{6}$/.test(c) ? c.toUpperCase() : d);
  const kind = state.terrain.descriptor.generator.kind;
  return {
    v: 1,
    zenith: hex(env.sky.zenithColour, "#5FA8E8"),
    horizon: hex(env.sky.horizonColour, "#CFE8F7"),
    timeOfDay: Number.isFinite(env.timeOfDay) ? Math.min(23.99, Math.max(0, env.timeOfDay)) : 10,
    weather: env.weather.kind,
    theme,
    terrain: kind,
    water: kind === "floatingIsland" ? null : hex(env.waterColour, "#38C0C8"),
    mode,
    motif,
    extras,
  };
}
