/**
 * Curated prefab library: named, tagged entries backed by recipes (all `procedural-original`).
 * `getPrefab(id)` builds once and caches metadata (bounds, collision, anchors, clips, budget
 * stats); `searchAssets(query)` ranks entries by keyword/tag match with a small synonym table.
 */
import type { Anchors, Collision } from "@buildparty/protocol";
import type { Bounds } from "../mesh/types.js";
import { PROCGEN_LICENCE } from "../export.js";
import { build, getRecipeDefinition } from "../recipes/registry.js";
import type { BuildContext, BuiltAsset } from "../recipes/types.js";

export const PREFAB_CATEGORIES = ["avatar", "npc", "creature", "vehicle", "treasure", "pickup", "marker", "building", "structure", "nature", "prop", "ride", "obstacle", "terrain"] as const;
export type PrefabCategory = (typeof PREFAB_CATEGORIES)[number];

export interface PrefabEntry {
  id: string;
  name: string;
  category: PrefabCategory;
  description: string;
  tags: readonly string[];
  recipe: { kind: string; seed: number; params: Record<string, unknown> };
  /** Param keys callers may override (e.g. `colour`, `hat`). */
  overridable: readonly string[];
  /** Anchors this prefab promises (verified by tests). */
  anchors: readonly string[];
  /** Pivot convention: base centre on the ground (y = 0) unless noted. */
  pivot: "base-centre" | "top-centre";
  /** Thumbnail hints for previews. */
  thumbnail: { yawDeg: number; pitchDeg: number; background: string };
}

export interface PrefabInfo extends PrefabEntry {
  source: typeof PROCGEN_LICENCE.source;
  licence: typeof PROCGEN_LICENCE;
  /** Root-local bounds of the whole prefab (metres). */
  bounds: Bounds;
  /** Overall size (x, y, z) in metres — the prefab's natural scale. */
  size: [number, number, number];
  collision: Collision;
  anchorPositions: Anchors;
  /** Animation clips (names) the prefab ships with. */
  animations: string[];
  /** Child part keys (addressable sub-entities). */
  parts: string[];
  stats: { triangles: number; vertices: number; bytes: number; lodTriangles: number[]; entities: number; budgetClass: string; withinDesignBudget: boolean };
  recipeHash: `sha256:${string}`;
}

const THUMB = { yawDeg: 35, pitchDeg: 24, background: "#FBE3C8" };
const FLAT = { yawDeg: 35, pitchDeg: 52, background: "#FBE3C8" };

type E = Omit<PrefabEntry, "pivot" | "thumbnail" | "overridable"> & Partial<Pick<PrefabEntry, "pivot" | "thumbnail" | "overridable">>;

