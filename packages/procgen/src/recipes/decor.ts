/**
 * Decoration kit: the low-poly species the world decoration layer scatters (trees, bushes, ground
 * cover, rocks, logs, biome specials and small landmarks). Each species is ONE instanced prototype
 * mesh, authored around the local origin with its base at y = 0 (the instance is grounded there).
 *
 * `DECOR_INFO` is the contract the decoration planner (`decor/plan.ts`), the server and the client
 * rely on: footprint radius, height, collider and render hints per species. The meshes live in
 * `decorMesh` (same flat-shaded chunky style and palette as the rest of the library).
 */
import { z } from "zod";
import type { MeshBuilder } from "../mesh/builder.js";
import { blob } from "../mesh/primitives.js";
import { defineRecipe, Scale } from "./define.js";
import { type Theme, Theme as ThemeSchema, palette } from "./palette.js";
import type { AssetSpec } from "./types.js";
import { plantMesh, rockMesh, vegMats } from "./vegetation.js";
import { decorSpeciesMesh } from "./decor-meshes.js";

export const DECOR_SPECIES = [
  // trees
  "oak", "round-tree", "birch", "pine", "tall-pine", "snowy-pine", "dead-tree", "charred-tree", "palm", "jungle-tree",
  "blossom-tree", "autumn-tree", "willow", "spooky-tree", "giant-mushroom", "candy-tree", "crystal-tree", "saguaro", "banana-plant", "kelp",
  // bushes
  "bush", "berry-bush", "hibiscus", "snowy-bush", "dry-bush", "fern", "reeds", "tall-grass", "coral",
  // ground cover
  "grass-tuft", "flowers", "mushrooms", "glow-shrooms", "shells", "coconuts", "pebbles", "dry-grass", "snow-tuft",
  // rocks
  "rock", "boulder", "mossy-boulder", "sandstone", "basalt", "frozen-rock", "ice-shard", "crystal", "lava-rock", "flat-stone",
  // logs
  "log", "stump", "driftwood",
  // specials
  "snowman", "bones", "tiki-torch", "hay-bale", "fence", "scarecrow", "antenna", "cargo-crate", "vent", "pumpkin", "gravestone", "lantern", "cactus-barrel",
  // landmarks
  "campfire", "well", "ruined-arch", "signpost", "rowboat", "standing-stones", "tent",
] as const;
export type DecorSpecies = (typeof DECOR_SPECIES)[number];
export const DecorSpeciesSchema = z.enum(DECOR_SPECIES);

export type DecorCategory = "tree" | "bush" | "ground" | "rock" | "log" | "special" | "landmark";

export interface DecorSpeciesInfo {
  label: string;
  category: DecorCategory;
  /** Approximate height at scale 1 (m). */
  height: number;
  /** Footprint radius at scale 1 (m): spacing and keep-out checks use it. */
  radius: number;
  /**
   * Simple collision at scale 1: a vertical prism (`trunk` = narrow, `solid` = the whole footprint),
   * from the ground up to `height`. Null = walk-through (grass, flowers, bushes, small rocks).
   */
  collider: { kind: "trunk" | "solid"; radius: number; height: number } | null;
  /** Cast shadows (big things only: shadows double the draw calls). */
  shadows: boolean;
  /** Beyond this camera distance (m) the instances are not drawn. Null = always (LODs only). */
  cullDistance: number | null;
}

const tree = (label: string, height: number, trunk = 0.35): DecorSpeciesInfo => ({ label, category: "tree", height, radius: Math.max(1.2, height * 0.28), collider: { kind: "trunk", radius: trunk, height: Math.min(height, 4) }, shadows: true, cullDistance: null });
const bush = (label: string, height: number, radius: number): DecorSpeciesInfo => ({ label, category: "bush", height, radius, collider: null, shadows: height > 1, cullDistance: 160 });
const ground = (label: string, radius = 0.4, cull = 85): DecorSpeciesInfo => ({ label, category: "ground", height: 0.4, radius, collider: null, shadows: false, cullDistance: cull });
const rock = (label: string, height: number, radius: number, solid = true): DecorSpeciesInfo => ({ label, category: "rock", height, radius, collider: solid ? { kind: "solid", radius: radius * 0.8, height } : null, shadows: height > 0.8, cullDistance: solid ? null : 110 });
const special = (label: string, height: number, radius: number, solid = true, cull: number | null = 200): DecorSpeciesInfo => ({ label, category: "special", height, radius, collider: solid ? { kind: "solid", radius: radius * 0.7, height } : null, shadows: height > 1, cullDistance: cull });
const landmark = (label: string, height: number, radius: number): DecorSpeciesInfo => ({ label, category: "landmark", height, radius, collider: { kind: "solid", radius: radius * 0.75, height }, shadows: true, cullDistance: null });

