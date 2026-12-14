import { describe, expect, it } from "vitest";
import { IDEA_MAX_LENGTH, IDEA_MIN_LENGTH, ideaPool, pickIdeas, seededRng } from "./ideas";

const ORIGINALS = [
  "Make a low-poly medieval island with a castle on the hill, a village, a forest and a lake at sunset.",
  "A snowy mountain race: sled down from the peak, first to the frozen lake wins.",
  "Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests.",
  "Pirate cove with two ships, a rope bridge and a capture-the-flag round.",
];

const pool = ideaPool();
const SCIFI = new Set(["scifi-base", "robot-town", "rocket-base"]);

describe("idea pool", () => {
  it("has thousands of distinct prompts, including the original four", () => {
    expect(pool.length).toBeGreaterThanOrEqual(3000);
    expect(new Set(pool.map((i) => i.text)).size).toBe(pool.length);
    for (const o of ORIGINALS) expect(pool.some((i) => i.text === o)).toBe(true);
  });

  it("every prompt reads like a typed line", () => {
    for (const { text } of pool) {
      expect(text.length, text).toBeGreaterThanOrEqual(IDEA_MIN_LENGTH);
      expect(text.length, text).toBeLessThanOrEqual(IDEA_MAX_LENGTH);
      expect(text, text).toMatch(/^[A-Z].*[.!?]$/);
      expect(text, text).not.toMatch(/ {2}|undefined|null|\{|\}|\s[,.:]|,,| and [^,]* and [^,]* and /);
    }
  });

  it("covers every game mode and theme", () => {
    expect(new Set(pool.map((i) => i.mode))).toEqual(new Set(["explore", "race", "treasure", "capture", "obstacle", "ride", "fly", "farm", "fair", "quest", "ice", "castle"]));
    expect(new Set(pool.map((i) => i.theme))).toEqual(new Set(["medieval", "scifi", "underwater", "tropical", "winter"]));
  });

  it("keeps pairings compatible", () => {
    for (const i of pool) {
      const t = i.text.toLowerCase();
      if (/\bsled/.test(t)) expect(t, t).toMatch(/snow|winter|frozen|ice/);
      if (/\bsled|\bfrozen|\bice\b|falling snow|snowy|\bwinter/.test(t)) expect(i.theme, t).toBe("winter");
      if (/\bships?\b|\bboat|\bsail/.test(t)) expect(["pirate-cove", "beach", "lakeside"], t).toContain(i.setting);
      if (/\bspaceships?\b/.test(t)) expect(i.theme, t).toBe("scifi");
      if (/submarine|jellyfish|\bfish\b|\bkelp\b|\bcoral\b|\bwhale\b/.test(t)) expect(i.theme, t).toBe("underwater");
      if (/hover-kart|robot/.test(t)) expect(SCIFI.has(i.setting), t).toBe(true);
      if (/\bpalm/.test(t)) expect(i.theme, t).toBe("tropical");
      if (/\bcactus/.test(t)) expect(i.setting, t).toBe("desert");
      if (/in the rain|in the fog/.test(t)) expect(["underwater"]).not.toContain(i.theme);
      if (/in the rain/.test(t)) expect(i.theme, t).not.toBe("winter");
      if (/go-kart|kart race|\brace\b/.test(t)) expect(i.theme, t).not.toBe("underwater");
      if (/\bflies\b|\bfly\b/.test(t) && !/dragon/.test(t)) expect(i.theme, t).not.toBe("underwater");
      if (/\bdragon/.test(t)) expect(["castle-hill", "sky", "mountain", "winter-castle"], t).toContain(i.setting);
      if (/drawbridge/.test(t)) expect(["castle-hill", "winter-castle", "sunken-castle"], t).toContain(i.setting);
      if (i.mode === "ice") expect(i.theme).toBe("winter");
      if (i.mode === "farm") expect(t, t).toMatch(/crop|harvest/);
    }
  });

  it("only promises things the game has (no combat, brands or made-up vehicles)", () => {
    const banned =
      /\b(kill\w*|gun\w*|shoot\w*|blood\w*|dead|die|dies|death|weapons?|bombs?|war|fight\w*|attack\w*|swords?|knife|knives|beer|wine|scary|zombies?|monsters?|cars?|trucks?|planes?|helicopters?|trains?|bikes?|skis?|skiing|snowboards?|lasers?|minecraft|roblox|fortnite|mario|zelda|pok[eé]mon|lego|disney|pixar|marvel|star wars|harry potter|sonic|batman)\b/i;
    for (const { text } of pool) expect(text, text).not.toMatch(banned);
  });
});

describe("pickIdeas", () => {
  it("gives four distinct prompts with distinct modes and settings, all from the pool", () => {
    const texts = new Set(pool.map((i) => i.text));
    for (let seed = 1; seed <= 200; seed++) {
      const four = pickIdeas(4, seededRng(seed));
      expect(four).toHaveLength(4);
      expect(new Set(four.map((i) => i.text)).size).toBe(4);
      expect(new Set(four.map((i) => i.mode)).size).toBe(4);
      expect(new Set(four.map((i) => i.setting)).size).toBe(4);
      expect(new Set(four.map((i) => i.theme)).size).toBeGreaterThanOrEqual(3);
      for (const i of four) expect(texts.has(i.text), i.text).toBe(true);
    }
  });

  it("is deterministic for a seeded RNG", () => {
    expect(pickIdeas(4, seededRng(42))).toEqual(pickIdeas(4, seededRng(42)));
    expect(pickIdeas(4, seededRng(42)).map((i) => i.text)).not.toEqual(pickIdeas(4, seededRng(43)).map((i) => i.text));
  });

  it("skips excluded prompts (Shuffle shows new ones)", () => {
    const first = pickIdeas(4, seededRng(7));
    const next = pickIdeas(4, seededRng(7), new Set(first.map((i) => i.text)));
    for (const i of next) expect(first.map((f) => f.text)).not.toContain(i.text);
  });

  it("works with the default crypto RNG", () => {
    const four = pickIdeas();
    expect(four).toHaveLength(4);
    expect(new Set(four.map((i) => i.mode)).size).toBe(4);
  });
});
