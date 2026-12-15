/**
 * Decoration biomes: what grows where. A world has one biome (from its theme / prompt / weather);
 * within it every location falls into a terrain ZONE (beach, lake shore, cliff, slope, high ground,
 * forest, plain, meadow) and each zone has its own kit: species weights per layer plus densities.
 * So one map reads as several areas: reeds and rocks by the water, pines on the hills, flowers in
 * the meadows, driftwood and shells on the beach, boulders on slopes.
 */
import type { DecorSpecies } from "../recipes/decor.js";
import type { Theme } from "../recipes/palette.js";

export const DECOR_BIOMES = ["temperate", "forest", "snow", "tropical", "jungle", "desert", "volcanic", "scifi", "underwater", "candy", "farm", "spooky", "autumn"] as const;
export type DecorBiome = (typeof DECOR_BIOMES)[number];

export const DECOR_ZONES = ["beach", "lakeshore", "cliff", "slope", "high", "forest", "plain", "meadow"] as const;
export type DecorZone = (typeof DECOR_ZONES)[number];

/** Layers, largest first: each has its own spacing and the smaller ones keep clear of the larger. */
export const DECOR_LAYERS = ["trees", "rocks", "mid", "ground"] as const;
export type DecorLayer = (typeof DECOR_LAYERS)[number];

/** Grid spacing (m) of each layer's candidate points (blue-noise jittered grid). */
export const LAYER_SPACING: Readonly<Record<DecorLayer, number>> = { trees: 4.6, rocks: 6.5, mid: 2.8, ground: 1.6 };

export type Weighted = readonly (readonly [DecorSpecies, number])[];

export interface ZoneKit {
  trees: Weighted;
  rocks: Weighted;
  mid: Weighted;
  ground: Weighted;
  /** Acceptance probability per candidate (before the global density and noise). */
  density: Readonly<Record<DecorLayer, number>>;
}

export interface BiomeKit {
  label: string;
  /** Procgen palette the species are built in. */
  theme: Theme;
  zones: Readonly<Record<DecorZone, ZoneKit>>;
  /** Biome flavour placed a few times each near paths / clearings (snowmen, scarecrows...). */
  specials: Weighted;
  /** Small landmarks worth discovering (at most one or two of each per world). */
  landmarks: readonly DecorSpecies[];
  /** Fraction of the land that becomes forest (noise threshold shift; 0 = default). */
  forestBias: number;
}

const D = (trees: number, rocks: number, mid: number, ground: number) => ({ trees, rocks, mid, ground });
const Z = (trees: Weighted, rocks: Weighted, mid: Weighted, ground: Weighted, density: ZoneKit["density"]): ZoneKit => ({ trees, rocks, mid, ground, density });

// Shared zone pieces ---------------------------------------------------------------------------
const STONES: Weighted = [["boulder", 3], ["mossy-boulder", 2], ["rock", 2]];
const CLIFF_ROCKS: Weighted = [["boulder", 3], ["rock", 2]];

