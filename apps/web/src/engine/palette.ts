/**
 * World palette: fixed albedos and the four time-of-day rigs from `tokens.css` (`--world-*`).
 * The renderer reads the CSS custom properties once at start (`readPaletteFromCss`); the
 * constants below mirror tokens.css and are used when no DOM is available (tests, workers).
 * A unit test parses tokens.css to keep them identical.
 */

export type Rgb = readonly [number, number, number];
export type TimeOfDayName = "dawn" | "day" | "sunset" | "night";
export const TIME_OF_DAY_NAMES: readonly TimeOfDayName[] = ["dawn", "day", "sunset", "night"];

export interface Rig {
  skyZenith: string;
  skyMid: string;
  skyHorizon: string;
  sunDisc: string;
  sunLight: string;
  sunIntensity: number;
  sunElevation: number;
  sunAzimuth: number;
  ambientSky: string;
  ambientGround: string;
  ambientIntensity: number;
  shadowTint: string;
  shadowStrength: number;
  fog: string;
  fogStart: number;
  fogEnd: number;
  waterShallow: string;
  waterDeep: string;
  waterFoam: string;
  waterGlint: string;
}

export const RIG_VARS: Readonly<Record<keyof Rig, string>> = {
  skyZenith: "--world-sky-zenith",
  skyMid: "--world-sky-mid",
  skyHorizon: "--world-sky-horizon",
  sunDisc: "--world-sun-disc",
  sunLight: "--world-sun-light",
  sunIntensity: "--world-sun-intensity",
  sunElevation: "--world-sun-elevation",
  sunAzimuth: "--world-sun-azimuth",
  ambientSky: "--world-ambient-sky",
  ambientGround: "--world-ambient-ground",
  ambientIntensity: "--world-ambient-intensity",
  shadowTint: "--world-shadow-tint",
  shadowStrength: "--world-shadow-strength",
  fog: "--world-fog",
  fogStart: "--world-fog-start",
  fogEnd: "--world-fog-end",
  waterShallow: "--world-water-shallow",
  waterDeep: "--world-water-deep",
  waterFoam: "--world-water-foam",
  waterGlint: "--world-water-glint",
};

export interface Albedos {
  grass: string;
  grassShade: string;
  grassDry: string;
  sand: string;
  dirt: string;
  rock: string;
  rockShade: string;
  cliff: string;
  snow: string;
  ice: string;
  stone: string;
  stoneShade: string;
  wood: string;
  woodDark: string;
  roof: string;
  roofAlt: string;
  leaf: string;
  leafLight: string;
  leafAutumn: string;
  leafBlossom: string;
  metal: string;
  treasure: string;
  lava: string;
}

export const ALBEDO_VARS: Readonly<Record<keyof Albedos, string>> = {
  grass: "--world-grass",
  grassShade: "--world-grass-shade",
  grassDry: "--world-grass-dry",
  sand: "--world-sand",
  dirt: "--world-dirt",
  rock: "--world-rock",
  rockShade: "--world-rock-shade",
  cliff: "--world-cliff",
  snow: "--world-snow",
  ice: "--world-ice",
  stone: "--world-stone",
  stoneShade: "--world-stone-shade",
  wood: "--world-wood",
  woodDark: "--world-wood-dark",
  roof: "--world-roof",
  roofAlt: "--world-roof-alt",
  leaf: "--world-leaf",
  leafLight: "--world-leaf-light",
  leafAutumn: "--world-leaf-autumn",
  leafBlossom: "--world-leaf-blossom",
  metal: "--world-metal",
  treasure: "--world-treasure",
  lava: "--world-lava",
};

export interface PlayerColour {
  slot: number;
  colour: string;
  on: string;
  bright: string;
  name: string;
  shape: PlayerShape;
}
export type PlayerShape = "circle" | "triangle" | "square" | "diamond" | "star" | "hexagon" | "heart" | "plus";

export interface WorldPalette {
  albedos: Albedos;
  rigs: Record<TimeOfDayName, Rig>;
  players: readonly PlayerColour[];
  /** UI-language overlay colours (10.7). */
  overlay: { hover: string; ghost: string; conflict: string; locked: string; danger: string; dusk: string; cream: string; ink: string; gold: string };
}

