/**
 * Client-side top-down map of a world state. It is the fallback picture when the 3D cover can't be
 * taken (no WebGL, capture failed, or a past version that isn't on screen), so the UI calls it a map.
 *
 * Terrain is shaded by height from the replayed heightfield, sampled bilinearly with an
 * anti-aliased shoreline (no pixel stairs), water below sea level; then each top-level thing's
 * footprint in its own `material.baseColour` with a 1 px dusk-ink outline (#2B1A3F, the brand ink).
 * Colours come from the --world-* tokens.
 */
import type { WorldState } from "@buildparty/protocol";
import { worldBounds } from "@buildparty/protocol";
import { heightAt, isInsideTerrain } from "@buildparty/simulation";
import { getTerrain } from "../engine/terrainCache";

type Rgb = [number, number, number];

/** Outline colour for things on the map (brand ink, `--bp-ink`). */
export const MAP_OUTLINE = "#2B1A3F";

function token(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function rgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [128, 128, 128];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

export interface MapColours {
  deep: Rgb;
  shallow: Rgb;
  sand: Rgb;
  grass: Rgb;
  grassShade: Rgb;
  rock: Rgb;
  snow: Rgb;
}

export function mapColours(): MapColours {
  return {
    deep: rgb(token("--world-water-deep", "#3A2E78")),
    shallow: rgb(token("--world-water-shallow", "#2FA8A8")),
    sand: rgb(token("--world-sand", "#F0D08A")),
    grass: rgb(token("--world-grass", "#86C25A")),
    grassShade: rgb(token("--world-grass-shade", "#4E9A4A")),
    rock: rgb(token("--world-rock", "#9A8A9E")),
    snow: rgb(token("--world-snow", "#F6F4FF")),
  };
}

/** How much of a map pixel is land at height `h` above sea level: a smooth 0..1 ramp over +-`soft` metres. */
export function coastAlpha(h: number, soft = 0.35): number {
  const t = Math.max(0, Math.min(1, (h + soft) / (2 * soft)));
  return t * t * (3 - 2 * t);
}

function waterColour(h: number, c: MapColours): Rgb {
  return h < -3 ? mix(c.shallow, c.deep, (-h - 3) / 8) : c.shallow;
}

function landColour(h: number, c: MapColours): Rgb {
  if (h < 1.2) return mix(c.sand, c.grass, Math.max(0, (h - 0.9) / 0.3));
  if (h < 18) return mix(c.grass, c.grassShade, (h - 1.2) / 16.8);
  if (h < 34) return mix(c.grassShade, c.rock, (h - 18) / 16);
  return mix(c.rock, c.snow, (h - 34) / 10);
}

/** Map colour at height `h` above sea level, blending water and land across the shoreline. */
export function terrainColour(h: number, c: MapColours): Rgb {
  const a = coastAlpha(h);
  if (a <= 0) return waterColour(h, c);
  if (a >= 1) return landColour(h, c);
  return mix(waterColour(h, c), landColour(h, c), a);
}

export interface TopDownOptions {
  width?: number;
  height?: number;
  /** Metres shown across; default: the whole island. */
  spanM?: number;
  /** World [x, z] at the picture centre (default the origin). */
  centre?: readonly [number, number];
  /** Outline these entity ids (e.g. compare highlights). */
  highlight?: readonly string[];
}

/** Draw into a canvas (null outside a browser or if 2D canvas is unavailable). */
export function drawTopDown(state: WorldState, opts: TopDownOptions = {}): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const W = opts.width ?? 384;
  const H = opts.height ?? 240;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  if (!g) return null;
  const terrain = getTerrain(state.terrain.descriptor, state.terrain.edits);
  const hf = terrain.heightfield;
  const span = opts.spanM ?? hf.size * 0.78;
  const scale = Math.max(W, H) / span; // px per metre
  const [ox, oz] = opts.centre ?? [0, 0];
  const cx = W / 2, cy = H / 2;
  const colours = mapColours();
  const img = g.createImageData(W, H);
  const sea = hf.seaLevel;
  for (let py = 0; py < H; py++) {
    const z = ox === 0 && oz === 0 ? (py + 0.5 - cy) / scale : oz + (py + 0.5 - cy) / scale;
    for (let px = 0; px < W; px++) {
      const x = ox + (px + 0.5 - cx) / scale;
      const c = isInsideTerrain(hf, x, z) ? terrainColour(heightAt(hf, x, z) - sea, colours) : colours.deep;
      const o = (py * W + px) * 4;
      img.data[o] = c[0];
      img.data[o + 1] = c[1];
      img.data[o + 2] = c[2];
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const hl = new Set(opts.highlight ?? []);
  const highlight = token("--text-primary", "#FFF6E9");
  const shadow = token("--world-shadow-tint", "#4A2E6E");
  const fallback = token("--world-stone", "#CFC6D2");
  // Largest first, so small things on top of big ones stay visible.
  const items: { id: string; colour: string; x0: number; y0: number; w: number; h: number }[] = [];
  for (const e of Object.values(state.entities)) {
    if (e.parent !== null || e.pending || e.tags.includes("hidden")) continue;
    let b: { min: number[]; max: number[] };
    try {
      b = worldBounds(state, e.id);
    } catch {
      continue;
    }
    const x0 = cx + (b.min[0]! - ox) * scale, x1 = cx + (b.max[0]! - ox) * scale;
    const y0 = cy + (b.min[2]! - oz) * scale, y1 = cy + (b.max[2]! - oz) * scale;
    const w = Math.max(3, x1 - x0), h = Math.max(3, y1 - y0);
    if (x0 > W || y0 > H || x0 + w < 0 || y0 + h < 0) continue;
    items.push({ id: e.id, colour: /^#[0-9a-f]{6}$/i.test(e.material.baseColour) ? e.material.baseColour : fallback, x0, y0, w, h });
  }
  items.sort((a, b) => b.w * b.h - a.w * a.h);
  for (const it of items) {
    // Snap to the pixel grid so the 1 px outline is crisp.
    const x = Math.round(it.x0) + 0.5, y = Math.round(it.y0) + 0.5, w = Math.round(it.w), h = Math.round(it.h);
    g.fillStyle = shadow;
    g.globalAlpha = 0.35;
    g.fillRect(x + 1, y + 1.5, w, h);
    g.globalAlpha = 1;
    g.fillStyle = it.colour;
    g.fillRect(x, y, w, h);
    g.strokeStyle = MAP_OUTLINE;
    g.lineWidth = 1;
    g.strokeRect(x, y, w, h);
    if (hl.has(it.id)) {
      g.strokeStyle = highlight;
      g.lineWidth = 2;
      g.strokeRect(x - 2, y - 2, w + 4, h + 4);
    }
  }
  return canvas;
}

/** Base64 PNG (no data: prefix) for the thumbnail upload route; null if it can't be drawn. */
export function topDownPngBase64(state: WorldState, opts: TopDownOptions = {}): string | null {
  const c = drawTopDown(state, opts);
  if (!c) return null;
  const url = c.toDataURL("image/png");
  const i = url.indexOf(",");
  const b64 = i >= 0 ? url.slice(i + 1) : "";
  // The server takes up to 256 KiB of image bytes (~350k base64 chars).
  return b64.length > 16 && b64.length < 350_000 ? b64 : null;
}

export function topDownDataUrl(state: WorldState, opts: TopDownOptions = {}): string | null {
  return drawTopDown(state, opts)?.toDataURL("image/png") ?? null;
}