const TEMPERATE: BiomeKit = {
  label: "Temperate",
  theme: "medieval",
  zones: {
    beach: Z([["palm", 0]], [["rock", 3], ["boulder", 1]], [["driftwood", 3], ["reeds", 1], ["dry-bush", 1]], [["shells", 2], ["pebbles", 3], ["dry-grass", 2]], D(0, 0.05, 0.05, 0.07)),
    lakeshore: Z([["willow", 3], ["birch", 2]], [["mossy-boulder", 2], ["rock", 3]], [["reeds", 6], ["fern", 1], ["tall-grass", 2], ["log", 1]], [["grass-tuft", 3], ["flowers", 1], ["pebbles", 1]], D(0.08, 0.07, 0.35, 0.18)),
    cliff: Z([["pine", 1]], CLIFF_ROCKS, [["fern", 1], ["dry-bush", 1]], [["pebbles", 3], ["grass-tuft", 1]], D(0.02, 0.22, 0.03, 0.05)),
    slope: Z([["pine", 4], ["tall-pine", 2], ["oak", 1]], STONES, [["fern", 2], ["bush", 2], ["stump", 1]], [["grass-tuft", 3], ["pebbles", 1]], D(0.12, 0.12, 0.06, 0.1)),
    high: Z([["pine", 3], ["tall-pine", 3]], [["boulder", 3], ["rock", 3]], [["fern", 1], ["dry-bush", 1]], [["grass-tuft", 2], ["pebbles", 2], ["flowers", 1]], D(0.14, 0.1, 0.04, 0.12)),
    forest: Z([["oak", 4], ["pine", 3], ["birch", 2], ["round-tree", 2], ["tall-pine", 1]], [["mossy-boulder", 3], ["boulder", 1]], [["fern", 4], ["bush", 3], ["berry-bush", 1], ["log", 1], ["stump", 1]], [["mushrooms", 2], ["grass-tuft", 3], ["flowers", 1]], D(0.48, 0.05, 0.18, 0.14)),
    plain: Z([["oak", 3], ["round-tree", 2], ["birch", 1]], [["rock", 2], ["boulder", 1]], [["bush", 4], ["tall-grass", 3], ["berry-bush", 1]], [["grass-tuft", 5], ["flowers", 2]], D(0.035, 0.025, 0.05, 0.12)),
    meadow: Z([["blossom-tree", 1], ["round-tree", 1]], [["rock", 1]], [["tall-grass", 3], ["bush", 1], ["hibiscus", 1]], [["flowers", 6], ["grass-tuft", 3]], D(0.012, 0.01, 0.06, 0.34)),
  },
  specials: [["fence", 1], ["lantern", 1]],
  landmarks: ["campfire", "well", "ruined-arch", "signpost", "rowboat", "standing-stones", "tent"],
  forestBias: 0,
};

const FOREST: BiomeKit = { ...TEMPERATE, label: "Forest", forestBias: 0.22 };

const AUTUMN: BiomeKit = {
  ...TEMPERATE,
  label: "Autumn",
  zones: {
    ...TEMPERATE.zones,
    forest: Z([["autumn-tree", 5], ["oak", 2], ["birch", 2], ["pine", 1]], [["mossy-boulder", 2], ["boulder", 1]], [["fern", 2], ["bush", 2], ["log", 2], ["stump", 1], ["pumpkin", 1]], [["mushrooms", 3], ["dry-grass", 2], ["grass-tuft", 2]], D(0.45, 0.05, 0.17, 0.14)),
    plain: Z([["autumn-tree", 3], ["oak", 1]], [["rock", 2]], [["bush", 2], ["tall-grass", 2], ["pumpkin", 1]], [["dry-grass", 3], ["grass-tuft", 2], ["flowers", 1]], D(0.04, 0.025, 0.05, 0.12)),
    meadow: Z([["autumn-tree", 1]], [["rock", 1]], [["tall-grass", 3], ["hay-bale", 1]], [["dry-grass", 4], ["flowers", 2]], D(0.012, 0.01, 0.05, 0.3)),
  },
  specials: [["pumpkin", 2], ["scarecrow", 1], ["fence", 1]],
};

