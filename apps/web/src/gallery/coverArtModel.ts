/**
 * Designed fallback cover art (no picture yet): a deterministic little landscape drawn from the
 * world's data ({@link CoverLook}: time of day, sky, weather, theme, terrain kind, landmark motif)
 * and seeded by the release / world id, so the same game always gets the same picture and two games
 * rarely look alike. Pure: this module only computes shapes and colours; `CoverArt.tsx` draws them.
 *
 * Canvas: 320 x 180 (16:9). Layers: sky gradient, sun or moon (+ stars at night, clouds by day),
 * far hills, the land (an island on water, a floating island, or rolling flat land), the landmark on
 * the land's high point, scattered trees, a dragon in the sky, weather, and a dusk / night tint.
 */
import type { CoverLook, CoverMotif } from "@buildparty/protocol";
import { DEFAULT_ALBEDOS, DEFAULT_PALETTE, mixHex, rigForHour } from "../engine/palette";

export const ART_W = 320;
export const ART_H = 180;

export type Phase = "night" | "dawn" | "day" | "dusk";
export type TreeKind = "pine" | "snowPine" | "palm" | "crystal" | "kelp";

export interface ArtTree {
  x: number;
  y: number;
  s: number;
}

export interface CoverArtModel {
  phase: Phase;
  sky: { top: string; mid: string; bottom: string };
  sun: { x: number; y: number; r: number; colour: string; glow: string } | null;
  moon: { x: number; y: number; r: number; colour: string } | null;
  stars: [number, number, number][];
  clouds: { x: number; y: number; w: number; colour: string }[];
  farHills: { path: string; colour: string };
  /** Shade: a soft horizontal ramp on the slope away from the light, from `shadeFrom` (none) to `shadeTo` (full). */
  land: { path: string; colour: string; shade: string; shadeFrom: number; shadeTo: number; beach: string | null; beachColour: string; under: string | null; underColour: string };
  water: { y: number; colour: string; deep: string; glint: string; waves: string } | null;
  landmark: { motif: CoverMotif; x: number; y: number; scale: number };
  trees: ArtTree[];
  treeKind: TreeKind;
  leaf: string;
  dragon: { x: number; y: number; s: number; flip: boolean; colour: string } | null;
  sparkle: boolean;
  weather: CoverLook["weather"];
  tint: { colour: string; opacity: number };
  colours: { stone: string; stoneShade: string; roof: string; roofAlt: string; wood: string; woodDark: string; gold: string; metal: string; flag: string; window: string };
}

const DEFAULT_SKY = { zenith: "#5FA8E8", horizon: "#CFE8F7" };

/** FNV-1a then mulberry32: a small deterministic PRNG per seed. */
export function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function phaseOf(hour: number): Phase {
  if (hour < 5 || hour >= 21) return "night";
  if (hour < 8) return "dawn";
  if (hour < 17) return "day";
  return "dusk";
}

/** A look for a game we know nothing about (no data yet): a calm island at a seeded time of day. */
export function neutralLook(rnd: () => number): CoverLook {
  const hours = [10, 11, 15, 7.5, 18.2];
  return { v: 1, zenith: DEFAULT_SKY.zenith, horizon: DEFAULT_SKY.horizon, timeOfDay: hours[Math.floor(rnd() * hours.length)]!, weather: "clear", theme: "medieval", terrain: "island", water: null, mode: "sandbox", motif: "none", extras: ["trees"] };
}

