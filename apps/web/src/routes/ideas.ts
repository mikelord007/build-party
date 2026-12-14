/**
 * Home "start from an idea" prompts: a curated combinatorial generator (thousands of prompts from a
 * few KB of hand-written parts) plus a random pick of four that differ in game mode, setting and,
 * where possible, theme.
 *
 * Vocabulary is limited to what the game can build and play: library prefabs and recipe kinds
 * (castle, cottage / shop / tavern / windmill, farm, tower, bridge, race-track, obstacles, rides,
 * creatures, vehicles, chests, flags, plants, rocks, crystals, floating island), the five themes
 * (medieval, scifi, underwater, tropical, winter), the environment (time of day, rain / snow / fog,
 * frozen lake) and the game templates (race, treasureHunt, teamCapture, obstacleCourse,
 * friendlyMount + patrolCircle, grantFlight, farm, amusementRide, npcQuest, frozenLake, drawbridge).
 * Compatibility is structural: each setting lists only the parts, weather, mounts and people that
 * fit it (ships only by water, submarines and sea life only underwater, hover-karts and robots only
 * in sci-fi, snow and ice only in winter), and each mode says which settings it can run in.
 */

export type Theme = "medieval" | "scifi" | "underwater" | "tropical" | "winter";
export type ModeId = "explore" | "race" | "treasure" | "capture" | "obstacle" | "ride" | "fly" | "farm" | "fair" | "quest" | "ice" | "castle";
export type IdeaIcon = "block" | "snowflake" | "anchor" | "flag" | "magnet" | "users" | "hill" | "spark" | "up" | "tree" | "play" | "find";

export interface Idea {
  text: string;
  mode: ModeId;
  setting: string;
  theme: Theme;
  icon: IdeaIcon;
}

export type Rng = () => number;

/** Prompts are kept to the voice and length of a line a person would type. */
export const IDEA_MIN_LENGTH = 60;
export const IDEA_MAX_LENGTH = 110;
/** Ideas shown on Home are kept short enough to sit on one line of a card. */
export const IDEA_PICK_MAX_LENGTH = 88;

interface Setting {
  id: string;
  theme: Theme;
  /** Sentence-start name ("Pirate cove"). */
  bare: string;
  /** Noun phrase with article ("a pirate cove"). */
  a: string;
  /** Adjective form before a game noun ("pirate cove" in "A pirate cove treasure hunt"). */
  title: string;
  /** Where phrase ("in a pirate cove"). */
  in: string;
  /** Free-build world name after "Make a low-poly" ("pirate island"). */
  world: string;
  parts: readonly string[];
  spots: readonly string[];
  times: readonly string[];
  water?: true;
  castle?: true;
  mount?: "dragon" | "horse";
  npc?: "villager" | "merchant" | "robot";
  farm?: true;
  fair?: true;
  icon?: IdeaIcon;
}

const WET = ["", " at sunset", " at sunrise", " at night", " in the rain", " in the fog"] as const;
const DRY = ["", " at sunset", " at sunrise", " at night"] as const;
const SNOW = ["", " at sunset", " at sunrise", " at night", " in falling snow", " in the fog"] as const;
const DEEP = ["", " at night"] as const;