const SNOW: BiomeKit = {
  label: "Snow",
  theme: "winter",
  zones: {
    beach: Z([["snowy-pine", 0]], [["frozen-rock", 3], ["ice-shard", 1]], [["driftwood", 2], ["snowy-bush", 1]], [["snow-tuft", 2], ["pebbles", 2]], D(0, 0.06, 0.04, 0.06)),
    lakeshore: Z([["snowy-pine", 2]], [["frozen-rock", 2], ["ice-shard", 2]], [["reeds", 2], ["snowy-bush", 2], ["log", 1]], [["snow-tuft", 3], ["pebbles", 1]], D(0.06, 0.1, 0.16, 0.14)),
    cliff: Z([["snowy-pine", 1]], [["frozen-rock", 3], ["ice-shard", 2]], [["snowy-bush", 1]], [["pebbles", 2], ["snow-tuft", 1]], D(0.03, 0.25, 0.03, 0.04)),
    slope: Z([["snowy-pine", 4], ["tall-pine", 1]], [["frozen-rock", 3], ["boulder", 1]], [["snowy-bush", 2], ["stump", 1]], [["snow-tuft", 3]], D(0.14, 0.12, 0.05, 0.08)),
    high: Z([["snowy-pine", 2]], [["ice-shard", 3], ["frozen-rock", 3]], [["snowy-bush", 1]], [["snow-tuft", 2], ["pebbles", 1]], D(0.06, 0.16, 0.03, 0.06)),
    forest: Z([["snowy-pine", 6], ["tall-pine", 2], ["dead-tree", 1]], [["frozen-rock", 2], ["boulder", 1]], [["snowy-bush", 3], ["log", 1], ["stump", 1]], [["snow-tuft", 3], ["pebbles", 1]], D(0.48, 0.05, 0.12, 0.1)),
    plain: Z([["snowy-pine", 3], ["dead-tree", 1]], [["frozen-rock", 2], ["ice-shard", 1]], [["snowy-bush", 3], ["dry-bush", 1]], [["snow-tuft", 4], ["pebbles", 1]], D(0.04, 0.035, 0.05, 0.1)),
    meadow: Z([["snowy-pine", 1]], [["frozen-rock", 1]], [["snowy-bush", 2]], [["snow-tuft", 4]], D(0.012, 0.015, 0.03, 0.16)),
  },
  specials: [["snowman", 2], ["lantern", 1]],
  landmarks: ["campfire", "tent", "signpost", "standing-stones", "well"],
  forestBias: 0.05,
};

const TROPICAL: BiomeKit = {
  label: "Tropical",
  theme: "tropical",
  zones: {
    beach: Z([["palm", 5]], [["rock", 2], ["boulder", 1]], [["driftwood", 2], ["banana-plant", 1], ["hibiscus", 1]], [["shells", 4], ["coconuts", 3], ["pebbles", 1]], D(0.07, 0.03, 0.06, 0.14)),
    lakeshore: Z([["palm", 2], ["banana-plant", 2]], [["mossy-boulder", 2], ["rock", 2]], [["reeds", 4], ["fern", 2], ["hibiscus", 1]], [["flowers", 2], ["grass-tuft", 2]], D(0.1, 0.06, 0.3, 0.16)),
    cliff: Z([["palm", 1]], CLIFF_ROCKS, [["fern", 2]], [["pebbles", 2]], D(0.02, 0.2, 0.05, 0.05)),
    slope: Z([["jungle-tree", 2], ["palm", 2]], STONES, [["fern", 3], ["banana-plant", 1]], [["grass-tuft", 2], ["flowers", 1]], D(0.12, 0.1, 0.12, 0.1)),
    high: Z([["jungle-tree", 2], ["palm", 1]], [["mossy-boulder", 2], ["boulder", 2]], [["fern", 2]], [["grass-tuft", 2], ["flowers", 1]], D(0.12, 0.1, 0.08, 0.1)),
    forest: Z([["jungle-tree", 4], ["palm", 3], ["banana-plant", 2]], [["mossy-boulder", 2]], [["fern", 4], ["hibiscus", 2], ["banana-plant", 2], ["log", 1]], [["flowers", 2], ["grass-tuft", 2], ["mushrooms", 1]], D(0.42, 0.04, 0.26, 0.14)),
    plain: Z([["palm", 4], ["banana-plant", 1]], [["rock", 2]], [["hibiscus", 3], ["bush", 2], ["tall-grass", 2]], [["grass-tuft", 3], ["flowers", 3]], D(0.05, 0.02, 0.07, 0.14)),
    meadow: Z([["palm", 1]], [["rock", 1]], [["hibiscus", 3], ["tall-grass", 2]], [["flowers", 6], ["grass-tuft", 2]], D(0.015, 0.01, 0.08, 0.32)),
  },
  specials: [["tiki-torch", 3], ["coconuts", 1]],
  landmarks: ["campfire", "rowboat", "tent", "signpost", "ruined-arch"],
  forestBias: 0,
};

const JUNGLE: BiomeKit = { ...TROPICAL, label: "Jungle", forestBias: 0.25 };

