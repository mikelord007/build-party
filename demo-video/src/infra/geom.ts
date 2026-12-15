// Geometry, colour and timing helpers for the Archil infrastructure sequences.
// Pure functions only: no randomness, no Date. Everything is driven by the frame number.

import { Easing, interpolate, spring, type SpringConfig } from "remotion";
import { PLAYERS, type PlayerId } from "../theme";

export type Pt = [number, number];

// ---------------------------------------------------------------- projection (spec 1.4)
/** 2:1 dimetric: world units (x right-forward, y left-forward, z up) to px relative to origin. k = unit/32. */
export const iso = (x: number, y: number, z: number, o: Pt = [0, 0], k = 1): Pt => [o[0] + (x - y) * 32 * k, o[1] + (x + y) * 16 * k - z * 36 * k];

export const pts = (p: Pt[]) => p.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");

// ---------------------------------------------------------------- colour
export type Tones = { top: string; left: string; right: string };

export const IC = {
  void: "#140C22",
  floor: "#1E1430",
  floorLine: "#30224A",
  dusk800: "#251937",
  dusk700: "#30224A",
  dusk600: "#40305E",
  dusk500: "#57467A",
  hatch: "#57467A",
  cream: "#FFF6E9",
  paperSunken: "#F5E8D4",
  lilacGrey: "#CFC3DC",
  ink: "#2B1A3F",
  violet300: "#B9A6F0",
  violet500: "#8263D9",
  violet600: "#6A4CC2",
  violet700: "#5B40AE",
  violet800: "#4D3497",
  coral: "#FF6B4A",
  coral600: "#E04E2E",
  coral700: "#B8361C",
  teal: "#16B8A6",
  teal600: "#0E9488",
  teal700: "#0A7269",
  teal300: "#7FE0D4",
  gold300: "#FFE27A",
  gold: "#FFC24B",
  goldDeep: "#D69A22",
  gold700: "#8A5A00",
  mint: "#74F2BE",
  leaf: "#3DD68C",
  leafDeep: "#14774A",
  pine: "#1F6E58",
  wood: "#7F4708",
  woodDeep: "#5E3406",
} as const;

export const TONES = {
  stone: { top: IC.cream, left: IC.paperSunken, right: IC.lilacGrey },
  roof: { top: IC.violet500, left: IC.violet600, right: IC.violet700 },
  hutRoof: { top: IC.coral, left: IC.coral600, right: IC.coral700 },
  coral: { top: IC.coral, left: IC.coral600, right: IC.coral700 },
  teal: { top: IC.teal, left: IC.teal600, right: IC.teal700 },
  gold: { top: IC.gold300, left: IC.gold, right: IC.goldDeep },
  wood: { top: IC.wood, left: IC.wood, right: IC.woodDeep },
  chassis: { top: IC.dusk500, left: "#40305E", right: IC.dusk700 },
  slab: { top: "#40305E", left: IC.dusk700, right: IC.dusk800 },
  dark: { top: IC.void, left: IC.void, right: IC.void },
} as const satisfies Record<string, Tones>;