const THEME_LAND: Record<CoverLook["theme"], { land: string; shade: string; beach: string | null; tree: TreeKind; leaf: string }> = {
  medieval: { land: DEFAULT_ALBEDOS.grass, shade: DEFAULT_ALBEDOS.grassShade, beach: DEFAULT_ALBEDOS.sand, tree: "pine", leaf: DEFAULT_ALBEDOS.leaf },
  tropical: { land: "#7CC864", shade: "#3F9A55", beach: "#F6DC9A", tree: "palm", leaf: "#3FA860" },
  winter: { land: DEFAULT_ALBEDOS.snow, shade: "#C9CDE8", beach: null, tree: "snowPine", leaf: "#3E7F62" },
  scifi: { land: "#9A8CC4", shade: "#5F5290", beach: "#C8C0E6", tree: "crystal", leaf: "#6FE0E8" },
  underwater: { land: "#E8D49A", shade: "#B89A6A", beach: null, tree: "kelp", leaf: "#3FAF8A" },
};

const f = (n: number) => Math.round(n * 10) / 10;

/** Smooth seeded ridge: y at x for a hill whose top is near `peakX`. */
function ridge(rnd: () => number, x0: number, x1: number, baseY: number, height: number, peakX: number, steps = 24): [number, number][] {
  const p1 = rnd() * Math.PI * 2, p2 = rnd() * Math.PI * 2;
  const pts: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const x = x0 + ((x1 - x0) * i) / steps;
    const u = (x - x0) / (x1 - x0); // 0..1 across the land
    const edge = Math.sin(Math.PI * u); // 0 at the shores
    const hump = Math.exp(-Math.pow((x - peakX) / ((x1 - x0) * 0.28), 2));
    const wobble = 0.08 * Math.sin(u * 9 + p1) + 0.05 * Math.sin(u * 17 + p2);
    pts.push([x, baseY - height * Math.max(0, Math.pow(edge, 0.7) * (0.45 + 0.55 * hump) + wobble * edge)]);
  }
  return pts;
}