const DESERT: BiomeKit = {
  label: "Desert",
  theme: "tropical",
  zones: {
    beach: Z([["palm", 2]], [["sandstone", 1], ["rock", 2]], [["driftwood", 2], ["dry-bush", 2]], [["shells", 2], ["pebbles", 2], ["dry-grass", 1]], D(0.02, 0.04, 0.05, 0.08)),
    lakeshore: Z([["palm", 4]], [["sandstone", 1], ["rock", 2]], [["reeds", 3], ["dry-bush", 1], ["banana-plant", 1]], [["grass-tuft", 2], ["pebbles", 1]], D(0.12, 0.05, 0.2, 0.12)),
    cliff: Z([["saguaro", 1]], [["sandstone", 4], ["rock", 2]], [["dry-bush", 1]], [["pebbles", 3]], D(0.02, 0.24, 0.03, 0.05)),
    slope: Z([["saguaro", 2], ["dead-tree", 1]], [["sandstone", 3], ["boulder", 1]], [["dry-bush", 3], ["cactus-barrel", 2]], [["pebbles", 2], ["dry-grass", 2]], D(0.05, 0.12, 0.07, 0.08)),
    high: Z([["saguaro", 1]], [["sandstone", 4], ["boulder", 1]], [["dry-bush", 2], ["bones", 1]], [["pebbles", 2]], D(0.03, 0.14, 0.04, 0.06)),
    forest: Z([["saguaro", 4], ["dead-tree", 1], ["palm", 1]], [["sandstone", 2], ["rock", 1]], [["cactus-barrel", 3], ["dry-bush", 3]], [["dry-grass", 2], ["pebbles", 2]], D(0.12, 0.05, 0.12, 0.08)),
    plain: Z([["saguaro", 3]], [["sandstone", 2], ["rock", 1]], [["dry-bush", 3], ["cactus-barrel", 2], ["bones", 1]], [["dry-grass", 3], ["pebbles", 2]], D(0.03, 0.035, 0.05, 0.07)),
    meadow: Z([["saguaro", 1]], [["rock", 1]], [["dry-bush", 2], ["cactus-barrel", 1]], [["dry-grass", 3], ["flowers", 1]], D(0.01, 0.015, 0.04, 0.12)),
  },
  specials: [["bones", 2], ["cactus-barrel", 2]],
  landmarks: ["campfire", "well", "ruined-arch", "signpost", "tent"],
  forestBias: -0.1,
};

const VOLCANIC: BiomeKit = {
  label: "Volcanic",
  theme: "medieval",
  zones: {
    beach: Z([["charred-tree", 0]], [["basalt", 2], ["lava-rock", 1]], [["driftwood", 1], ["dry-bush", 1]], [["pebbles", 3]], D(0, 0.06, 0.03, 0.06)),
    lakeshore: Z([["charred-tree", 1]], [["basalt", 2], ["rock", 1]], [["reeds", 1], ["dry-bush", 1]], [["pebbles", 2]], D(0.04, 0.08, 0.06, 0.06)),
    cliff: Z([["charred-tree", 1]], [["basalt", 3], ["lava-rock", 2]], [["vent", 1]], [["pebbles", 2]], D(0.02, 0.26, 0.03, 0.05)),
    slope: Z([["charred-tree", 3], ["dead-tree", 1]], [["lava-rock", 3], ["basalt", 2]], [["vent", 1], ["dry-bush", 2]], [["pebbles", 2]], D(0.08, 0.14, 0.05, 0.06)),
    high: Z([["charred-tree", 1]], [["lava-rock", 3], ["basalt", 3]], [["vent", 2]], [["pebbles", 2]], D(0.03, 0.2, 0.06, 0.05)),
    forest: Z([["charred-tree", 5], ["dead-tree", 2]], [["lava-rock", 2], ["basalt", 1]], [["dry-bush", 2], ["log", 2], ["stump", 2], ["vent", 1]], [["pebbles", 2], ["dry-grass", 1]], D(0.3, 0.06, 0.1, 0.06)),
    plain: Z([["charred-tree", 2], ["dead-tree", 1]], [["lava-rock", 2], ["basalt", 1]], [["vent", 1], ["dry-bush", 2], ["bones", 1]], [["pebbles", 3], ["dry-grass", 1]], D(0.03, 0.05, 0.04, 0.06)),
    meadow: Z([["dead-tree", 1]], [["lava-rock", 1]], [["dry-bush", 2]], [["dry-grass", 3], ["pebbles", 1]], D(0.01, 0.02, 0.03, 0.1)),
  },
  specials: [["vent", 3], ["bones", 1]],
  landmarks: ["campfire", "ruined-arch", "standing-stones", "signpost"],
  forestBias: -0.05,
};