const hex = (h: string) => {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = (c: number[]) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
/** Mix towards dusk (amt > 0) or towards cream (amt < 0). Flat colours only. */
export const shade = (h: string, amt: number) => {
  const a = hex(h);
  const b = amt >= 0 ? hex(IC.void) : hex(IC.cream);
  const t = Math.abs(amt);
  return toHex(a.map((v, i) => v + (b[i] - v) * t));
};

export type PlayerTheme = { id: PlayerId | "neutral"; bright: string; base: string; deep: string; deeper: string; shape: "circle" | "triangle" | "none" };

const SPEC_TONES: Record<string, [string, string, string, string]> = {
  "#F04C12": ["#F4703F", "#F04C12", "#B53A10", "#8A2C0C"],
  "#FBC82A": ["#FFE27A", "#FBC82A", "#C99A12", "#7A5E12"],
};

/** Player tones come from config (PLAYERS) so they match the avatars in the footage. */
export const playerTheme = (id: PlayerId): PlayerTheme => {
  const p = PLAYERS[id];
  const t = SPEC_TONES[p.color.toUpperCase()] ?? [shade(p.color, -0.25), p.color, shade(p.color, 0.28), shade(p.color, 0.5)];
  return { id, bright: t[0], base: t[1], deep: t[2], deeper: t[3], shape: p.shape };
};
export const NEUTRAL: PlayerTheme = { id: "neutral", bright: IC.violet300, base: IC.violet500, deep: IC.violet700, deeper: IC.violet800, shape: "none" };
export const DORMANT: PlayerTheme = { id: "neutral", bright: "#8A7AAE", base: "#6E5E93", deep: IC.dusk500, deeper: "#40305E", shape: "none" };

export const bandTones = (p: PlayerTheme): Tones => ({ top: p.bright, left: p.base, right: p.deep });

/** Tractor body (spec 2.5). Gold so it cannot be confused with player or world colours. */
export const TRACTOR_BODY: Tones = { top: IC.gold, left: IC.goldDeep, right: IC.gold700 };

// ---------------------------------------------------------------- motion
export const HEAVY: Partial<SpringConfig> = { damping: 16, stiffness: 140, mass: 1.4 };
export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const lerpPt = (a: Pt, b: Pt, t: number): Pt => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
export const EASE_INOUT = Easing.bezier(0.65, 0, 0.35, 1);
export const EASE_IN = Easing.bezier(0.5, 0, 0.75, 0);
export const EASE_OUT = Easing.bezier(0.22, 1, 0.36, 1);

const CL = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
/** 0..1 between two frames, eased. */
export const tw = (f: number, a: number, b: number, ease: (t: number) => number = EASE_INOUT) => interpolate(f, [a, Math.max(a + 0.001, b)], [0, 1], { ...CL, easing: ease });
/** Spring from `at` (0 before). */
export const spr = (f: number, at: number, cfg: Partial<SpringConfig>, dur?: number) => (f < at ? 0 : spring({ frame: f - at, fps: 30, config: cfg, durationInFrames: dur }));

// ---------------------------------------------------------------- paths
type Seg = { kind: "L"; p: Pt } | { kind: "C"; c1: Pt; c2: Pt; p: Pt };

/** Minimal path builder with arc-length sampling (replacement for @remotion/paths). */
export class Path {
  start: Pt;
  segs: Seg[] = [];
  private lut: { len: number; p: Pt }[] | null = null;
  constructor(start: Pt) {
    this.start = start;
  }
  L(p: Pt) {
    this.segs.push({ kind: "L", p });
    this.lut = null;
    return this;
  }
  C(c1: Pt, c2: Pt, p: Pt) {
    this.segs.push({ kind: "C", c1, c2, p });
    this.lut = null;
    return this;
  }
  d() {
    let s = `M ${this.start[0].toFixed(1)} ${this.start[1].toFixed(1)}`;
    for (const g of this.segs) {
      if (g.kind === "L") s += ` L ${g.p[0].toFixed(1)} ${g.p[1].toFixed(1)}`;
      else s += ` C ${g.c1[0].toFixed(1)} ${g.c1[1].toFixed(1)} ${g.c2[0].toFixed(1)} ${g.c2[1].toFixed(1)} ${g.p[0].toFixed(1)} ${g.p[1].toFixed(1)}`;
    }
    return s;
  }
  private table() {
    if (this.lut) return this.lut;
    const out: { len: number; p: Pt }[] = [{ len: 0, p: this.start }];
    let prev = this.start;
    let len = 0;
    for (const g of this.segs) {
      const a = prev;
      const n = g.kind === "L" ? 8 : 48;
      for (let i = 1; i <= n; i++) {
        const t = i / n;
        let p: Pt;
        if (g.kind === "L") p = [lerp(a[0], g.p[0], t), lerp(a[1], g.p[1], t)];
        else {
          const u = 1 - t;
          p = [
            u * u * u * a[0] + 3 * u * u * t * g.c1[0] + 3 * u * t * t * g.c2[0] + t * t * t * g.p[0],
            u * u * u * a[1] + 3 * u * u * t * g.c1[1] + 3 * u * t * t * g.c2[1] + t * t * t * g.p[1],
          ];
        }
        const last = out[out.length - 1].p;
        len += Math.hypot(p[0] - last[0], p[1] - last[1]);
        out.push({ len, p });
      }
      prev = g.p;
    }
    this.lut = out;
    return out;
  }
  length() {
    const t = this.table();
    return t[t.length - 1].len;
  }
  /** Point at a distance along the path (clamped). */
  at(dist: number): Pt {
    const t = this.table();
    const L = t[t.length - 1].len;
    const d = Math.max(0, Math.min(L, dist));
    let lo = 0;
    let hi = t.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (t[mid].len < d) lo = mid;
      else hi = mid;
    }
    const a = t[lo];
    const b = t[hi];
    const u = b.len - a.len < 1e-6 ? 0 : (d - a.len) / (b.len - a.len);
    return lerpPt(a.p, b.p, u);
  }
  atT(t: number): Pt {
    return this.at(t * this.length());
  }
  /** Polyline of the sub-path [t0, t1] (fractions), for partial drawing. */
  sub(t0: number, t1: number, n = 40): string {
    const L = this.length();
    const a = clamp01(t0) * L;
    const b = clamp01(t1) * L;
    if (b - a < 0.5) return "";
    let s = "";
    for (let i = 0; i <= n; i++) {
      const p = this.at(a + ((b - a) * i) / n);
      s += `${i === 0 ? "M" : "L"} ${p[0].toFixed(1)} ${p[1].toFixed(1)} `;
    }
    return s;
  }
}

// ---------------------------------------------------------------- ellipse / slab paths
export const ellipseD = (cx: number, cy: number, rx: number, ry: number) =>
  `M ${cx - rx} ${cy} A ${rx} ${ry} 0 1 0 ${cx + rx} ${cy} A ${rx} ${ry} 0 1 0 ${cx - rx} ${cy} Z`;