const RAW: E[] = [
  // avatars
  ...(["bean", "block", "cone", "orb"] as const).map(
    (body): E => ({
      id: `avatar-${body}`,
      name: `${body[0]!.toUpperCase()}${body.slice(1)} avatar`,
      category: "avatar",
      description: `Player avatar with a ${body} body tinted by the player colour; mitten hands and feet as parts; hats and faces via params.`,
      tags: ["avatar", "player", "character", body, "body"],
      recipe: { kind: "avatar", seed: 1, params: { body } },
      overridable: ["colour", "hat", "face"],
      anchors: ["head", "grip", "back"],
    }),
  ),
  { id: "npc-villager", name: "Villager", category: "npc", description: "Friendly villager in a straw hat and tunic.", tags: ["npc", "villager", "person", "farmer", "quest-giver", "character"], recipe: { kind: "npc", seed: 1, params: { variant: "villager" } }, overridable: ["colour"], anchors: ["head", "grip"] },
  { id: "npc-robot", name: "Robot", category: "npc", description: "Boxy helper robot with a glowing visor and antenna.", tags: ["npc", "robot", "droid", "scifi", "character"], recipe: { kind: "npc", seed: 1, params: { variant: "robot" } }, overridable: ["colour"], anchors: ["head", "grip"] },
  { id: "npc-merchant", name: "Merchant", category: "npc", description: "Travelling merchant with apron and big backpack.", tags: ["npc", "merchant", "shopkeeper", "trader", "shop", "character"], recipe: { kind: "npc", seed: 1, params: { variant: "merchant" } }, overridable: ["colour"], anchors: ["head", "grip"] },
  // creatures
  { id: "dragon", name: "Dragon", category: "creature", description: "Friendly rideable dragon: neck, head, three tail segments and two wings as parts; saddle anchor; flap, glide and idle clips.", tags: ["dragon", "mount", "rideable", "ride", "flying", "fly", "saddle", "fantasy", "creature", "wings"], recipe: { kind: "creature", seed: 1, params: { variant: "dragon" } }, overridable: ["colour", "scale"], anchors: ["saddle", "head"] },
  { id: "horse", name: "Horse", category: "creature", description: "Rideable horse with four legs as parts for the gallop clip; saddle anchor.", tags: ["horse", "pony", "mount", "rideable", "ride", "saddle", "animal", "creature", "gallop"], recipe: { kind: "creature", seed: 1, params: { variant: "horse" } }, overridable: ["colour", "scale"], anchors: ["saddle"] },
  { id: "fish", name: "Fish", category: "creature", description: "Small round fish with a swishing tail fin.", tags: ["fish", "sea", "ocean", "underwater", "animal", "creature", "swim"], recipe: { kind: "creature", seed: 1, params: { variant: "fish" } }, overridable: ["colour", "scale"], anchors: [] },
  { id: "whale", name: "Whale", category: "creature", description: "Gentle whale you can ride, with a saddle on its back.", tags: ["whale", "sea", "ocean", "underwater", "animal", "creature", "swim", "mount", "rideable", "saddle", "big"], recipe: { kind: "creature", seed: 1, params: { variant: "whale" } }, overridable: ["colour", "scale"], anchors: ["saddle"] },
  { id: "jellyfish", name: "Jellyfish", category: "creature", description: "Glowing translucent jellyfish that pulses as it swims.", tags: ["jellyfish", "sea", "ocean", "underwater", "glow", "creature", "swim"], recipe: { kind: "creature", seed: 1, params: { variant: "jellyfish" } }, overridable: ["colour", "scale"], anchors: [] },
  // treasure & pickups
  { id: "treasure-chest", name: "Treasure chest", category: "treasure", description: "Banded chest with a hinged lid (chest-open clip) and glowing coins inside.", tags: ["chest", "treasure", "loot", "gold", "coins", "reward", "container", "lid"], recipe: { kind: "chest", seed: 1, params: {} }, overridable: ["theme", "open", "scale"], anchors: ["lid", "inside"] },
  ...(
    [
      ["coin", "Coin", "Spinning gold coin.", ["coin", "gold", "money", "currency", "treasure"]],
      ["gem", "Gem", "Faceted gem.", ["gem", "jewel", "diamond", "crystal", "treasure", "currency"]],
      ["star", "Star", "Smiling star power-up.", ["star", "power-up", "invincible", "bonus"]],
      ["heart", "Heart", "Extra-life heart.", ["heart", "health", "life", "power-up"]],
      ["boost", "Speed boost", "Lightning-bolt speed boost.", ["boost", "speed", "fast", "bolt", "power-up", "turbo"]],
      ["shield", "Shield bubble", "Protective bubble power-up.", ["shield", "bubble", "protect", "power-up"]],
      ["magnet", "Magnet", "Coin magnet power-up.", ["magnet", "attract", "power-up"]],
      ["mushroom", "Grow mushroom", "Purple mushroom that makes you big.", ["mushroom", "grow", "big", "power-up"]],
    ] as const
  ).map(([v, name, desc, tags]): E => ({ id: v === "mushroom" ? "grow-mushroom" : v, name, category: "pickup", description: `${desc} Hovers and spins; trigger collider and pickup behaviour.`, tags: [...tags, "pickup", "collectible"], recipe: { kind: "pickup", seed: 1, params: { variant: v } }, overridable: ["colour", "scale"], anchors: [] })),
  // vehicles
  { id: "kart", name: "Go-kart", category: "vehicle", description: "Racing go-kart with spinning wheels and a seat anchor.", tags: ["kart", "car", "vehicle", "drive", "ride", "rideable", "racing", "seat", "wheels"], recipe: { kind: "vehicle", seed: 1, params: { variant: "kart" } }, overridable: ["colour", "scale"], anchors: ["seat"] },
  { id: "hover-kart", name: "Hover-kart", category: "vehicle", description: "Floating kart on glowing hover pads.", tags: ["hover", "kart", "vehicle", "drive", "ride", "rideable", "scifi", "racing", "seat"], recipe: { kind: "vehicle", seed: 1, params: { variant: "hover-kart", colour: "#2FB4F8" } }, overridable: ["colour", "scale"], anchors: ["seat"] },
  { id: "boat", name: "Sail boat", category: "vehicle", description: "Little sail boat with a plank deck.", tags: ["boat", "ship", "sail", "water", "sea", "vehicle", "ride", "seat"], recipe: { kind: "vehicle", seed: 1, params: { variant: "boat", colour: "#0A7C80" } }, overridable: ["colour", "scale"], anchors: ["seat"] },
  { id: "spaceship", name: "Spaceship", category: "vehicle", description: "Chunky rocket ship with a bubble cockpit.", tags: ["spaceship", "rocket", "ship", "space", "scifi", "fly", "vehicle", "ride", "seat"], recipe: { kind: "vehicle", seed: 1, params: { variant: "spaceship", colour: "#9866F3" } }, overridable: ["colour", "scale"], anchors: ["seat"] },
  { id: "submarine", name: "Submarine", category: "vehicle", description: "Yellow submarine with portholes and a spinning propeller.", tags: ["submarine", "sub", "underwater", "sea", "vehicle", "ride", "seat"], recipe: { kind: "vehicle", seed: 1, params: { variant: "submarine", colour: "#FBC82A" } }, overridable: ["colour", "scale"], anchors: ["seat"] },
  // markers & gates
  { id: "flag", name: "Flag", category: "marker", description: "Waving flag on a pole in a team colour.", tags: ["flag", "banner", "team", "capture", "marker"], recipe: { kind: "flag", seed: 1, params: { variant: "flag" } }, overridable: ["colour"], anchors: [] },
  { id: "checkpoint-gate", name: "Checkpoint gate", category: "marker", description: "Inflatable checkpoint arch with a trigger collider.", tags: ["checkpoint", "gate", "arch", "race", "marker"], recipe: { kind: "flag", seed: 1, params: { variant: "checkpoint-gate", colour: "#2FB4F8" } }, overridable: ["colour", "index", "width"], anchors: ["respawn"] },
  { id: "finish-gate", name: "Finish gate", category: "marker", description: "Chequered finish arch.", tags: ["finish", "goal", "gate", "arch", "race", "marker"], recipe: { kind: "flag", seed: 1, params: { variant: "finish-gate", colour: "#FBC82A" } }, overridable: ["colour", "width"], anchors: ["respawn"] },
  { id: "drawbridge", name: "Drawbridge", category: "structure", description: "Hinged plank drawbridge with chains and a gantry; bridge-raise / bridge-lower clips.", tags: ["drawbridge", "bridge", "castle", "hinge", "gate"], recipe: { kind: "bridge", seed: 1, params: { variant: "drawbridge" } }, overridable: ["theme"], anchors: [] },
  // buildings & structures
  { id: "castle", name: "Castle", category: "building", description: "Walled castle with towers, gatehouse, drawbridge, moat and keep; parts addressable by stable ids.", tags: ["castle", "fortress", "keep", "towers", "medieval", "landmark"], recipe: { kind: "castle", seed: 1, params: {} }, overridable: ["style", "towers", "theme", "scale", "moat", "drawbridge"], anchors: ["entrance", "courtyard"], thumbnail: FLAT },
  { id: "tower", name: "Tower", category: "structure", description: "Round stone tower with a cone roof.", tags: ["tower", "turret", "castle", "lookout"], recipe: { kind: "tower", seed: 1, params: {} }, overridable: ["theme"], anchors: [] },
  { id: "cottage", name: "Cottage", category: "building", description: "Timber-framed cottage with a flower box and chimney.", tags: ["cottage", "house", "home", "village", "building"], recipe: { kind: "house", seed: 1, params: { variant: "cottage" } }, overridable: ["theme", "roofColour", "wallColour", "scale"], anchors: ["door"] },
  { id: "shop", name: "Shop", category: "building", description: "Village shop with a striped awning and hanging sign.", tags: ["shop", "store", "market", "house", "village", "building"], recipe: { kind: "house", seed: 1, params: { variant: "shop" } }, overridable: ["theme", "roofColour", "wallColour", "scale"], anchors: ["door"] },
  { id: "tavern", name: "Tavern", category: "building", description: "Two-storey tavern with a side wing and barrels.", tags: ["tavern", "inn", "pub", "house", "village", "building"], recipe: { kind: "house", seed: 1, params: { variant: "tavern" } }, overridable: ["theme", "roofColour", "wallColour", "scale"], anchors: ["door"] },
  { id: "windmill", name: "Windmill", category: "building", description: "Windmill whose sails turn (wheel-spin clip).", tags: ["windmill", "mill", "farm", "village", "building", "spinning"], recipe: { kind: "house", seed: 1, params: { variant: "mill" } }, overridable: ["theme", "scale"], anchors: ["door"] },
  { id: "farm", name: "Farm", category: "building", description: "Crop plots with growth stages, red barn, scarecrow and fence.", tags: ["farm", "barn", "crops", "field", "harvest", "scarecrow"], recipe: { kind: "farm", seed: 1, params: {} }, overridable: ["stage", "theme"], anchors: ["gate"], thumbnail: FLAT },
  // props
  ...(
    [
      ["well", "Well", "village-prop", { variant: "well" }, ["well", "water", "village"]],
      ["market-stall", "Market stall", "village-prop", { variant: "market-stall" }, ["market", "stall", "shop", "village"]],
      ["lamp-post", "Lamp post", "village-prop", { variant: "lamp-post" }, ["lamp", "lantern", "light", "street"]],
      ["barrel", "Barrel", "village-prop", { variant: "barrel" }, ["barrel", "container"]],
      ["bench", "Bench", "village-prop", { variant: "bench" }, ["bench", "seat", "sit"]],
      ["fence", "Fence", "village-prop", { variant: "fence" }, ["fence", "barrier"]],
      ["signpost", "Signpost", "quest-prop", { variant: "signpost" }, ["signpost", "sign", "direction", "quest"]],
      ["campfire", "Campfire", "quest-prop", { variant: "campfire" }, ["campfire", "fire", "camp", "light"]],
      ["crate", "Crate", "quest-prop", { variant: "crate" }, ["crate", "box", "loot"]],
      ["key", "Golden key", "quest-prop", { variant: "key" }, ["key", "unlock", "quest", "collectible"]],
      ["lever", "Lever", "quest-prop", { variant: "lever" }, ["lever", "switch", "puzzle"]],
      ["torch", "Torch", "quest-prop", { variant: "torch" }, ["torch", "fire", "light"]],
      ["bell", "Bell", "quest-prop", { variant: "bell" }, ["bell", "alarm", "ring"]],
    ] as const
  ).map(([id, name, kind, params, tags]): E => ({ id, name, category: "prop", description: `${name}.`, tags: [...tags, "prop"], recipe: { kind, seed: 1, params: { ...params } }, overridable: ["theme", "scale"], anchors: id === "bench" ? ["seat"] : id === "crate" ? ["top"] : [] })),
  // nature
  ...(
    [
      ["pine-tree", "Pine tree", "plant", "pine", ["pine", "tree", "conifer", "forest"]],
      ["oak-tree", "Oak tree", "plant", "oak", ["oak", "tree", "forest", "shade"]],
      ["birch-tree", "Birch tree", "plant", "birch", ["birch", "tree", "forest"]],
      ["palm-tree", "Palm tree", "plant", "palm", ["palm", "tree", "tropical", "beach"]],
      ["bush", "Bush", "plant", "bush", ["bush", "shrub", "hedge"]],
      ["flowers", "Flowers", "plant", "flowers", ["flowers", "flower", "garden"]],
      ["mushroom", "Mushroom", "plant", "mushroom", ["mushroom", "toadstool", "forest"]],
      ["cactus", "Cactus", "plant", "cactus", ["cactus", "desert"]],
      ["kelp", "Kelp", "plant", "kelp", ["kelp", "seaweed", "underwater"]],
      ["coral", "Coral", "plant", "coral", ["coral", "reef", "underwater"]],
      ["rock", "Rock", "rock", "rock", ["rock", "stone"]],
      ["boulder", "Boulder", "rock", "boulder", ["boulder", "rock", "stone", "big"]],
      ["crystal", "Crystal cluster", "rock", "crystal", ["crystal", "gem", "glow", "magic"]],
    ] as const
  ).map(([id, name, kind, variant, tags]): E => ({ id, name, category: "nature", description: `${name}.`, tags: [...tags, "nature", "plant"], recipe: { kind, seed: 1, params: { variant } }, overridable: ["theme", "scale"], anchors: [] })),
  // rides, play
  { id: "carousel", name: "Carousel", category: "ride", description: "Merry-go-round with pony seats (seat1..8) and a spin clip.", tags: ["carousel", "merry-go-round", "fair", "amusement", "ride"], recipe: { kind: "ride", seed: 1, params: { variant: "carousel" } }, overridable: ["seats", "period", "theme"], anchors: ["seat1"] },
  { id: "ferris-wheel", name: "Ferris wheel", category: "ride", description: "Small ferris wheel; gondolas stay level as it turns.", tags: ["ferris", "wheel", "fair", "amusement", "ride"], recipe: { kind: "ride", seed: 1, params: { variant: "ferris-wheel" } }, overridable: ["seats", "period", "theme"], anchors: ["seat1"] },
  { id: "spawn-pad", name: "Spawn pad", category: "structure", description: "Arrival plaza with spawn anchors.", tags: ["spawn", "start", "arrival", "plaza"], recipe: { kind: "spawn-pad", seed: 1, params: {} }, overridable: ["slots", "theme"], anchors: ["spawn1"] },
  { id: "floating-island", name: "Floating island", category: "terrain", description: "Sky island floating above the ground (top surface at y = altitude) with trees, a misty waterfall, islets and a spiral of stepping stones up from the ground.", tags: ["island", "floating", "sky", "fantasy"], recipe: { kind: "floating-island", seed: 1, params: {} }, overridable: ["radius", "theme", "altitude", "waterfall"], anchors: ["top", "ground"] },
  ...(
    [
      ["platform", "Platform", "platform", ["platform", "jump"]],
      ["moving-platform", "Moving platform", "moving-platform", ["platform", "moving", "elevator"]],
      ["swinging-hammer", "Swinging hammer", "hammer", ["hammer", "trap", "hazard", "swing"]],
      ["spinner", "Spinning bar", "spinner", ["spinner", "sweeper", "hazard"]],
      ["ramp", "Ramp", "ramp", ["ramp", "jump", "slope"]],
      ["bounce-pad", "Bounce pad", "bounce-pad", ["bounce", "jump", "trampoline"]],
      ["checkpoint-flag", "Checkpoint flag", "checkpoint", ["checkpoint", "flag", "save"]],
      ["respawn-pad", "Respawn pad", "respawn-pad", ["respawn", "spawn", "pad"]],
    ] as const
  ).map(([id, name, variant, tags]): E => ({ id, name, category: "obstacle", description: `${name} for obstacle courses.`, tags: [...tags, "obstacle", "obby"], recipe: { kind: "obstacle", seed: 1, params: { variant } }, overridable: ["theme", "width", "length", "travel", "period", "index"], anchors: [] })),
];