export const DEFAULT_ALBEDOS: Albedos = {
  grass: "#86C25A",
  grassShade: "#4E9A4A",
  grassDry: "#C9C05A",
  sand: "#F0D08A",
  dirt: "#B07A4E",
  rock: "#9A8A9E",
  rockShade: "#6C5C78",
  cliff: "#B58A72",
  snow: "#F6F4FF",
  ice: "#BFE9F5",
  stone: "#CFC6D2",
  stoneShade: "#A195AB",
  wood: "#A8683C",
  woodDark: "#7A4A30",
  roof: "#D9503A",
  roofAlt: "#3E7FB8",
  leaf: "#4FA85A",
  leafLight: "#8ED06A",
  leafAutumn: "#F08A3C",
  leafBlossom: "#F6A6C0",
  metal: "#7C8AA0",
  treasure: "#FFC24B",
  lava: "#FF5A2E",
};

export const DEFAULT_RIGS: Record<TimeOfDayName, Rig> = {
  dawn: {
    skyZenith: "#3B4C8C", skyMid: "#E8A0A8", skyHorizon: "#FFD9A8", sunDisc: "#FFF0D0", sunLight: "#FFC89A",
    sunIntensity: 0.95, sunElevation: 12, sunAzimuth: 80, ambientSky: "#8FA0D8", ambientGround: "#D8A890",
    ambientIntensity: 0.7, shadowTint: "#5A5A9A", shadowStrength: 0.45, fog: "#F2C4B8", fogStart: 80, fogEnd: 440,
    waterShallow: "#6CC8C0", waterDeep: "#33508C", waterFoam: "#FFF4E8", waterGlint: "#FFE0C0",
  },
  day: {
    skyZenith: "#2F7FD8", skyMid: "#7CC0F0", skyHorizon: "#D8F0F8", sunDisc: "#FFFBEA", sunLight: "#FFF4DC",
    sunIntensity: 1.3, sunElevation: 55, sunAzimuth: 160, ambientSky: "#A8D0F0", ambientGround: "#C8D0A0",
    ambientIntensity: 0.75, shadowTint: "#3E5A9A", shadowStrength: 0.5, fog: "#CFE8F4", fogStart: 120, fogEnd: 620,
    waterShallow: "#38C0C8", waterDeep: "#1F5FA8", waterFoam: "#FFFFFF", waterGlint: "#FFFFFF",
  },
  sunset: {
    skyZenith: "#33246A", skyMid: "#E2706E", skyHorizon: "#FFB05C", sunDisc: "#FFE7A8", sunLight: "#FFD09A",
    sunIntensity: 1.45, sunElevation: 5, sunAzimuth: 322, ambientSky: "#7A5CA8", ambientGround: "#C4705A",
    ambientIntensity: 0.62, shadowTint: "#4A2E6E", shadowStrength: 0.55, fog: "#E98A6C", fogStart: 70, fogEnd: 420,
    waterShallow: "#2FA8A8", waterDeep: "#3A2E78", waterFoam: "#FFE9D0", waterGlint: "#FFC98A",
  },
  night: {
    skyZenith: "#0E0B24", skyMid: "#1E1B4A", skyHorizon: "#3A2E6A", sunDisc: "#E8EEFF", sunLight: "#A8B8FF",
    sunIntensity: 0.55, sunElevation: 40, sunAzimuth: 200, ambientSky: "#2E3470", ambientGround: "#2A2440",
    ambientIntensity: 0.85, shadowTint: "#0E0B24", shadowStrength: 0.4, fog: "#241E4A", fogStart: 50, fogEnd: 320,
    waterShallow: "#1E4A78", waterDeep: "#0E1238", waterFoam: "#C8D4FF", waterGlint: "#A8B8FF",
  },
};