/** Stadium (two half ellipses at cx ± s) top face. s = 0 gives an ellipse. */
export const stadiumTopD = (cx: number, cy: number, rx: number, ry: number, s: number) =>
  s < 0.01
    ? ellipseD(cx, cy, rx, ry)
    : `M ${cx - s} ${cy - ry} L ${cx + s} ${cy - ry} A ${rx} ${ry} 0 0 1 ${cx + s} ${cy + ry} L ${cx - s} ${cy + ry} A ${rx} ${ry} 0 0 1 ${cx - s} ${cy - ry} Z`;

/** Side wall of a stadium slab from top y `yt` to bottom y `yb` (top closure is hidden by the top face). */
export const stadiumSideD = (cx: number, yt: number, yb: number, rx: number, ry: number, s: number) =>
  `M ${cx - s - rx} ${yt} L ${cx - s - rx} ${yb} A ${rx} ${ry} 0 0 0 ${cx - s} ${yb + ry} L ${cx + s} ${yb + ry} A ${rx} ${ry} 0 0 0 ${cx + s + rx} ${yb} L ${cx + s + rx} ${yt} Z`;

/** Hard-edged terminator: the right part of the side (x from +0.24R to +R of the right cap). */
export const stadiumShadeD = (cx: number, yt: number, yb: number, rx: number, ry: number, s: number) => {
  const x0 = 0.24 * rx;
  const yy = yb + ry * Math.sqrt(1 - 0.24 * 0.24);
  return `M ${cx + s + x0} ${yt + ry * 0.97} L ${cx + s + x0} ${yy} A ${rx} ${ry} 0 0 0 ${cx + s + rx} ${yb} L ${cx + s + rx} ${yt} Z`;
};

export const stadiumBottomArcD = (cx: number, yb: number, rx: number, ry: number, s: number) =>
  `M ${cx - s - rx} ${yb} A ${rx} ${ry} 0 0 0 ${cx - s} ${yb + ry} L ${cx + s} ${yb + ry} A ${rx} ${ry} 0 0 0 ${cx + s + rx} ${yb}`;

// ---------------------------------------------------------------- voiceover cues
export type Cue = { id: string; text: string; from: number; durationInFrames: number; present: boolean; file?: string | null };

/**
 * Sentence timing hints (seconds from the line start) for recorded lines whose pauses are known.
 * vo-04d: "The sandboxes can disappear. The world doesn't." ends ~3.3 s, ~1 s silence, then the rest.
 */
const SENTENCE_HINTS: Record<string, { starts: number[]; ends: number[] }> = {
  "vo-04d": { starts: [0, 1.75, 4.3], ends: [1.6, 3.3, 9.05] },
};

const sentences = (text: string) => {
  const out: { s: string; at: number }[] = [];
  const re = /[^.?!]+[.?!]*\s*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ s: m[0], at: m.index });
  return out;
};

/** Estimated frame (relative to the infra start) where `word` is spoken in cue `id`. */
export const wordFrame = (cues: Cue[], id: string, word: string, fallback: number): number => {
  const c = cues.find((q) => q.id === id);
  if (!c) return fallback;
  const lower = c.text.toLowerCase();
  const idx = lower.indexOf(word.toLowerCase());
  if (idx < 0) return fallback;
  const sens = sentences(c.text);
  const hint = c.present ? SENTENCE_HINTS[c.id] : undefined;
  const total = c.text.length;
  for (let i = 0; i < sens.length; i++) {
    const s = sens[i];
    if (idx >= s.at && idx < s.at + s.s.length) {
      let a: number;
      let b: number;
      if (hint && hint.starts.length === sens.length) {
        a = hint.starts[i] * 30;
        b = hint.ends[i] * 30;
      } else {
        a = (s.at / total) * c.durationInFrames;
        b = ((s.at + s.s.length) / total) * c.durationInFrames;
      }
      return Math.round(c.from + a + ((idx - s.at) / Math.max(1, s.s.trim().length)) * (b - a) + 2);
    }
  }
  return fallback;
};
export const sentenceStart = (cues: Cue[], id: string, index: number, fallback: number) => {
  const c = cues.find((q) => q.id === id);
  if (!c) return fallback;
  const sens = sentences(c.text);
  if (index >= sens.length) return fallback;
  const hint = c.present ? SENTENCE_HINTS[c.id] : undefined;
  if (hint && hint.starts.length === sens.length) return Math.round(c.from + hint.starts[index] * 30);
  return Math.round(c.from + (sens[index].at / c.text.length) * c.durationInFrames);
};
export const cueStart = (cues: Cue[], id: string, fallback: number) => cues.find((q) => q.id === id)?.from ?? fallback;
export const cueEnd = (cues: Cue[], id: string, fallback: number) => {
  const c = cues.find((q) => q.id === id);
  return c ? c.from + c.durationInFrames : fallback;
};
export const clampF = (v: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(Math.max(lo, hi), v)));