export const PREFABS: readonly PrefabEntry[] = RAW.map((e) => ({ pivot: "base-centre", thumbnail: THUMB, overridable: [], ...e }));
const BY_ID = new Map(PREFABS.map((p) => [p.id, p]));
export const PREFAB_IDS = PREFABS.map((p) => p.id);

export function getPrefabEntry(id: string): PrefabEntry | undefined {
  return BY_ID.get(id);
}

/** Merge allowed overrides into an entry's recipe params; unknown keys are ignored. */
export function prefabRecipe(entry: PrefabEntry, overrides: Record<string, unknown> = {}): { kind: string; seed: number; params: Record<string, unknown> } {
  const params: Record<string, unknown> = { ...entry.recipe.params };
  for (const k of entry.overridable) if (overrides[k] !== undefined) params[k] = overrides[k];
  const seed = typeof overrides["seed"] === "number" && Number.isInteger(overrides["seed"]) && (overrides["seed"] as number) >= 0 ? (overrides["seed"] as number) >>> 0 : entry.recipe.seed;
  return { kind: entry.recipe.kind, seed, params };
}

/** Build a prefab's full part tree (root + addressable children). */
export function buildPrefab(id: string, overrides: Record<string, unknown> = {}, ctx: BuildContext = {}): BuiltAsset {
  const e = BY_ID.get(id);
  if (!e) throw new Error(`unknown prefab '${id}'`);
  return build(prefabRecipe(e, overrides), ctx);
}