export const DEFAULT_PLAYERS: readonly PlayerColour[] = [
  { slot: 1, colour: "#F04C12", on: "#1E1430", bright: "#F4703F", name: "Ember", shape: "circle" },
  { slot: 2, colour: "#FBC82A", on: "#1E1430", bright: "#FBC82A", name: "Sun", shape: "triangle" },
  { slot: 3, colour: "#74F2BE", on: "#1E1430", bright: "#74F2BE", name: "Mint", shape: "square" },
  { slot: 4, colour: "#0A7C80", on: "#FFFFFF", bright: "#4FB3B6", name: "Lagoon", shape: "diamond" },
  { slot: 5, colour: "#2FB4F8", on: "#1E1430", bright: "#2FB4F8", name: "Sky", shape: "star" },
  { slot: 6, colour: "#9866F3", on: "#1E1430", bright: "#B08BF6", name: "Grape", shape: "hexagon" },
  { slot: 7, colour: "#F27BB6", on: "#1E1430", bright: "#F27BB6", name: "Bubblegum", shape: "heart" },
  { slot: 8, colour: "#7F4708", on: "#FFFFFF", bright: "#C79A6A", name: "Cocoa", shape: "plus" },
];

export const DEFAULT_PALETTE: WorldPalette = {
  albedos: DEFAULT_ALBEDOS,
  rigs: DEFAULT_RIGS,
  players: DEFAULT_PLAYERS,
  overlay: {
    hover: "#FFFFFF",
    ghost: "#B9A6F0",
    conflict: "#FF8A80",
    locked: "#A99BBD",
    danger: "#FF8A80",
    dusk: "#1E1430",
    cream: "#FFF6E9",
    ink: "#2B1A3F",
    gold: "#FFC24B",
  },
};

export function playerColour(palette: WorldPalette, slot: number): PlayerColour {
  return palette.players[(Math.max(1, Math.min(8, Math.round(slot))) - 1) % palette.players.length] as PlayerColour;
}

