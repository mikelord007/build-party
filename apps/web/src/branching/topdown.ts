/**
 * Client-side top-down map of a world state (used as a save thumbnail and a publish cover when the
 * server has none). Terrain shaded by height from the replayed heightfield, water below sea level,
 * then each root thing's footprint in its own colour. Colours come from the --world-* tokens.
 *
 * This is a map, not a render: the UI labels these as "Map preview" wherever it matters.
 */
import type { WorldState } from "@buildparty/protocol";
import { worldBounds } from "@buildparty/protocol";
import { getTerrain } from "../engine/terrainCache";

function token(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function rgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [128, 128, 128];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  const k = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

export interface TopDownOptions {
  width?: number;
  height?: number;
  /** Metres shown across; default: the whole island. */
  spanM?: number;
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
  const cx = W / 2, cy = H / 2;
  const deep = rgb(token("--world-water-deep", "#3A2E78"));
  const shallow = rgb(token("--world-water-shallow", "#2FA8A8"));
  const sand = rgb(token("--world-sand", "#F0D08A"));
  const grass = rgb(token("--world-grass", "#86C25A"));
  const grassShade = rgb(token("--world-grass-shade", "#4E9A4A"));
  const rock = rgb(token("--world-rock", "#9A8A9E"));
  const snow = rgb(token("--world-snow", "#F6F4FF"));
  const img = g.createImageData(W, H);
  const res = hf.resolution;
  const cell = hf.size / (res - 1);
  const sea = hf.seaLevel;
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const x = (px - cx) / scale;
      const z = (py - cy) / scale;
      const i = Math.round((x + hf.size / 2) / cell);
      const j = Math.round((z + hf.size / 2) / cell);
      let c: [number, number, number];
      if (i < 0 || j < 0 || i >= res || j >= res) c = deep;
      else {
        const h = hf.heights[j * res + i]! - sea;
        if (h < -3) c = mix(shallow, deep, (-h - 3) / 8);
        else if (h < 0) c = shallow;
        else if (h < 1.2) c = sand;
        else if (h < 18) c = mix(grass, grassShade, (h - 1.2) / 16.8);
        else if (h < 34) c = mix(grassShade, rock, (h - 18) / 16);
        else c = mix(rock, snow, (h - 34) / 10);
      }
      const o = (py * W + px) * 4;
      img.data[o] = c[0];
      img.data[o + 1] = c[1];
      img.data[o + 2] = c[2];
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const hl = new Set(opts.highlight ?? []);
  const outline = token("--text-primary", "#FFF6E9");
  const shadow = token("--world-shadow-tint", "#4A2E6E");
  for (const e of Object.values(state.entities)) {
    if (e.parent !== null || e.pending) continue;
    let b: { min: number[]; max: number[] };
    try {
      b = worldBounds(state, e.id);
    } catch {
      continue;
    }
    const x0 = cx + b.min[0]! * scale, x1 = cx + b.max[0]! * scale;
    const y0 = cy + b.min[2]! * scale, y1 = cy + b.max[2]! * scale;
    const w = Math.max(2, x1 - x0), h = Math.max(2, y1 - y0);
    if (x0 > W || y0 > H || x0 + w < 0 || y0 + h < 0) continue;
    g.fillStyle = shadow;
    g.globalAlpha = 0.45;
    g.fillRect(x0 + 1.5, y0 + 1.5, w, h);
    g.globalAlpha = 1;
    g.fillStyle = /^#[0-9a-f]{6}$/i.test(e.material.baseColour) ? e.material.baseColour : token("--world-stone", "#CFC6D2");
    g.fillRect(x0, y0, w, h);
    if (hl.has(e.id)) {
      g.strokeStyle = outline;
      g.lineWidth = 2;
      g.strokeRect(x0 - 1, y0 - 1, w + 2, h + 2);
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