const SCIFI: BiomeKit = {
  label: "Sci-fi",
  theme: "scifi",
  zones: {
    beach: Z([["crystal-tree", 0]], [["crystal", 1], ["rock", 2]], [["cargo-crate", 1]], [["pebbles", 3], ["glow-shrooms", 1]], D(0, 0.05, 0.02, 0.06)),
    lakeshore: Z([["crystal-tree", 1]], [["crystal", 2], ["rock", 1]], [["reeds", 2], ["antenna", 1]], [["glow-shrooms", 2], ["pebbles", 1]], D(0.05, 0.08, 0.06, 0.1)),
    cliff: Z([["crystal-tree", 1]], [["crystal", 2], ["boulder", 2]], [["vent", 1]], [["pebbles", 2]], D(0.03, 0.22, 0.03, 0.05)),
    slope: Z([["crystal-tree", 2]], [["crystal", 3], ["boulder", 1]], [["vent", 1], ["antenna", 1]], [["pebbles", 2], ["glow-shrooms", 1]], D(0.06, 0.14, 0.04, 0.06)),
    high: Z([["crystal-tree", 2]], [["crystal", 3]], [["antenna", 2]], [["pebbles", 2]], D(0.06, 0.16, 0.05, 0.05)),
    forest: Z([["crystal-tree", 4]], [["crystal", 2]], [["cargo-crate", 1], ["vent", 1], ["antenna", 1]], [["glow-shrooms", 3], ["pebbles", 1]], D(0.24, 0.08, 0.05, 0.1)),
    plain: Z([["crystal-tree", 2]], [["crystal", 2], ["rock", 1]], [["cargo-crate", 2], ["antenna", 1], ["vent", 1]], [["pebbles", 2], ["glow-shrooms", 1]], D(0.025, 0.04, 0.03, 0.06)),
    meadow: Z([["crystal-tree", 1]], [["crystal", 1]], [["vent", 1]], [["glow-shrooms", 4]], D(0.01, 0.02, 0.02, 0.14)),
  },
  specials: [["cargo-crate", 2], ["antenna", 1], ["lantern", 1]],
  landmarks: ["signpost", "standing-stones", "ruined-arch"],
  forestBias: -0.05,
};

// Kelp forests: tall kelp stalks are the canopy everywhere (a "kelp forest" must read as one), big
// mossy boulders and coral heads under them, shells and glowing growths on the floor.
const SEA_ROCKS: Weighted = [["mossy-boulder", 3], ["boulder", 2], ["rock", 1]];
const UNDERWATER: BiomeKit = {
  label: "Underwater",
  theme: "underwater",
  zones: {
    beach: Z([["kelp", 2]], [["rock", 2], ["mossy-boulder", 1]], [["coral", 3]], [["shells", 4], ["pebbles", 2]], D(0.06, 0.05, 0.1, 0.12)),
    lakeshore: Z([["kelp", 3]], SEA_ROCKS, [["coral", 3], ["reeds", 1]], [["shells", 2], ["pebbles", 1]], D(0.16, 0.08, 0.2, 0.12)),
    cliff: Z([["kelp", 1]], SEA_ROCKS, [["coral", 2]], [["pebbles", 2]], D(0.05, 0.22, 0.06, 0.05)),
    slope: Z([["kelp", 3]], SEA_ROCKS, [["coral", 3]], [["shells", 2]], D(0.22, 0.12, 0.12, 0.08)),
    high: Z([["kelp", 2]], SEA_ROCKS, [["coral", 2]], [["shells", 1], ["pebbles", 1]], D(0.16, 0.12, 0.1, 0.06)),
    forest: Z([["kelp", 5]], SEA_ROCKS, [["coral", 3], ["fern", 1]], [["shells", 2], ["glow-shrooms", 1]], D(0.55, 0.06, 0.2, 0.1)),
    plain: Z([["kelp", 2]], SEA_ROCKS, [["coral", 4]], [["shells", 3], ["pebbles", 1]], D(0.12, 0.05, 0.12, 0.1)),
    meadow: Z([["kelp", 1]], [["rock", 1], ["mossy-boulder", 1]], [["coral", 5]], [["shells", 3], ["glow-shrooms", 1]], D(0.06, 0.02, 0.2, 0.16)),
  },
  specials: [["bones", 1], ["coral", 2]],
  landmarks: ["rowboat", "ruined-arch", "standing-stones"],
  forestBias: 0.25,
};