const SETTINGS: readonly Setting[] = [
  // medieval
  { id: "castle-hill", theme: "medieval", bare: "Castle on a hill", a: "a castle on a hill", title: "castle hill", in: "around a hilltop castle", world: "medieval island", parts: ["a castle on the hill", "a little village", "an oak forest", "a drawbridge over the moat", "a windmill", "two stone towers"], spots: ["the castle gate", "the stone towers", "the village well"], times: WET, castle: true, mount: "dragon", npc: "villager", fair: true },
  { id: "village", theme: "medieval", bare: "Cosy village", a: "a cosy village", title: "village", in: "in a cosy village", world: "medieval village", parts: ["a market square", "a busy tavern", "a windmill", "a stone well", "flower-box cottages", "lamp posts"], spots: ["the market stalls", "the tavern", "the old well"], times: WET, mount: "horse", npc: "merchant", farm: true, fair: true },
  { id: "forest", theme: "medieval", bare: "Oak forest", a: "an oak forest", title: "forest", in: "deep in an oak forest", world: "forest valley", parts: ["a campfire", "giant mushrooms", "a woodcutter's cottage", "big boulders", "a lookout tower", "birch trees"], spots: ["the campfire", "the big boulders", "the lookout tower"], times: WET, mount: "horse", npc: "villager", icon: "tree" },
  { id: "lakeside", theme: "medieval", bare: "Lakeside village", a: "a lakeside village", title: "lakeside", in: "by a quiet lake", world: "lake island", parts: ["a sail boat", "a plank bridge", "cottages on the shore", "a stone tower", "birch trees", "a little market"], spots: ["the lake shore", "the plank bridge", "the stone tower"], times: WET, water: true, mount: "horse", npc: "villager", fair: true },
  { id: "sky", theme: "medieval", bare: "Floating sky islands", a: "floating sky islands", title: "sky island", in: "on floating sky islands", world: "sky world", parts: ["a waterfall", "glowing crystals", "a little tower", "bounce pads", "pine trees", "a windmill"], spots: ["the highest island", "the crystals", "the waterfall"], times: DRY, mount: "dragon", npc: "villager", farm: true, fair: true },
  { id: "farm", theme: "medieval", bare: "Sunny farm", a: "a sunny farm", title: "farmyard", in: "on a sunny farm", world: "farm valley", parts: ["a red barn", "a windmill", "crop fields", "a scarecrow", "a fenced paddock", "a stone well"], spots: ["the red barn", "the windmill", "the scarecrow"], times: WET, mount: "horse", npc: "villager", farm: true, fair: true, icon: "tree" },
  { id: "fairground", theme: "medieval", bare: "Village fair", a: "a village fair", title: "fairground", in: "at a village fair", world: "fairground", parts: ["a carousel", "a ferris wheel", "market stalls", "lamp posts", "a tavern", "flower beds"], spots: ["the carousel", "the ferris wheel", "the market stalls"], times: WET, mount: "horse", npc: "merchant", fair: true },
  { id: "mushroom", theme: "medieval", bare: "Mushroom forest", a: "a giant mushroom forest", title: "mushroom forest", in: "in a giant mushroom forest", world: "mushroom forest", parts: ["giant mushrooms", "glowing crystals", "a campfire", "a hidden cottage", "flower meadows"], spots: ["the biggest mushroom", "the crystals", "the campfire"], times: WET, npc: "villager", icon: "spark" },
  // winter
  { id: "mountain", theme: "winter", bare: "Snowy mountain", a: "a snowy mountain", title: "snowy mountain", in: "on a snowy mountain", world: "snowy mountain island", parts: ["a frozen lake", "snowy pines", "cabins at the peak", "a stone tower", "a campfire"], spots: ["the peak", "the frozen lake", "the cabins"], times: SNOW, mount: "dragon", npc: "villager", icon: "snowflake" },
  { id: "frozen-lake", theme: "winter", bare: "Frozen lake", a: "a frozen lake", title: "frozen lake", in: "on a frozen lake", world: "winter lake", parts: ["snowy pines", "a cosy cabin", "a campfire", "lamp posts", "snowy boulders"], spots: ["the far shore", "the campfire", "the cabin"], times: SNOW, npc: "villager", icon: "snowflake" },
  { id: "snow-village", theme: "winter", bare: "Snowy village", a: "a snowy village", title: "snowy village", in: "in a snowy village", world: "winter village", parts: ["snowy cottages", "a market square", "a tavern", "lamp posts", "a frozen lake"], spots: ["the market square", "the tavern", "the lamp posts"], times: SNOW, mount: "horse", npc: "merchant", fair: true, icon: "snowflake" },
  { id: "winter-castle", theme: "winter", bare: "Winter castle", a: "a winter castle", title: "winter castle", in: "around a winter castle", world: "winter kingdom", parts: ["a towering castle", "a drawbridge", "snowy pines", "a frozen lake", "a little village"], spots: ["the castle gate", "the frozen lake", "the towers"], times: SNOW, castle: true, mount: "dragon", npc: "villager", icon: "snowflake" },
  // tropical
  { id: "pirate-cove", theme: "tropical", bare: "Pirate cove", a: "a pirate cove", title: "pirate cove", in: "in a pirate cove", world: "pirate island", parts: ["two ships", "a rope bridge", "palm trees", "stacked barrels", "a lookout tower", "a beach campfire"], spots: ["the beach", "the rope bridge", "the ships"], times: WET, water: true, npc: "merchant", icon: "anchor" },
  { id: "beach", theme: "tropical", bare: "Tropical beach", a: "a tropical beach", title: "beach", in: "on a tropical beach", world: "tropical island", parts: ["palm trees", "a sail boat", "a beach campfire", "a lookout tower", "flowering bushes"], spots: ["the palms", "the lookout tower", "the shore"], times: WET, water: true, npc: "villager", farm: true, fair: true, icon: "anchor" },
  { id: "desert", theme: "tropical", bare: "Sunny desert", a: "a sunny desert", title: "desert", in: "in a sunny desert", world: "desert island", parts: ["cactus patches", "big boulders", "a market stall", "an old well", "a stone tower"], spots: ["the tall cactus", "the boulders", "the old well"], times: DRY, mount: "horse", npc: "merchant", icon: "hill" },
  { id: "jungle", theme: "tropical", bare: "Jungle clearing", a: "a jungle clearing", title: "jungle", in: "in a jungle clearing", world: "jungle island", parts: ["palm trees", "flowering bushes", "a plank bridge", "a stone tower", "a campfire"], spots: ["the plank bridge", "the stone tower", "the campfire"], times: WET, npc: "villager", icon: "tree" },
  // sci-fi
  { id: "scifi-base", theme: "scifi", bare: "Sci-fi base", a: "a sci-fi base", title: "sci-fi base", in: "at a sci-fi base", world: "sci-fi island", parts: ["hover-karts", "helper robots", "a parked spaceship", "glowing crystals", "a tall tower", "a landing plaza"], spots: ["the spaceship", "the tall tower", "the landing plaza"], times: WET, npc: "robot", farm: true, fair: true },
  { id: "robot-town", theme: "scifi", bare: "Robot town", a: "a robot town", title: "robot town", in: "in a robot town", world: "robot town", parts: ["helper robots", "glowing lamp posts", "hover-karts", "shiny houses", "a robot market"], spots: ["the robot market", "the plaza", "the tall tower"], times: WET, npc: "robot", fair: true },
  { id: "rocket-base", theme: "scifi", bare: "Rocket base", a: "a rocket base", title: "rocket base", in: "at a rocket base", world: "space port island", parts: ["two spaceships", "a launch tower", "glowing crystals", "helper robots", "bounce pads"], spots: ["the launch tower", "the spaceships", "the crystals"], times: DRY, npc: "robot" },
  // underwater
  { id: "reef", theme: "underwater", bare: "Coral reef", a: "a coral reef", title: "coral reef", in: "on a coral reef", world: "underwater reef", parts: ["a yellow submarine", "schools of fish", "glowing jellyfish", "tall kelp", "bright coral", "a gentle whale"], spots: ["the big coral", "the kelp", "the submarine"], times: DEEP },
  { id: "kelp", theme: "underwater", bare: "Kelp forest", a: "an underwater kelp forest", title: "kelp forest", in: "in an underwater kelp forest", world: "kelp forest", parts: ["tall kelp", "glowing jellyfish", "a yellow submarine", "schools of fish", "bright coral"], spots: ["the tallest kelp", "the submarine", "the rocks"], times: DEEP },
  { id: "sunken-castle", theme: "underwater", bare: "Sunken castle", a: "a sunken castle", title: "sunken castle", in: "around a sunken castle", world: "underwater kingdom", parts: ["a castle covered in coral", "tall kelp", "glowing jellyfish", "a gentle whale", "a yellow submarine"], spots: ["the castle gate", "the coral", "the kelp"], times: DEEP, castle: true },
];