const INFO_CACHE = new Map<string, PrefabInfo>();

/** Library entry plus computed metadata (cached). */
export function getPrefab(id: string): PrefabInfo | undefined {
  const hit = INFO_CACHE.get(id);
  if (hit) return hit;
  const e = BY_ID.get(id);
  if (!e) return undefined;
  const built = build(prefabRecipe(e), { lods: true });
  const root = built.entities[0]!;
  const bb = built.stats.bounds;
  const info: PrefabInfo = {
    ...e,
    source: PROCGEN_LICENCE.source,
    licence: PROCGEN_LICENCE,
    bounds: bb,
    size: [r2(bb.max[0] - bb.min[0]), r2(bb.max[1] - bb.min[1]), r2(bb.max[2] - bb.min[2])],
    collision: root.collision,
    anchorPositions: root.anchors,
    animations: built.animations.map((a) => a.name),
    parts: built.parts.filter((p) => p.key !== "root").map((p) => p.key),
    stats: { triangles: built.stats.triangles, vertices: built.stats.vertices, bytes: built.stats.bytes, lodTriangles: built.stats.lodTriangles, entities: built.stats.entities, budgetClass: built.stats.budgetClass, withinDesignBudget: built.stats.withinDesignBudget },
    recipeHash: built.recipeHash,
  };
  INFO_CACHE.set(id, info);
  return info;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ------------------------------------------------------------------------------------------------
// Search
// ------------------------------------------------------------------------------------------------

export interface SearchFilters {
  category?: PrefabCategory | readonly PrefabCategory[];
  /** All of these tags must be present. */
  tags?: readonly string[];
  /** Only prefabs whose LOD0 triangle count fits (builds metadata on demand). */
  maxTriangles?: number;
  /** Only prefabs with this anchor (e.g. `saddle`, `seat`). */
  anchor?: string;
  limit?: number;
}

export interface SearchResult {
  id: string;
  name: string;
  category: PrefabCategory;
  description: string;
  tags: readonly string[];
  score: number;
}

const STOPWORDS = new Set(["a", "an", "the", "some", "something", "thing", "things", "to", "for", "of", "with", "and", "or", "i", "me", "my", "we", "can", "could", "want", "need", "that", "this", "on", "in", "at", "it", "is", "be", "like", "please", "make", "add", "get", "put", "give", "place", "build", "you", "your", "our", "us", "lets", "let"]);

/** Query word -> related tags (weighted lower than direct matches). */
const SYNONYMS: Record<string, readonly string[]> = {
  ride: ["mount", "rideable", "saddle", "vehicle", "drive"],
  riding: ["ride", "mount", "rideable", "saddle", "vehicle"],
  mount: ["ride", "rideable", "saddle"],
  drive: ["vehicle", "kart", "car", "ride"],
  car: ["kart", "vehicle", "drive"],
  race: ["racing", "kart", "checkpoint", "finish"],
  fly: ["flying", "dragon", "spaceship", "wings"],
  money: ["coin", "currency", "treasure"],
  gold: ["coin", "treasure", "chest"],
  loot: ["chest", "treasure", "crate"],
  treasure: ["chest", "coin", "gem", "loot"],
  reward: ["chest", "coin", "gem", "star"],
  home: ["house", "cottage"],
  house: ["cottage", "home", "building"],
  building: ["house", "castle", "tower"],
  tree: ["pine", "oak", "palm", "birch", "forest"],
  forest: ["tree", "pine", "oak"],
  animal: ["creature", "horse", "fish", "dragon", "whale"],
  pet: ["creature", "animal"],
  sea: ["ocean", "underwater", "boat", "fish", "whale"],
  water: ["sea", "boat", "underwater", "well"],
  ocean: ["sea", "underwater", "whale", "fish"],
  light: ["lamp", "torch", "campfire", "glow"],
  person: ["npc", "villager", "character"],
  people: ["npc", "villager", "character"],
  character: ["avatar", "npc"],
  player: ["avatar"],
  power: ["power-up"],
  powerup: ["power-up"],
  health: ["heart"],
  speed: ["boost"],
  jump: ["ramp", "bounce", "platform"],
  trap: ["hazard", "hammer", "spinner"],
  space: ["spaceship", "scifi"],
  boat: ["ship", "sail"],
  fair: ["amusement", "carousel", "ferris"],
  sit: ["seat", "bench"],
};

function norm(w: string): string {
  let t = w.toLowerCase();
  if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y";
  else if (t.length > 4 && (t.endsWith("ses") || t.endsWith("xes") || t.endsWith("ches") || t.endsWith("shes"))) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  return t;
}

export function tokenize(q: string): string[] {
  return q
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w))
    .map(norm);
}