export const DECOR_INFO: Readonly<Record<DecorSpecies, DecorSpeciesInfo>> = {
  oak: tree("Oak", 6, 0.4),
  "round-tree": tree("Round tree", 5, 0.3),
  birch: tree("Birch", 7, 0.22),
  pine: tree("Pine", 7, 0.3),
  "tall-pine": tree("Tall pine", 10, 0.35),
  "snowy-pine": tree("Snowy pine", 7, 0.3),
  "dead-tree": tree("Dead tree", 5, 0.3),
  "charred-tree": tree("Charred tree", 5, 0.3),
  palm: tree("Palm", 7, 0.3),
  "jungle-tree": tree("Jungle tree", 9, 0.55),
  "blossom-tree": tree("Blossom tree", 5, 0.3),
  "autumn-tree": tree("Autumn tree", 6, 0.38),
  willow: tree("Willow", 6, 0.4),
  "spooky-tree": tree("Spooky tree", 6, 0.35),
  "giant-mushroom": tree("Giant mushroom", 5, 0.4),
  "candy-tree": tree("Candy tree", 4.5, 0.25),
  "crystal-tree": tree("Crystal spire", 6, 0.4),
  saguaro: tree("Saguaro cactus", 4, 0.35),
  "banana-plant": { ...tree("Banana plant", 3.5, 0.2), radius: 1.2 },
  // Tall swaying stalks (a kelp forest's canopy); close-packed, walk-through, no shadows (thin).
  kelp: { ...tree("Kelp", 9, 0.2), radius: 1.5, collider: null, shadows: false, cullDistance: 220 },
  bush: bush("Bush", 1.2, 1.0),
  "berry-bush": bush("Berry bush", 1.1, 0.9),
  hibiscus: bush("Hibiscus", 1.3, 0.9),
  "snowy-bush": bush("Snowy bush", 1.0, 0.9),
  "dry-bush": bush("Dry bush", 0.8, 0.7),
  fern: bush("Fern", 0.9, 0.8),
  reeds: bush("Reeds", 1.6, 0.6),
  "tall-grass": bush("Tall grass", 1.0, 0.5),
  coral: bush("Coral", 1.6, 0.9),
  "grass-tuft": ground("Grass tuft", 0.35, 70),
  flowers: ground("Wildflowers", 0.45, 80),
  mushrooms: ground("Mushrooms", 0.45, 85),
  "glow-shrooms": ground("Glow mushrooms", 0.45, 120),
  shells: ground("Shells", 0.35, 70),
  coconuts: ground("Coconuts", 0.4, 80),
  pebbles: ground("Pebbles", 0.5, 80),
  "dry-grass": ground("Dry grass", 0.4, 70),
  "snow-tuft": ground("Snowy grass", 0.4, 70),
  rock: rock("Rock", 0.7, 0.8, false),
  boulder: rock("Boulder", 2.2, 2.0),
  "mossy-boulder": rock("Mossy boulder", 2.0, 1.8),
  sandstone: rock("Sandstone", 3.0, 2.0),
  basalt: rock("Basalt columns", 3.0, 1.5),
  "frozen-rock": rock("Frozen rock", 1.6, 1.4),
  "ice-shard": rock("Ice shards", 2.4, 1.0),
  crystal: rock("Crystal cluster", 1.9, 0.9),
  "lava-rock": rock("Lava rock", 1.4, 1.3),
  "flat-stone": rock("Flat stone", 0.2, 0.7, false),
  log: { label: "Fallen log", category: "log", height: 0.7, radius: 1.8, collider: { kind: "solid", radius: 0.6, height: 0.6 }, shadows: true, cullDistance: 200 },
  stump: { label: "Tree stump", category: "log", height: 0.6, radius: 0.6, collider: { kind: "solid", radius: 0.45, height: 0.6 }, shadows: false, cullDistance: 150 },
  driftwood: { label: "Driftwood", category: "log", height: 0.4, radius: 1.4, collider: null, shadows: false, cullDistance: 120 },
  snowman: special("Snowman", 2.0, 0.7),
  bones: special("Old bones", 0.6, 1.0, false, 120),
  "tiki-torch": special("Tiki torch", 2.2, 0.25, true, null),
  "hay-bale": special("Hay bale", 1.0, 0.8),
  fence: special("Fence", 1.0, 1.6, true, 160),
  scarecrow: special("Scarecrow", 2.2, 0.5),
  antenna: special("Antenna", 4.5, 0.6),
  "cargo-crate": special("Cargo crate", 1.4, 0.9),
  vent: special("Glowing vent", 0.6, 0.9, false, null),
  pumpkin: special("Pumpkin", 0.6, 0.5, false, 120),
  gravestone: special("Gravestone", 1.1, 0.5),
  lantern: special("Lantern post", 2.2, 0.3, true, null),
  "cactus-barrel": special("Barrel cactus", 0.8, 0.5, false, 140),
  campfire: landmark("Campfire", 1.0, 1.9),
  well: landmark("Old well", 3.2, 1.4),
  // walk-through: a solid prism would block the archway (the pillars are thin)
  "ruined-arch": { ...landmark("Ruined arch", 6.4, 3.0), collider: null },
  signpost: landmark("Signpost", 2.4, 0.5),
  rowboat: landmark("Rowboat", 0.9, 1.8),
  // walk-through: a solid prism would fill the whole circle
  "standing-stones": { ...landmark("Standing stones", 3.5, 4.0), collider: null },
  tent: landmark("Tent", 1.9, 2.0),
};