type Act = string | { t: string; ok: (s: Setting) => boolean };

interface Mode {
  id: ModeId;
  icon: IdeaIcon;
  ok: (s: Setting) => boolean;
  /** Game nouns after the setting adjective ("treasure hunt"). */
  nouns: (s: Setting) => readonly string[];
  /** Sentence-start titles ("Treasure hunt"). */
  titles: (s: Setting) => readonly string[];
  /** List item for "<Setting> with x, y and <round>." */
  round: (s: Setting) => string;
  /** Clause for "Build <setting> with x, then <then>." */
  then: (s: Setting) => string;
  acts: readonly Act[];
}

const veh = (s: Setting) => (s.theme === "scifi" ? "hover-karts" : "go-karts");
const isDragon = (s: Setting) => s.mount === "dragon";
const hasMount = (s: Setting) => !!s.mount;

const MODES: readonly Mode[] = [
  {
    id: "race",
    icon: "flag",
    ok: (s) => s.theme !== "underwater",
    nouns: (s) => ["race", s.theme === "scifi" ? "hover-kart race" : "kart race"],
    titles: (s) => [s.theme === "scifi" ? "Hover-kart race" : "Kart race"],
    round: (s) => `a ${s.theme === "scifi" ? "hover-kart" : "go-kart"} race`,
    then: () => "race {veh} around it, three laps to win",
    acts: ["three laps in {veh} past {spot}, first across the finish wins", "race {veh} from {spot} to {spot2}, first through every gate wins", "two laps in {veh}, grab a speed boost at every checkpoint", "eight racers on the grid, three laps around {spot}"],
  },
  {
    id: "treasure",
    icon: "magnet",
    ok: () => true,
    nouns: () => ["treasure hunt"],
    titles: () => ["Treasure hunt"],
    round: () => "a treasure hunt",
    then: () => "hide treasure chests, first to open five wins",
    acts: ["chests are hidden around {spot}, first to open five wins", "find the chests between {spot} and {spot2} and collect the coins", "three chests near {spot}, the first player to open them all wins", { t: "one player rides the {mount}, everyone else hunts for the chests", ok: hasMount }],
  },
  {
    id: "capture",
    icon: "users",
    ok: () => true,
    nouns: () => ["capture-the-flag match"],
    titles: () => ["Capture the flag"],
    round: () => "a capture-the-flag round",
    then: () => "play capture the flag, red team against blue",
    acts: ["red team against blue, hold the flag by {spot} to score", "two teams, one flag at {spot}, first team to 100 points wins", "plant the flag near {spot} and keep your team standing on it"],
  },
  {
    id: "obstacle",
    icon: "hill",
    ok: () => true,
    nouns: () => ["obstacle course"],
    titles: () => ["Obstacle course"],
    round: () => "an obstacle course",
    then: () => "add an obstacle course with swinging hammers",
    acts: ["hop the platforms, dodge the swinging hammers, reach {spot}", "bounce pads and spinning bars all the way from {spot} to {spot2}", "jump the moving platforms to {spot}, checkpoint flags save your place", "ramps, hammers and bounce pads, first to {spot} wins"],
  },
  {
    id: "ride",
    icon: "spark",
    ok: hasMount,
    nouns: (s) => [`${s.mount} ride`],
    titles: (s) => [`${s.mount === "dragon" ? "Dragon" : "Horse"} rides`],
    round: (s) => `a friendly ${s.mount} to ride`,
    then: () => "ride the friendly {mount} all over it",
    acts: ["saddle up the friendly {mount} and ride from {spot} to {spot2}", "everyone takes turns riding the {mount} around {spot}", { t: "the dragon circles {spot} until someone climbs on to ride", ok: isDragon }],
  },
  {
    id: "fly",
    icon: "up",
    ok: (s) => s.theme !== "underwater",
    nouns: () => ["flying game"],
    titles: () => ["Flying fun"],
    round: () => "a lever that lets everyone fly",
    then: () => "add a lever that lets everyone fly",
    acts: ["pull the lever by {spot} and everyone can fly", "flip the lever to fly, then fly from {spot} to {spot2}", "a lever at {spot} lets everyone fly until it is pulled again"],
  },
  {
    id: "farm",
    icon: "tree",
    ok: (s) => !!s.farm,
    nouns: () => ["harvest contest"],
    titles: () => ["Harvest contest"],
    round: () => "a harvest contest",
    then: () => "plant crops for a harvest contest",
    acts: ["plant crops by {spot}, most harvest points in three minutes wins", "grow the crops, pick them when they are ripe, the top farmer wins", "crop fields next to {spot}, harvest the most before time runs out"],
  },
  {
    id: "fair",
    icon: "play",
    ok: (s) => !!s.fair,
    nouns: () => ["fair day"],
    titles: () => ["Fair day"],
    round: () => "a spinning carousel",
    then: () => "add a carousel and a ferris wheel",
    acts: ["a carousel and a ferris wheel by {spot}, hop on for a spin", "ride the ferris wheel for a view over {spot}", "take a spin on the carousel next to {spot}, then try the ferris wheel"],
  },
  {
    id: "quest",
    icon: "find",
    ok: (s) => !!s.npc,
    nouns: () => ["quest"],
    titles: () => ["Fetch quest"],
    round: (s) => `a ${s.npc} with a quest`,
    then: () => "give the {npc} a quest to find a golden key",
    acts: ["the {npc} lost a golden key near {spot}, bring it back for a reward", "help the {npc} find the golden key hidden by {spot}", "find the key at {spot} and carry it to the {npc} for coins"],
  },
  {
    id: "ice",
    icon: "snowflake",
    ok: (s) => s.theme === "winter",
    nouns: () => ["ice slide"],
    titles: () => ["Ice slide"],
    round: () => "a lake that freezes for sliding",
    then: () => "freeze the lake so everyone can slide",
    acts: ["snow freezes the lake, slide across the ice to {spot}", "the lake freezes over, see who can slide the furthest on the ice", "freeze the lake by {spot}, then slide all the way across"],
  },
  {
    id: "castle",
    icon: "block",
    ok: (s) => !!s.castle,
    nouns: () => ["castle adventure"],
    titles: () => ["Castle adventure"],
    round: () => "a drawbridge that lowers as you walk up",
    then: () => "lower the drawbridge to get inside",
    acts: ["walk up to the drawbridge and it lowers to let you in", { t: "the drawbridge rises when the dragon flies close, so hurry in", ok: isDragon }, "tap the drawbridge to lower it, then explore the courtyard"],
  },
  {
    id: "explore",
    icon: "block",
    ok: () => true,
    nouns: () => [],
    titles: () => [],
    round: () => "",
    then: () => "",
    acts: [],
  },
];

