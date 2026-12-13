/**
 * World palettes per theme. `medieval` is exactly the `--world-*` tokens in
 * apps/web/src/styles/tokens.css (spec 10.3/10.5); the other themes are re-skins that keep the same
 * value structure (light/shade pairs, one warm accent) so remixed worlds stay readable at sunset.
 */
import { z } from "zod";
import type { MaterialDef, MaterialSlot } from "../mesh/types.js";

export const THEMES = ["medieval", "scifi", "underwater", "tropical", "winter"] as const;
export const Theme = z.enum(THEMES);
export type Theme = z.infer<typeof Theme>;

export interface Palette {
  stone: string;
  stoneShade: string;
  plaster: string;
  wood: string;
  woodDark: string;
  roof: string;
  roofAlt: string;
  leaf: string;
  leafLight: string;
  leafAutumn: string;
  blossom: string;
  metal: string;
  treasure: string;
  glow: string;
  window: string;
  door: string;
  grass: string;
  grassShade: string;
  dirt: string;
  sand: string;
  rock: string;
  rockShade: string;
  cliff: string;
  snow: string;
  ice: string;
  water: string;
  cream: string;
  ink: string;
  banner: string;
  crystal: string;
  lava: string;
  accent: string;
}

const MEDIEVAL: Palette = {
  stone: "#CFC6D2",
  stoneShade: "#A195AB",
  plaster: "#F3E3C8",
  wood: "#A8683C",
  woodDark: "#7A4A30",
  roof: "#D9503A",
  roofAlt: "#3E7FB8",
  leaf: "#4FA85A",
  leafLight: "#8ED06A",
  leafAutumn: "#F08A3C",
  blossom: "#F6A6C0",
  metal: "#7C8AA0",
  treasure: "#FFC24B",
  glow: "#FFC24B",
  window: "#3A2E58",
  door: "#4A2E3E",
  grass: "#86C25A",
  grassShade: "#4E9A4A",
  dirt: "#B07A4E",
  sand: "#F0D08A",
  rock: "#9A8A9E",
  rockShade: "#6C5C78",
  cliff: "#B58A72",
  snow: "#F6F4FF",
  ice: "#BFE9F5",
  water: "#2FA8A8",
  cream: "#FFF0DC",
  ink: "#1E1430",
  banner: "#D9503A",
  crystal: "#B08BF6",
  lava: "#FF5A2E",
  accent: "#FFC24B",
};

export const PALETTES: Readonly<Record<Theme, Palette>> = {
  medieval: MEDIEVAL,
  scifi: {
    ...MEDIEVAL,
    stone: "#C9D2E3",
    stoneShade: "#8792AB",
    plaster: "#E8EDF6",
    wood: "#5A6382",
    woodDark: "#3C4360",
    roof: "#7B61FF",
    roofAlt: "#2FB4F8",
    leaf: "#5FD8E8",
    leafLight: "#A8F4FF",
    leafAutumn: "#FF8AD8",
    metal: "#9AA6BE",
    glow: "#5FF2E8",
    window: "#5FF2E8",
    door: "#3C4360",
    grass: "#8AB8A8",
    dirt: "#6E7488",
    banner: "#7B61FF",
    crystal: "#5FF2E8",
    accent: "#FF7AD9",
  },
  underwater: {
    ...MEDIEVAL,
    stone: "#EDC2B0",
    stoneShade: "#C08A8A",
    plaster: "#F8E8D6",
    wood: "#C8A27A",
    woodDark: "#8C6A58",
    roof: "#FF7F6E",
    roofAlt: "#2FB4A8",
    leaf: "#2FA88A",
    leafLight: "#7FD8A0",
    leafAutumn: "#FF9E6E",
    blossom: "#FF9EC8",
    metal: "#7FA8B8",
    glow: "#9BFFE0",
    window: "#2E5A78",
    door: "#5A3A58",
    grass: "#5FB8A0",
    dirt: "#D8B890",
    banner: "#FF7F6E",
    crystal: "#9BFFE0",
    accent: "#FFD36E",
  },
  tropical: {
    ...MEDIEVAL,
    stone: "#F0D9B0",
    stoneShade: "#C8A878",
    plaster: "#FFF0DC",
    wood: "#B07A4E",
    woodDark: "#7A4A30",
    roof: "#E2A84B",
    roofAlt: "#2FB4A8",
    leaf: "#3FAF5A",
    leafLight: "#9BE06A",
    blossom: "#F27BB6",
    banner: "#F27BB6",
    accent: "#F27BB6",
  },
  winter: {
    ...MEDIEVAL,
    stone: "#D8D8EA",
    stoneShade: "#A8A4C4",
    plaster: "#EDE7F2",
    wood: "#8A5A3C",
    woodDark: "#5E3C2C",
    roof: "#3E7FB8",
    roofAlt: "#8A5AA8",
    leaf: "#2E7F5E",
    leafLight: "#5FA88A",
    grass: "#E8EAF6",
    grassShade: "#C8CCE4",
    banner: "#3E7FB8",
    accent: "#FFC24B",
  },
};

export function palette(theme: Theme = "medieval"): Palette {
  return PALETTES[theme];
}

// ------------------------------------------------------------------------------------------------
// Material factories (spec 10.5 finishes: Matte, Shiny, Glowing)
// ------------------------------------------------------------------------------------------------

export function matte(slot: MaterialSlot | null, colour: string): MaterialDef {
  return { slot, colour, roughness: 1, metalness: 0 };
}
export function shiny(slot: MaterialSlot | null, colour: string, metalness = 0.6): MaterialDef {
  return { slot, colour, roughness: 0.35, metalness };
}
export function glowing(slot: MaterialSlot | null, colour: string, intensity = 1.5): MaterialDef {
  return { slot, colour, roughness: 1, metalness: 0, emissive: { colour, intensity } };
}
export function translucent(slot: MaterialSlot | null, colour: string, opacity: number): MaterialDef {
  return { slot, colour, roughness: 0.35, metalness: 0, opacity };
}