/** Fallback mesh used until / unless `decorSpeciesMesh` models a species. */
function fallbackMesh(b: MeshBuilder, species: DecorSpecies, theme: Theme): void {
  const V = vegMats(palette(theme));
  const info = DECOR_INFO[species];
  switch (info.category) {
    case "tree":
      plantMesh(b, species === "palm" ? "palm" : species.includes("pine") ? "pine" : species === "birch" ? "birch" : species === "saguaro" ? "cactus" : species === "kelp" ? "kelp" : "oak", V, theme);
      return;
    case "bush":
      plantMesh(b, species === "coral" ? "coral" : "bush", V, theme);
      return;
    case "ground":
      plantMesh(b, species === "mushrooms" || species === "glow-shrooms" ? "mushroom" : "flowers", V, theme);
      return;
    case "rock":
      rockMesh(b, species === "crystal" ? "crystal" : species === "ice-shard" ? "ice" : species === "rock" || species === "flat-stone" ? "rock" : "boulder", V, theme);
      return;
    default:
      V.use(b, "rock");
      blob(b, Math.max(0.3, info.radius * 0.6), b.rng, { subdiv: 0, roughness: 0.3, stretch: [1, info.height / Math.max(0.3, info.radius * 1.2), 1], floor: 0.3 });
  }
}

/** The species mesh (base at y = 0, +Z front), in the given world theme's palette. */
export function decorMesh(b: MeshBuilder, species: DecorSpecies, theme: Theme): void {
  if (!decorSpeciesMesh(b, species, theme)) fallbackMesh(b, species, theme);
}

export const DecorParams = z.strictObject({
  species: DecorSpeciesSchema.default("oak"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const decorRecipe = defineRecipe({
  kind: "decor",
  version: 1,
  title: "Decoration",
  description: "One decoration species (tree, bush, ground cover, rock, log, biome special or small landmark) as used by the world decoration layer.",
  tags: ["decor", "scenery", "nature", "tree", "rock", "bush", "flower", "landmark"],
  budgetClass: "prop",
  params: DecorParams,
  build: (p): AssetSpec => {
    const info = DECOR_INFO[p.species];
    return {
      root: {
        name: info.label,
        type: info.category === "landmark" || info.category === "special" ? "prop" : "vegetation",
        mesh: (b) => (b.scale(p.scale), decorMesh(b, p.species, p.theme)),
        collision: "none",
        tags: [p.species, "decor"],
      },
      parts: [],
    };
  },
  examples: Object.fromEntries(DECOR_SPECIES.map((s) => [s, { species: s }])) as Record<string, { species: DecorSpecies }>,
});