/** The original four Home examples, kept in the pool with their own icons. */
const CLASSICS: readonly Idea[] = [
  { text: "Make a low-poly medieval island with a castle on the hill, a village, a forest and a lake at sunset.", mode: "explore", setting: "castle-hill", theme: "medieval", icon: "block" },
  { text: "A snowy mountain race: sled down from the peak, first to the frozen lake wins.", mode: "race", setting: "mountain", theme: "winter", icon: "snowflake" },
  { text: "Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests.", mode: "treasure", setting: "castle-hill", theme: "medieval", icon: "flag" },
  { text: "Pirate cove with two ships, a rope bridge and a capture-the-flag round.", mode: "capture", setting: "pirate-cove", theme: "tropical", icon: "anchor" },
];

const EXPLORE_VERBS = ["Make a low-poly", "Build a little", "Make a bright"] as const;

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const article = (t: string) => (/^[aeiou]/i.test(t) ? "An" : "A");

/** Fill an action for every spot (or ordered spot pair) the setting offers. */
function fills(act: string, s: Setting): string[] {
  const base = act.replaceAll("{veh}", veh(s)).replaceAll("{mount}", s.mount ?? "").replaceAll("{npc}", s.npc ?? "");
  if (!base.includes("{spot")) return [base];
  const out: string[] = [];
  s.spots.forEach((a, i) => {
    if (!base.includes("{spot2}")) out.push(base.replaceAll("{spot}", a));
    else s.spots.forEach((b, j) => i !== j && out.push(base.replaceAll("{spot}", a).replaceAll("{spot2}", b)));
  });
  return out;
}