const pathOf = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${f(x)} ${f(y)}`).join(" ");

function heightAt(pts: [number, number][], x: number): number {
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1]!, [bx, by] = pts[i]!;
    if (x >= ax && x <= bx) return ay + ((by - ay) * (x - ax)) / Math.max(1e-6, bx - ax);
  }
  return pts[pts.length - 1]![1];
}

/** The art for `look` (null = nothing known: a neutral island), seeded by `seed`. */
export function coverArt(look: CoverLook | null | undefined, seed: string): CoverArtModel {
  const rnd = seededRandom(seed || "build-party");
  const L = look ?? neutralLook(rnd);
  const rig = rigForHour(DEFAULT_PALETTE, L.timeOfDay);
  const phase = phaseOf(L.timeOfDay);
  const customSky = L.zenith.toUpperCase() !== DEFAULT_SKY.zenith || L.horizon.toUpperCase() !== DEFAULT_SKY.horizon;
  const top = customSky ? L.zenith : rig.skyZenith;
  const bottom = customSky ? L.horizon : rig.skyHorizon;
  const sky = { top, mid: customSky ? mixHex(top, bottom, 0.5) : rig.skyMid, bottom };
  const theme = THEME_LAND[L.theme] ?? THEME_LAND.medieval;
  const weathered = L.weather !== "clear";

  // Sun / moon / stars / clouds.
  const side = rnd() < 0.5 ? -1 : 1;
  let sun: CoverArtModel["sun"] = null, moon: CoverArtModel["moon"] = null;
  const stars: [number, number, number][] = [];
  if (phase === "night") {
    moon = { x: f(160 + side * (70 + rnd() * 50)), y: f(30 + rnd() * 18), r: 9, colour: "#F4F1FF" };
    for (let i = 0; i < 34; i++) stars.push([f(rnd() * ART_W), f(rnd() * 92), f(0.5 + rnd() * 0.9)]);
  } else if (!weathered || L.weather === "fog") {
    const low = phase === "dawn" || phase === "dusk";
    sun = { x: f(160 + side * (60 + rnd() * 70)), y: f(low ? 92 + rnd() * 8 : 28 + rnd() * 16), r: low ? 15 : 11, colour: rig.sunDisc, glow: rig.sunLight };
  }
  const clouds: CoverArtModel["clouds"] = [];
  const nClouds = weathered ? 5 : phase === "night" ? 1 : 2 + Math.floor(rnd() * 2);
  const cloudColour = weathered ? mixHex(sky.mid, "#8C8CA0", 0.45) : mixHex("#FFFFFF", sky.bottom, phase === "day" ? 0.1 : 0.45);
  for (let i = 0; i < nClouds; i++) clouds.push({ x: f(20 + rnd() * 280), y: f(18 + rnd() * 40), w: f(36 + rnd() * 40), colour: cloudColour });

  // Land.
  const floating = L.terrain === "floatingIsland";
  const flat = L.terrain === "flat";
  const waterY = 124;
  const cx = 160 + (rnd() - 0.5) * 50;
  const halfW = flat ? 200 : floating ? 96 + rnd() * 14 : 112 + rnd() * 20;
  const x0 = flat ? -20 : cx - halfW, x1 = flat ? ART_W + 20 : cx + halfW;
  const baseY = floating ? 104 : flat ? 132 : waterY + 2;
  const peakX = cx + (rnd() - 0.5) * halfW * 0.5;
  const height = flat ? 22 + rnd() * 8 : floating ? 34 + rnd() * 10 : 46 + rnd() * 14;
  const pts = ridge(rnd, x0, x1, baseY, height, peakX);
  if (flat) {
    pts[0] = [x0, pts[0]![1] - 10];
    pts[pts.length - 1] = [x1, pts[pts.length - 1]![1] - 10];
  }
  // An island ends at the waterline (the sea is drawn behind it); flat land runs off the bottom.
  const bottomY = floating ? baseY : flat ? ART_H + 2 : baseY + 3;
  const landPath = `${pathOf(pts)} L${f(x1)} ${bottomY} L${f(x0)} ${bottomY} Z`;
  // Shade: the slope away from the sun (the right side at night) darkens gradually towards its shore.
  const lightLeft = sun ? sun.x < 160 : moon ? moon.x < 160 : true;
  const shadeFrom = f(peakX - (lightLeft ? -1 : 1) * halfW * 0.1);
  const shadeTo = f(lightLeft ? x1 : x0);
  const beach = !floating && !flat && theme.beach ? `M${f(x0 - 4)} ${baseY + 1} Q${f(cx)} ${baseY - 7} ${f(x1 + 4)} ${baseY + 1} Z` : null;
  const under = floating ? `M${f(x0)} ${baseY} Q${f(cx - halfW * 0.4)} ${baseY + 26} ${f(cx - 6)} ${baseY + 58} L${f(cx + 4)} ${baseY + 62} Q${f(cx + halfW * 0.45)} ${baseY + 24} ${f(x1)} ${baseY} Z` : null;
  const farPts = ridge(rnd, -30, ART_W + 30, flat ? 118 : 120, 14 + rnd() * 10, 40 + rnd() * 240, 16);
  // Behind a floating island: a soft sea of cloud far below instead of hills.
  const farHills = floating
    ? { path: `${pathOf(ridge(rnd, -30, ART_W + 30, 168, 10, 160, 16))} L${ART_W + 30} ${ART_H} L-30 ${ART_H} Z`, colour: mixHex("#FFFFFF", sky.bottom, 0.45) }
    : { path: `${pathOf(farPts)} L${ART_W + 30} ${ART_H} L-30 ${ART_H} Z`, colour: mixHex(theme.shade, sky.bottom, 0.62) };

  const waterColour = L.water ?? rig.waterShallow;
  const water = floating
    ? null
    : {
        y: flat ? 150 : waterY,
        colour: waterColour,
        deep: mixHex(waterColour, rig.waterDeep, 0.6),
        glint: rig.waterGlint,
        waves: Array.from({ length: 4 }, (_, i) => {
          const y = (flat ? 156 : waterY + 10) + i * 12;
          const off = rnd() * 40;
          return `M${f(-10 + off)} ${y} q10 -3 20 0 t20 0 M${f(150 + off)} ${y + 4} q10 -3 20 0 t20 0`;
        }).join(" "),
      };

  // Landmark on the high point (a ship sails beside the island instead).
  let top0 = pts[0]!;
  for (const p of pts) if (p[1] < top0[1]) top0 = p;
  const scale = flat ? 0.9 : floating ? 0.8 : 1;
  let landmark: CoverArtModel["landmark"] = { motif: L.motif, x: f(top0[0]), y: f(top0[1] + 2), scale };
  if (L.motif === "ship" && water) {
    const sx = cx + side * (halfW + 26) > 300 || cx + side * (halfW + 26) < 20 ? cx - side * (halfW * 0.2) : cx + side * (halfW + 26);
    landmark = { motif: "ship", x: f(Math.min(296, Math.max(24, sx))), y: f(water.y + 14), scale: 0.9 };
  }

  // Trees: a forest on the hill, a few along the slopes otherwise (never on top of the landmark).
  const trees: ArtTree[] = [];
  const nTrees = L.motif === "forest" ? 16 : L.extras.includes("trees") || L.motif === "none" ? 7 + Math.floor(rnd() * 4) : 2;
  const clear = L.motif === "forest" || L.motif === "none" ? 0 : 34 * scale;
  for (let i = 0, tries = 0; i < nTrees && tries < 80; tries++) {
    const x = x0 + 14 + rnd() * (x1 - x0 - 28);
    if (x < 6 || x > ART_W - 6 || Math.abs(x - landmark.x) < clear) continue;
    trees.push({ x: f(x), y: f(heightAt(pts, x) + 2.5), s: f((L.motif === "forest" ? 0.8 : 0.65) + rnd() * 0.5) });
    i++;
  }
  trees.sort((a, b) => a.y - b.y);

  const dragon = L.extras.includes("dragon") ? { x: f(160 - side * (70 + rnd() * 40)), y: f(36 + rnd() * 18), s: 1, flip: side > 0, colour: mixHex(sky.top, "#1A1030", 0.55) } : null;

  const tint = phase === "night" ? { colour: "#151238", opacity: 0.42 } : phase === "dusk" ? { colour: "#5A2E6E", opacity: 0.16 } : phase === "dawn" ? { colour: "#6A4A8E", opacity: 0.1 } : { colour: "#000000", opacity: 0 };
  const scifi = L.theme === "scifi";
  return {
    phase,
    sky,
    sun,
    moon,
    stars,
    clouds,
    farHills,
    land: { path: landPath, colour: theme.land, shade: theme.shade, shadeFrom, shadeTo, beach, beachColour: theme.beach ?? theme.land, under, underColour: mixHex(DEFAULT_ALBEDOS.cliff, DEFAULT_ALBEDOS.rockShade, 0.4) },
    water,
    landmark,
    trees,
    treeKind: theme.tree,
    leaf: theme.leaf,
    dragon,
    sparkle: L.extras.includes("sparkle") || L.motif === "treasure",
    weather: L.weather,
    tint,
    colours: {
      stone: scifi ? "#DDE3F2" : DEFAULT_ALBEDOS.stone,
      stoneShade: scifi ? "#9AA6C8" : DEFAULT_ALBEDOS.stoneShade,
      roof: scifi ? "#6FE0E8" : DEFAULT_ALBEDOS.roof,
      roofAlt: DEFAULT_ALBEDOS.roofAlt,
      wood: DEFAULT_ALBEDOS.wood,
      woodDark: DEFAULT_ALBEDOS.woodDark,
      gold: DEFAULT_ALBEDOS.treasure,
      metal: DEFAULT_ALBEDOS.metal,
      flag: "#FF6B5B",
      window: phase === "night" || phase === "dusk" ? "#FFD27A" : "#3A2E5A",
    },
  };
}