function scoreToken(e: PrefabEntry, t: string, nameWords: Set<string>, tagSet: Set<string>, descWords: Set<string>): number {
  let s = 0;
  if (e.id === t || nameWords.has(t)) s += 6;
  if (tagSet.has(t)) s += 4;
  else if (t.length >= 3 && [...tagSet].some((g) => g.startsWith(t) || (g.length >= 4 && t.startsWith(g)))) s += 2;
  if (descWords.has(t)) s += 1;
  return s;
}

/** Ranked keyword/tag search over the library (empty query = everything, filtered). */
export function searchAssets(query: string, filters: SearchFilters = {}): SearchResult[] {
  const toks = tokenize(query);
  const cats = filters.category ? new Set(typeof filters.category === "string" ? [filters.category] : filters.category) : null;
  const out: SearchResult[] = [];
  for (const e of PREFABS) {
    if (cats && !cats.has(e.category)) continue;
    const tagSet = new Set(e.tags.map(norm));
    if (filters.tags && !filters.tags.every((t) => tagSet.has(norm(t)))) continue;
    if (filters.anchor && !e.anchors.includes(filters.anchor)) continue;
    const nameWords = new Set(tokenize(e.name).concat(e.id.split("-").map(norm)));
    const descWords = new Set(tokenize(e.description));
    let score = 0;
    for (const t of toks) {
      score += scoreToken(e, t, nameWords, tagSet, descWords);
      for (const syn of SYNONYMS[t] ?? []) score += 0.6 * scoreToken(e, norm(syn), nameWords, tagSet, descWords);
    }
    if (toks.length > 0 && score <= 0) continue;
    if (filters.maxTriangles !== undefined) {
      const info = getPrefab(e.id);
      if (!info || info.stats.triangles > filters.maxTriangles) continue;
    }
    out.push({ id: e.id, name: e.name, category: e.category, description: e.description, tags: e.tags, score: Math.round(score * 100) / 100 });
  }
  out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return filters.limit ? out.slice(0, filters.limit) : out;
}

/** True when the prefab's recipe kind exists (sanity for consumers). */
export function prefabRecipeExists(e: PrefabEntry): boolean {
  return getRecipeDefinition(e.recipe.kind) !== undefined;
}
