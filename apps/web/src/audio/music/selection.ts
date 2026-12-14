/**
 * Track selection: random, never the last track played (the last few are remembered in
 * sessionStorage), preferring tracks whose mood fits the world (theme / time of day / weather).
 */
import type { Mood, TrackDef } from "./types";

const KEY = "bp.music.recent.v1";
const KEEP = 5;

export interface WorldMoodInput {
  theme?: string | undefined;
  timeOfDay?: number | undefined;
  weather?: string | undefined;
}

/** Moods that suit a world, most specific first (empty = no preference). */
export function moodsFor(w: WorldMoodInput): Mood[] {
  const m: Mood[] = [];
  if (w.theme === "winter" || w.weather === "snow") m.push("snowy");
  if (w.theme === "underwater") m.push("underwater");
  if (w.theme === "scifi") m.push("scifi");
  if (w.theme === "tropical") m.push("island");
  const h = w.timeOfDay;
  if (h !== undefined) {
    if (h < 5.5 || h >= 20.5) m.push("night", "dreamy");
    else if (h < 8.5) m.push("sunrise");
  }
  if (w.weather === "rain" || w.weather === "fog") m.push("cosy", "calm");
  return m;
}

export function loadRecent(): string[] {
  try {
    const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(KEY) : null;
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function rememberTrack(id: string): void {
  const next = [id, ...loadRecent().filter((x) => x !== id)].slice(0, KEEP);
  try {
    sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Pick a track: excludes the last `min(3, n-1)` played (the most recent always), then prefers the
 * candidates matching the most moods (weighted by match count), falling back to any candidate.
 */
export function pickTrack(tracks: readonly TrackDef[], recent: readonly string[], moods: readonly Mood[], rand: () => number = Math.random): TrackDef {
  const avoid = new Set(recent.slice(0, Math.min(3, tracks.length - 1)));
  let pool = tracks.filter((t) => !avoid.has(t.id));
  if (!pool.length) pool = tracks.filter((t) => t.id !== recent[0]);
  if (!pool.length) pool = [...tracks];
  const scored = pool.map((t) => ({ t, s: moods.filter((m) => t.moods.includes(m)).length }));
  const fit = scored.filter((x) => x.s > 0);
  if (fit.length) {
    const total = fit.reduce((a, x) => a + x.s, 0);
    let r = rand() * total;
    for (const x of fit) if ((r -= x.s) < 0) return x.t;
    return fit[fit.length - 1]!.t;
  }
  return pool[Math.floor(rand() * pool.length) % pool.length]!;
}