// ---------------------------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------------------------

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.trim().replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = Number.parseInt(full.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [1, 0, 1];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(c: Rgb): string {
  const to = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0");
  return `#${to(c[0])}${to(c[1])}${to(c[2])}`.toUpperCase();
}

export function mixRgb(a: Rgb, b: Rgb, t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function mixHex(a: string, b: string, t: number): string {
  return rgbToHex(mixRgb(hexToRgb(a), hexToRgb(b), t));
}

/**
 * The world's own water colour (`environment.waterColour`, set by a re-theme) over the time-of-day
 * rig: shallow is the colour itself lit a little, deep sinks towards the rig's deep tone so dusk
 * and night still darken it. Absent or malformed: the rig unchanged.
 */
export function withWaterColour<R extends { waterShallow: string; waterDeep: string }>(rig: R, colour: string | undefined): R {
  if (!colour || !/^#[0-9a-f]{6}$/i.test(colour)) return rig;
  return { ...rig, waterShallow: mixHex(colour, rig.waterShallow, 0.25), waterDeep: mixHex(colour, rig.waterDeep, 0.55) };
}

export function scaleRgb(a: Rgb, s: number): [number, number, number] {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function lighten(a: Rgb, t: number): [number, number, number] {
  return mixRgb(a, [1, 1, 1], t);
}

/** Lerp two rigs: colours in sRGB, numbers linearly, azimuth along the shortest arc. */
export function lerpRig(a: Rig, b: Rig, t: number): Rig {
  const out = { ...a } as Record<keyof Rig, string | number>;
  for (const key of Object.keys(a) as (keyof Rig)[]) {
    const va = a[key];
    const vb = b[key];
    if (typeof va === "number" && typeof vb === "number") {
      if (key === "sunAzimuth") {
        let d = ((vb - va + 540) % 360) - 180;
        if (d === -180) d = 180;
        out[key] = (va + d * t + 360) % 360;
      } else {
        out[key] = va + (vb - va) * t;
      }
    } else if (typeof va === "string" && typeof vb === "string") {
      out[key] = mixHex(va, vb, t);
    }
  }
  return out as unknown as Rig;
}

/** Rig keys by hour: dawn 6, day 12, sunset 18.5, night 22 (wraps). */
const RIG_HOURS: readonly [number, TimeOfDayName][] = [
  [6, "dawn"],
  [12, "day"],
  [18.5, "sunset"],
  [22, "night"],
];

/** Named rig nearest to an hour (used for UI copy such as "Lighting the sunset…"). */
export function nearestRigName(hour: number): TimeOfDayName {
  let best: TimeOfDayName = "sunset";
  let bestD = Infinity;
  for (const [h, name] of RIG_HOURS) {
    const d = Math.min(Math.abs(hour - h), 24 - Math.abs(hour - h));
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

/** Rig for an hour in [0, 24): exact at the four key hours, blended between them. */
export function rigForHour(palette: WorldPalette, hour: number): Rig {
  const h = ((hour % 24) + 24) % 24;
  const keys = RIG_HOURS;
  for (let k = 0; k < keys.length; k++) {
    const [h0, n0] = keys[k] as [number, TimeOfDayName];
    const [h1raw, n1] = keys[(k + 1) % keys.length] as [number, TimeOfDayName];
    const h1 = k + 1 === keys.length ? h1raw + 24 : h1raw;
    const hh = h < h0 && k + 1 === keys.length ? h + 24 : h;
    if (hh >= h0 && hh <= h1) {
      // Hold each rig for a while around its key hour so the named looks are reachable.
      const span = h1 - h0;
      const hold = Math.min(1.25, span * 0.3);
      const t = Math.max(0, Math.min(1, (hh - h0 - hold) / Math.max(0.001, span - 2 * hold)));
      return lerpRig(palette.rigs[n0], palette.rigs[n1], t);
    }
  }
  // h between 0 and 6 falls in the night -> dawn segment (handled above via wrap); fallback:
  return palette.rigs[nearestRigName(h)];
}

// ---------------------------------------------------------------------------------------------
// CSS reading
// ---------------------------------------------------------------------------------------------

function readVar(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim().replace(/^"|"$/g, "");
}

/** Read albedos, rigs and player colours from the live token stylesheet. Falls back per value. */
export function readPaletteFromCss(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): WorldPalette {
  if (!doc?.body) return DEFAULT_PALETTE;
  const probe = doc.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.display = "none";
  doc.body.appendChild(probe);
  try {
    const rigs = {} as Record<TimeOfDayName, Rig>;
    for (const name of TIME_OF_DAY_NAMES) {
      probe.setAttribute("data-time-of-day", name);
      const style = getComputedStyle(probe);
      const rig = { ...DEFAULT_RIGS[name] } as Record<keyof Rig, string | number>;
      for (const key of Object.keys(RIG_VARS) as (keyof Rig)[]) {
        const raw = readVar(style, RIG_VARS[key]);
        if (!raw) continue;
        const fallback = DEFAULT_RIGS[name][key];
        if (typeof fallback === "number") {
          const n = Number.parseFloat(raw);
          if (Number.isFinite(n)) rig[key] = n;
        } else if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
          rig[key] = raw.toUpperCase();
        }
      }
      rigs[name] = rig as unknown as Rig;
    }
    probe.removeAttribute("data-time-of-day");
    const style = getComputedStyle(probe);
    const albedos = { ...DEFAULT_ALBEDOS };
    for (const key of Object.keys(ALBEDO_VARS) as (keyof Albedos)[]) {
      const raw = readVar(style, ALBEDO_VARS[key]);
      if (/^#[0-9a-fA-F]{6}$/.test(raw)) albedos[key] = raw.toUpperCase();
    }
    const players = DEFAULT_PLAYERS.map((p) => {
      const colour = readVar(style, `--player-${p.slot}`);
      const on = readVar(style, `--player-${p.slot}-on`);
      const bright = readVar(style, `--player-${p.slot}-bright`);
      const name = readVar(style, `--player-${p.slot}-name`);
      const shape = readVar(style, `--player-${p.slot}-shape`) as PlayerShape;
      return {
        slot: p.slot,
        colour: /^#[0-9a-fA-F]{6}$/.test(colour) ? colour.toUpperCase() : p.colour,
        on: /^#[0-9a-fA-F]{6}$/.test(on) ? on.toUpperCase() : p.on,
        bright: /^#[0-9a-fA-F]{6}$/.test(bright) ? bright.toUpperCase() : p.bright,
        name: name || p.name,
        shape: shape || p.shape,
      };
    });
    return { albedos, rigs, players, overlay: DEFAULT_PALETTE.overlay };
  } finally {
    probe.remove();
  }
}