const CANDY: BiomeKit = {
  label: "Candy / fantasy",
  theme: "medieval",
  zones: {
    ...TEMPERATE.zones,
    forest: Z([["candy-tree", 4], ["giant-mushroom", 3], ["blossom-tree", 2]], [["crystal", 1], ["mossy-boulder", 1]], [["hibiscus", 2], ["bush", 2], ["fern", 1]], [["glow-shrooms", 2], ["mushrooms", 3], ["flowers", 2]], D(0.38, 0.04, 0.16, 0.18)),
    plain: Z([["candy-tree", 2], ["giant-mushroom", 2], ["blossom-tree", 1]], [["crystal", 1], ["rock", 1]], [["hibiscus", 2], ["bush", 2]], [["mushrooms", 2], ["flowers", 4], ["grass-tuft", 2]], D(0.05, 0.02, 0.06, 0.16)),
    meadow: Z([["blossom-tree", 1], ["candy-tree", 1]], [["crystal", 1]], [["hibiscus", 2], ["tall-grass", 1]], [["flowers", 6], ["mushrooms", 2]], D(0.015, 0.01, 0.06, 0.34)),
    slope: Z([["giant-mushroom", 2], ["candy-tree", 1]], [["crystal", 2], ["mossy-boulder", 2]], [["fern", 1], ["bush", 1]], [["mushrooms", 2], ["flowers", 1]], D(0.1, 0.1, 0.06, 0.1)),
  },
  specials: [["lantern", 2], ["glow-shrooms", 2]],
  landmarks: ["well", "ruined-arch", "standing-stones", "signpost", "campfire"],
  forestBias: 0.05,
};

const FARM: BiomeKit = {
  ...TEMPERATE,
  label: "Farmland",
  zones: {
    ...TEMPERATE.zones,
    plain: Z([["oak", 2], ["round-tree", 2]], [["rock", 1]], [["hay-bale", 2], ["fence", 3], ["bush", 2], ["tall-grass", 2], ["pumpkin", 1]], [["grass-tuft", 4], ["flowers", 2], ["dry-grass", 1]], D(0.03, 0.015, 0.07, 0.14)),
    meadow: Z([["round-tree", 1]], [["rock", 1]], [["hay-bale", 2], ["tall-grass", 2]], [["flowers", 5], ["grass-tuft", 3]], D(0.012, 0.008, 0.06, 0.32)),
  },
  specials: [["scarecrow", 2], ["hay-bale", 3], ["fence", 3]],
  landmarks: ["well", "signpost", "campfire", "tent"],
  forestBias: -0.15,
};