function actions(m: Mode, s: Setting): string[] {
  return m.acts.flatMap((a) => (typeof a === "string" ? fills(a, s) : a.ok(s) ? fills(a.t, s) : []));
}

function pairs<T>(xs: readonly T[]): [T, T][] {
  const out: [T, T][] = [];
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) out.push([xs[i]!, xs[j]!]);
  return out;
}

const overlaps = (part: string, round: string) => part.split(" ").some((w) => w.length > 4 && round.includes(w));

type Pattern = (s: Setting, m: Mode) => string[];

/** Sentence patterns. Each returns every prompt it can make for one setting and mode. */
const PATTERNS: readonly Pattern[] = [
  // "A pirate cove treasure hunt: chests are hidden around the beach, first to open five wins."
  (s, m) => m.nouns(s).flatMap((n) => actions(m, s).map((a) => `${article(s.title)} ${s.title} ${n}: ${a}.`)),
  // "Treasure hunt in a pirate cove at night: ..."
  (s, m) => m.titles(s).flatMap((t) => s.times.flatMap((time) => actions(m, s).map((a) => `${t} ${s.in}${time}: ${a}.`))),
  // "Pirate cove with two ships, a rope bridge and a capture-the-flag round."
  (s, m) => {
    if (m.id === "explore") return [];
    const r = m.round(s);
    return s.times.flatMap((time) => pairs(s.parts.filter((p) => !overlaps(p, r) && !overlaps(p, s.bare.toLowerCase()))).map(([p, q]) => `${s.bare}${time} with ${p}, ${q} and ${r}.`));
  },
  // "Build a pirate cove with palm trees at sunset, then play capture the flag, red team against blue."
  (s, m) => {
    if (m.id === "explore") return [];
    const then = fills(m.then(s), s)[0]!;
    return s.times.flatMap((time) => s.parts.filter((p) => !overlaps(p, then) && !overlaps(p, s.a)).map((p) => `Build ${s.a} with ${p}${time}, then ${then}.`));
  },
  // "Make a low-poly pirate island with two ships, palm trees and a lookout tower at sunset."
  (s, m) => {
    if (m.id !== "explore") return [];
    const out: string[] = [];
    for (let i = 0; i < s.parts.length; i++)
      for (let j = i + 1; j < s.parts.length; j++)
        for (let k = j + 1; k < s.parts.length; k++)
          for (const time of s.times) for (const v of EXPLORE_VERBS) out.push(`${v} ${s.world} with ${s.parts[i]}, ${s.parts[j]} and ${s.parts[k]}${time}.`);
    return out;
  },
  // "Snowy mountain at night with snowy pines, a campfire and cabins at the peak, just for exploring."
  (s, m) => (m.id !== "explore" ? [] : s.times.flatMap((time) => pairs(s.parts.filter((p) => !overlaps(p, s.bare.toLowerCase()))).map(([p, q]) => `${s.bare}${time} with ${p} and ${q}, just for exploring.`))),
  // The original examples.
  (s, m) => CLASSICS.filter((c) => c.setting === s.id && c.mode === m.id).map((c) => c.text),
];