const SPOOKY: BiomeKit = {
  label: "Spooky",
  theme: "medieval",
  zones: {
    ...TEMPERATE.zones,
    forest: Z([["spooky-tree", 5], ["dead-tree", 3], ["pine", 1]], [["mossy-boulder", 2], ["boulder", 1]], [["dry-bush", 2], ["log", 2], ["stump", 2], ["gravestone", 1]], [["glow-shrooms", 2], ["mushrooms", 2], ["dry-grass", 2]], D(0.4, 0.05, 0.14, 0.12)),
    plain: Z([["dead-tree", 3], ["spooky-tree", 2]], [["rock", 2], ["boulder", 1]], [["dry-bush", 3], ["gravestone", 2], ["pumpkin", 1]], [["dry-grass", 4], ["mushrooms", 1]], D(0.04, 0.03, 0.06, 0.1)),
    meadow: Z([["dead-tree", 1]], [["rock", 1]], [["gravestone", 2], ["pumpkin", 2]], [["dry-grass", 3], ["glow-shrooms", 2]], D(0.012, 0.01, 0.05, 0.16)),
    slope: Z([["dead-tree", 2], ["spooky-tree", 2]], STONES, [["dry-bush", 2]], [["dry-grass", 2], ["pebbles", 1]], D(0.1, 0.12, 0.05, 0.08)),
  },
  specials: [["gravestone", 3], ["pumpkin", 2], ["lantern", 2]],
  landmarks: ["campfire", "well", "ruined-arch", "standing-stones", "signpost"],
  forestBias: 0.05,
};

export const BIOME_KITS: Readonly<Record<DecorBiome, BiomeKit>> = {
  temperate: TEMPERATE,
  forest: FOREST,
  snow: SNOW,
  tropical: TROPICAL,
  jungle: JUNGLE,
  desert: DESERT,
  volcanic: VOLCANIC,
  scifi: SCIFI,
  underwater: UNDERWATER,
  candy: CANDY,
  farm: FARM,
  spooky: SPOOKY,
  autumn: AUTUMN,
};

const BIOME_WORDS: Array<[DecorBiome, RegExp]> = [
  ["underwater", /\b(underwater|under ?water|under the sea|undersea|coral|reefs?|kelp|seaweed|seabed|sea ?floor|ocean floor|deep sea|mermaids?|atlantis)\b/],
  ["scifi", /\b(sci-?fi|space\w*|alien\w*|robots?|futur\w*|moon ?base|mars|planet\w*|cyber\w*|rockets?)\b/],
  ["volcanic", /\b(volcan\w*|lava|magma|ash|inferno|hell\w*|dragon'?s? lair)\b/],
  ["snow", /\b(snow\w*|winter\w*|icy|ice|frozen|arctic|polar|alpine|igloos?|ski\w*|sled\w*|christmas)\b/],
  ["desert", /\b(desert\w*|dunes?|sahara|canyon\w*|mesa|wild west|cowboys?|cactus|cacti|oasis|pyramids?|egypt\w*)\b/],
  ["jungle", /\b(jungles?|rainforests?|amazon)\b/],
  ["tropical", /\b(tropic\w*|beach\w*|pirates?|island paradise|palms?|hawaii\w*|lagoon|cove|caribbean|tiki)\b/],
  ["spooky", /\b(spooky|haunted|ghosts?|halloween|graveyards?|cemetery|zombies?|witch\w*|vampires?)\b/],
  ["candy", /\b(candy|sweets?|lollipops?|fairy|fairies|unicorns?|rainbow\w*|mushroom (kingdom|forest|land)|toadstools?|enchanted|magic\w*|whimsical|dreamy)\b/],
  ["autumn", /\b(autumn\w*|fall foliage|harvest moon|thanksgiving|maple)\b/],
  ["farm", /\b(farms?|farmyard|barns?|crops?|tractors?|ranch|countryside|orchards?)\b/],
  ["forest", /\b(forests?|woods|woodland|grove|lumberjack|elves|elven)\b/],
];

/**
 * Biome from free text (prompt, world name) and the world's palette theme. Deterministic keyword
 * rules; the theme decides when the text names nothing.
 */
export function biomeFor(text: string, theme?: string | null, weather?: string | null): DecorBiome {
  const p = text.toLowerCase();
  for (const [b, re] of BIOME_WORDS) if (re.test(p)) return b;
  if (theme === "winter" || weather === "snow") return "snow";
  if (theme === "tropical") return "tropical";
  if (theme === "scifi") return "scifi";
  if (theme === "underwater") return "underwater";
  return "temperate";
}