export const fitsLength = (t: string) => t.length >= IDEA_MIN_LENGTH && t.length <= IDEA_MAX_LENGTH;

function iconFor(s: Setting, m: Mode): IdeaIcon {
  return s.icon ?? m.icon;
}

function make(text: string, s: Setting, m: Mode): Idea {
  const classic = CLASSICS.find((c) => c.text === text);
  return classic ?? { text: cap(text), mode: m.id, setting: s.id, theme: s.theme, icon: iconFor(s, m) };
}

let POOL: readonly Idea[] | null = null;

/** Every prompt the generator can make (built once, on demand; the page itself only samples). */
export function ideaPool(): readonly Idea[] {
  if (POOL) return POOL;
  const seen = new Set<string>();
  const out: Idea[] = [...CLASSICS];
  for (const c of CLASSICS) seen.add(c.text);
  for (const s of SETTINGS)
    for (const m of MODES) {
      if (!m.ok(s)) continue;
      for (const p of PATTERNS)
        for (const raw of p(s, m)) {
          const idea = make(raw, s, m);
          if (!fitsLength(idea.text) || seen.has(idea.text)) continue;
          seen.add(idea.text);
          out.push(idea);
        }
    }
  POOL = out;
  return out;
}

/** Per-visit randomness from the platform CSPRNG (falls back to Math.random). */
export const cryptoRng: Rng = () => {
  try {
    const a = new Uint32Array(1);
    crypto.getRandomValues(a);
    return a[0]! / 4294967296;
  } catch {
    return Math.random();
  }
};

/** Small deterministic RNG (mulberry32) for tests. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pickOne = <T>(xs: readonly T[], rng: Rng): T => xs[Math.min(xs.length - 1, Math.floor(rng() * xs.length))]!;

function shuffled<T>(xs: readonly T[], rng: Rng): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Pick `count` prompts that differ in game mode and setting (and theme whenever possible), skipping
 * any text in `exclude`. Samples mode, then setting, then sentence pattern, then wording, so it
 * never has to build the whole pool.
 */
export function pickIdeas(count = 4, rng: Rng = cryptoRng, exclude: ReadonlySet<string> = new Set()): Idea[] {
  const out: Idea[] = [];
  const settings = new Set<string>();
  const themes = new Set<Theme>();
  for (const m of shuffled(MODES, rng)) {
    if (out.length >= count) break;
    const fits = SETTINGS.filter((s) => m.ok(s) && !settings.has(s.id));
    const fresh = fits.filter((s) => !themes.has(s.theme));
    for (const s of shuffled(fresh.length ? fresh : fits, rng)) {
      const options = PATTERNS.map((p) => p(s, m).map((t) => make(t, s, m)).filter((i) => fitsLength(i.text) && i.text.length <= IDEA_PICK_MAX_LENGTH && !exclude.has(i.text) && !out.some((o) => o.text === i.text))).filter((l) => l.length > 0);
      if (!options.length) continue;
      const idea = pickOne(pickOne(options, rng), rng);
      // Keep the four icons apart too: a repeated setting icon falls back to the mode's own.
      out.push(out.some((o) => o.icon === idea.icon) ? { ...idea, icon: m.icon } : idea);
      settings.add(s.id);
      themes.add(s.theme);
      break;
    }
  }
  return out;
}
