/**
 * Vegetation family: trees, bushes, flowers, kelp/coral, rocks and crystals, plus a `scatter`
 * recipe returning instance batches placed with the simulation's seeded Poisson-disc scatter
 * (keep-outs, corridors, slope and water rules).
 */
import { z } from "zod";
import { createRng, derive, scatterPoints, type KeepOut, type ScatterArea } from "@buildparty/simulation";
import type { MeshBuilder } from "../mesh/builder.js";
import { qClean, qMul, qYaw, qAxisAngle } from "../mesh/matrix.js";
import { blob, cone, cylinder, gem, lathe, sphere, tube } from "../mesh/primitives.js";
import type { V3 } from "../mesh/types.js";
import { cos, sin, TAU, PI, hypot } from "../util/dmath.js";
import { behaviour, cylinderCollision } from "./common.js";
import { defineRecipe, Scale } from "./define.js";
import { Mats, crystalCluster } from "./kit.js";
import { type Palette, type Theme, Theme as ThemeSchema, glowing, matte, palette, shiny, translucent } from "./palette.js";
import type { AssetSpec, PartSpec } from "./types.js";

export const PLANT_KINDS = ["pine", "oak", "birch", "palm", "bush", "flowers", "mushroom", "cactus", "kelp", "coral", "antenna"] as const;
export type PlantKind = (typeof PLANT_KINDS)[number];
export const ROCK_KINDS = ["rock", "boulder", "pebbles", "crystal", "ice"] as const;
export type RockKind = (typeof ROCK_KINDS)[number];

export function vegMats(pal: Palette): Mats {
  return new Mats({
    trunk: matte("trunkColour", pal.wood),
    trunkDark: matte("trunkColour", pal.woodDark),
    bark: matte("trunkColour", "#E8E0D2"),
    leaf: matte("foliageColour", pal.leaf),
    leafLight: matte("foliageColour", pal.leafLight),
    autumn: matte("foliageColour", pal.leafAutumn),
    blossom: matte("accentColour", pal.blossom),
    petal2: matte("accentColour", "#FFC24B"),
    petal3: matte("accentColour", "#F4F0FF"),
    cap: matte("accentColour", "#E8503A"),
    dots: matte("detailColour", "#FFF0DC"),
    stem: matte("detailColour", "#F4E6CC"),
    cactus: matte("foliageColour", "#5FA86A"),
    kelp: matte("foliageColour", "#4FA37A"),
    coral: matte("accentColour", "#FF7A8A"),
    coral2: matte("accentColour", "#FFA35C"),
    rock: matte("detailColour", pal.rock),
    rockShade: matte("detailColour", pal.rockShade),
    snow: matte("detailColour", pal.snow),
    crystal: glowing("glowColour", pal.crystal, 0.9),
    ice: translucent("detailColour", pal.ice, 0.85),
    metal: shiny("metalColour", pal.metal),
    glow: glowing("glowColour", pal.glow, 1.6),
  });
}

/** Theme swaps (spec: trees become crystal antennae in sci-fi, kelp underwater...). */
export function themedPlant(kind: PlantKind, theme: Theme): PlantKind {
  if (theme === "scifi" && (kind === "pine" || kind === "oak" || kind === "birch" || kind === "palm")) return "antenna";
  if (theme === "underwater") {
    if (kind === "pine" || kind === "birch" || kind === "palm") return "kelp";
    if (kind === "oak" || kind === "bush" || kind === "flowers") return "coral";
  }
  if (theme === "tropical" && (kind === "pine" || kind === "birch")) return "palm";
  return kind;
}

/** Approximate height of each plant (m) at scale 1, for collision and search metadata. */
export const PLANT_HEIGHT: Record<PlantKind, number> = { pine: 7, oak: 6, birch: 7, palm: 7, bush: 1.2, flowers: 0.5, mushroom: 1.1, cactus: 2.6, kelp: 5, coral: 1.6, antenna: 6 };

export function plantMesh(b: MeshBuilder, kind: PlantKind, M: Mats, theme: Theme): void {
  const r = b.rng;
  switch (kind) {
    case "pine": {
      M.use(b, "trunkDark");
      cylinder(b, 0.28, 0.18, 1.6, b.seg(6, 4), { y0: -0.3 });
      const tiers = 3 + r.int(0, 1);
      for (let i = 0; i < tiers; i++) {
        const t = i / tiers;
        const rad = 2.0 * (1 - t * 0.62);
        const y = 1.1 + i * 1.45;
        M.use(b, i % 2 ? "leafLight" : "leaf");
        lathe(b, [[0.6, y], [rad, y + 0.25], [0, y + 2.3 - t * 0.5]], b.seg(7, 5), r.float() * PI);
        if (theme === "winter") {
          M.use(b, "snow");
          lathe(b, [[rad * 0.55, y + 1.1 - t * 0.2], [0, y + 2.36 - t * 0.5]], b.seg(7, 5), r.float() * PI);
        }
      }
      return;
    }
    case "oak": {
      M.use(b, "trunk");
      // trunk with two branches
      tube(b, [[0, -0.3, 0], [0, 1.6, 0], [0.15, 2.6, 0.1]], [0.38, 0.3, 0.22], b.seg(6, 4));
      tube(b, [[0.05, 1.9, 0], [0.9, 2.7, 0.2]], [0.16, 0.1], 4);
      M.use(b, theme === "winter" ? "snow" : r.bool(0.25) ? "autumn" : "leaf");
      const crowns: [V3, number][] = [[[0, 3.6, 0], 1.9], [[1.2, 3.1, 0.5], 1.3], [[-1.0, 3.2, -0.4], 1.35], [[0.2, 4.5, -0.6], 1.2]];
      for (const [p, rad] of crowns) {
        b.with(() => {
          b.translate(p[0], p[1], p[2]);
          blob(b, rad, r, { subdiv: b.detail < 0.6 ? 0 : 1, roughness: 0.25, stretch: [1, 0.85, 1] });
        });
      }
      return;
    }
    case "birch": {
      M.use(b, "bark");
      cylinder(b, 0.2, 0.12, 5.0, b.seg(5, 4), { y0: -0.3 });
      M.use(b, "trunkDark");
      for (let i = 0; i < 4; i++) {
        const y = 0.6 + i * 1.0 + r.float() * 0.4;
        cylinder(b, 0.205 - y * 0.016, 0.2 - y * 0.016, 0.1, b.seg(5, 4), { y0: y });
      }
      M.use(b, theme === "winter" ? "snow" : "leafLight");
      for (const [y, rad] of [[4.2, 1.2], [5.3, 0.95], [6.2, 0.6]] as [number, number][]) {
        b.with(() => (b.translate(0, y, 0), blob(b, rad, r, { subdiv: 0, roughness: 0.3, stretch: [1, 1.25, 1] })));
      }
      return;
    }
    case "palm": {
      M.use(b, "trunk");
      const path: V3[] = [];
      const lean = 0.6 + r.float() * 0.6;
      for (let i = 0; i <= 6; i++) {
        const t = i / 6;
        path.push([lean * t * t * 1.6, -0.3 + t * 6.3, 0]);
      }
      // ringed trunk: alternating segments
      for (let i = 0; i < 6; i++) {
        M.use(b, i % 2 ? "trunk" : "trunkDark");
        tube(b, [path[i]!, path[i + 1]!], [0.3 - i * 0.025, 0.28 - i * 0.025], b.seg(6, 4));
      }
      const top = path[6]!;
      M.use(b, "leaf");
      const fronds = b.seg(7, 5);
      for (let i = 0; i < fronds; i++) {
        const a = (TAU * i) / fronds + r.float() * 0.3;
        b.with(() => {
          b.translate(top[0], top[1], top[2]);
          b.rotateY(a);
          // drooping leaf: flat diamond strips along a curve in local +Z
          const segs = 4;
          for (let k = 0; k < segs; k++) {
            const z0 = k * 0.75, z1 = (k + 1) * 0.75;
            const y0 = 0.2 - 0.07 * k * k, y1 = 0.2 - 0.07 * (k + 1) * (k + 1);
            const w0 = 0.55 * sin((PI * k) / segs) + 0.08, w1 = 0.55 * sin((PI * (k + 1)) / segs) + 0.02;
            const j = b.nextJitter();
            b.quad([-w0, y0, z0], [-w1, y1, z1], [w1, y1, z1], [w0, y0, z0], j);
            b.quad([w0, y0, z0], [w1, y1, z1], [-w1, y1, z1], [-w0, y0, z0], j);
            // centre crease
            b.tri([-w0, y0, z0], [0, y0 + 0.12, z0], [0, y1 + 0.12, z1], j);
          }
        });
      }
      M.use(b, "trunkDark");
      for (let i = 0; i < 3; i++) b.with(() => (b.translate(top[0] + 0.25 * cos((TAU * i) / 3), top[1] - 0.3, 0.25 * sin((TAU * i) / 3)), sphere(b, 0.2, 5, 3)));
      return;
    }
    case "bush": {
      M.use(b, theme === "winter" ? "snow" : "leaf");
      for (const [x, y, z, rad] of [[0, 0.55, 0, 0.75], [0.6, 0.4, 0.2, 0.55], [-0.55, 0.42, -0.1, 0.55], [0.1, 0.45, -0.55, 0.5]] as [number, number, number, number][]) {
        b.with(() => (b.translate(x, y, z), blob(b, rad, r, { subdiv: 0, roughness: 0.3, floor: 0.5 })));
      }
      M.use(b, "blossom");
      for (let i = 0; i < 5; i++) {
        const a = (TAU * i) / 5 + r.float();
        b.with(() => (b.translate(0.7 * cos(a), 0.75 + r.float() * 0.3, 0.7 * sin(a)), sphere(b, 0.1, 4, 2)));
      }
      return;
    }
    case "flowers": {
      const cols = ["blossom", "petal2", "petal3"];
      for (let i = 0; i < 7; i++) {
        const a = (TAU * i) / 7 + r.float() * 0.5;
        const d = i === 0 ? 0 : 0.25 + r.float() * 0.35;
        const h = 0.3 + r.float() * 0.25;
        const x = d * cos(a), z = d * sin(a);
        b.with(() => {
          b.translate(x, 0, z);
          M.use(b, "leaf");
          cylinder(b, 0.025, 0.02, h, 3);
          M.use(b, cols[i % 3]!);
          b.translate(0, h, 0);
          // 5 petals as a flat star
          for (let k = 0; k < 5; k++) {
            const pa = (TAU * k) / 5;
            b.tri([0, 0.02, 0], [0.13 * cos(pa + 0.35), 0, 0.13 * sin(pa + 0.35)], [0.13 * cos(pa - 0.35), 0, 0.13 * sin(pa - 0.35)]);
          }
          M.use(b, "petal2");
          sphere(b, 0.04, 4, 2);
        });
      }
      M.use(b, "leaf");
      b.with(() => (b.translate(0, 0.05, 0), blob(b, 0.3, r, { subdiv: 0, roughness: 0.3, stretch: [1.2, 0.35, 1.2], floor: 0.2 })));
      return;
    }
    case "mushroom": {
      M.use(b, "stem");
      cylinder(b, 0.18, 0.14, 0.75, b.seg(7, 5), { y0: -0.1 });
      M.use(b, "cap");
      lathe(b, [[0.12, 0.62], [0.55, 0.68], [0.5, 0.86], [0.28, 1.04], [0, 1.1]], b.seg(8, 5));
      M.use(b, "dots");
      for (let i = 0; i < 5; i++) {
        const a = (TAU * i) / 5 + 0.3;
        b.with(() => (b.translate(0.36 * cos(a), 0.9, 0.36 * sin(a)), sphere(b, 0.07, 4, 2)));
      }
      return;
    }
    case "cactus": {
      M.use(b, "cactus");
      cylinder(b, 0.32, 0.3, 2.2, b.seg(7, 5), { y0: -0.2 });
      b.with(() => (b.translate(0, 2.0, 0), sphere(b, 0.3, b.seg(7, 5), 3)));
      for (const s of [1, -1]) {
        const h = s > 0 ? 0.9 : 1.3;
        tube(b, [[0, h, 0], [0.6 * s, h, 0], [0.7 * s, h + 0.3, 0], [0.7 * s, h + 0.9, 0]], 0.17, 5, true);
        b.with(() => (b.translate(0.7 * s, h + 0.9, 0), sphere(b, 0.17, 5, 3)));
      }
      M.use(b, "blossom");
      b.with(() => (b.translate(0, 2.3, 0), sphere(b, 0.12, 5, 2)));
      return;
    }
    case "kelp": {
      for (let s = 0; s < 3; s++) {
        M.use(b, s === 1 ? "leafLight" : "kelp");
        const a = (TAU * s) / 3 + r.float();
        const ox = 0.3 * cos(a), oz = 0.3 * sin(a);
        const h = 3.5 + r.float() * 2;
        const path: V3[] = [];
        for (let k = 0; k <= 6; k++) path.push([ox + 0.35 * sin(k * 1.1 + s), -0.2 + (h * k) / 6, oz]);
        tube(b, path, path.map((_, k) => 0.12 - k * 0.012), 4, false);
        // leaf blades
        for (let k = 1; k < 6; k++) {
          const p = path[k]!;
          const sd = k % 2 ? 1 : -1;
          b.with(() => {
            b.translate(p[0], p[1], p[2]);
            const j = b.nextJitter();
            b.tri([0, 0, 0], [0.55 * sd, 0.35, 0.08], [0.2 * sd, 0.75, 0], j);
            b.tri([0, 0, 0], [0.2 * sd, 0.75, 0], [0.55 * sd, 0.35, 0.08], j);
          });
        }
      }
      return;
    }
    case "coral": {
      const branch = (p: V3, dir: V3, len: number, rad: number, depth: number): void => {
        const q: V3 = [p[0] + dir[0] * len, p[1] + dir[1] * len, p[2] + dir[2] * len];
        tube(b, [p, q], [rad, rad * 0.75], 4, depth === 0);
        if (depth === 0) b.with(() => (b.translate(q[0], q[1], q[2]), sphere(b, rad * 0.9, 4, 2)));
        if (depth <= 0) return;
        const a0 = r.float() * TAU;
        for (let k = 0; k < 2; k++) {
          const a = a0 + k * PI + (r.float() - 0.5) * 0.8;
          const nd: V3 = [dir[0] * 0.5 + 0.75 * cos(a), dir[1] * 0.6 + 0.45, dir[2] * 0.5 + 0.75 * sin(a)];
          const l = hypot(nd[0], nd[1], nd[2]);
          branch(q, [nd[0] / l, nd[1] / l, nd[2] / l], len * 0.75, rad * 0.75, depth - 1);
        }
      };
      M.use(b, r.bool() ? "coral" : "coral2");
      for (let k = 0; k < 3; k++) {
        const a = (TAU * k) / 3 + r.float();
        const d: V3 = [0.45 * cos(a), 1, 0.45 * sin(a)];
        const l = hypot(d[0], d[1], d[2]);
        branch([0, -0.1, 0], [d[0] / l, d[1] / l, d[2] / l], 0.55, 0.15, b.detail < 0.6 ? 1 : 2);
      }
      M.use(b, "rock");
      blob(b, 0.4, r, { subdiv: 0, roughness: 0.3, stretch: [1.2, 0.5, 1.2], floor: 0.1 });
      return;
    }
    case "antenna": {
      M.use(b, "metal");
      cylinder(b, 0.45, 0.35, 0.4, 6, { y0: -0.2 });
      cylinder(b, 0.12, 0.06, 5.6, b.seg(5, 4), { y0: 0.2 });
      for (const [y, rr] of [[2.2, 0.9], [3.6, 0.65], [4.8, 0.4]] as [number, number][]) {
        M.use(b, "metal");
        cylinder(b, rr, rr * 0.9, 0.08, b.seg(6, 4), { y0: y });
        M.use(b, "crystal");
        for (let k = 0; k < 3; k++) {
          const a = (TAU * k) / 3 + y;
          b.with(() => (b.translate(rr * cos(a), y + 0.1, rr * sin(a)), gem(b, 0.14, 0.45, 0.12, 4)));
        }
      }
      M.use(b, "glow");
      b.with(() => (b.translate(0, 5.95, 0), sphere(b, 0.22, 6, 3)));
      return;
    }
  }
}

export function rockMesh(b: MeshBuilder, kind: RockKind, M: Mats, theme: Theme): void {
  const r = b.rng;
  switch (kind) {
    case "rock":
      M.use(b, "rock");
      blob(b, 0.8, r, { subdiv: 0, roughness: 0.35, stretch: [1.3, 0.8, 1], floor: 0.35 });
      if (theme === "winter") (M.use(b, "snow"), b.with(() => (b.translate(0, 0.38, 0), blob(b, 0.55, r, { subdiv: 0, roughness: 0.2, stretch: [1.4, 0.35, 1.1], floor: 0 }))));
      return;
    case "boulder":
      M.use(b, "rock");
      blob(b, 1.6, r, { subdiv: 1, roughness: 0.3, stretch: [1.2, 0.85, 1], floor: 0.3 });
      M.use(b, "rockShade");
      b.with(() => (b.translate(1.5, 0, 0.6), blob(b, 0.7, r, { subdiv: 0, roughness: 0.35, floor: 0.3 })));
      if (theme === "winter") (M.use(b, "snow"), b.with(() => (b.translate(0, 1.05, 0), blob(b, 1.1, r, { subdiv: 0, roughness: 0.2, stretch: [1.3, 0.3, 1.1], floor: 0 }))));
      return;
    case "pebbles":
      for (let i = 0; i < 6; i++) {
        M.use(b, i % 2 ? "rock" : "rockShade");
        const a = (TAU * i) / 6 + r.float();
        b.with(() => (b.translate(0.6 * cos(a) * r.float(), 0, 0.6 * sin(a) * r.float()), blob(b, 0.15 + r.float() * 0.15, r, { subdiv: 0, roughness: 0.3, floor: 0.4 })));
      }
      return;
    case "crystal":
      M.use(b, "rockShade");
      blob(b, 0.7, r, { subdiv: 0, roughness: 0.3, stretch: [1.2, 0.5, 1.2], floor: 0.2 });
      M.use(b, "crystal");
      b.with(() => (b.translate(0, 0.1, 0), crystalCluster(b, 1.8, 5)));
      return;
    case "ice":
      M.use(b, "ice");
      b.with(() => crystalCluster(b, 2.2, 4));
      M.use(b, "snow");
      blob(b, 0.8, r, { subdiv: 0, roughness: 0.2, stretch: [1.3, 0.4, 1.3], floor: 0.1 });
      return;
  }
}

// ------------------------------------------------------------------------------------------------
// Single plant / rock recipes
// ------------------------------------------------------------------------------------------------

export const PlantParams = z.strictObject({
  variant: z.enum(PLANT_KINDS).default("oak"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const plantRecipe = defineRecipe({
  kind: "plant",
  version: 1,
  title: "Plant",
  description: "Tree, bush, flowers, mushroom, cactus, kelp, coral or sci-fi crystal antenna (themes swap trees: sci-fi antennae, underwater kelp/coral, tropical palms, snowy crowns).",
  tags: ["tree", "plant", "pine", "oak", "birch", "palm", "bush", "flower", "mushroom", "cactus", "kelp", "coral", "antenna", "vegetation", "nature", "forest"],
  budgetClass: "prop",
  params: PlantParams,
  build: (p): AssetSpec => {
    const kind = themedPlant(p.variant, p.theme);
    const M = vegMats(palette(p.theme));
    const s = p.scale;
    const h = PLANT_HEIGHT[kind] * s;
    const solid = h > 2;
    return {
      root: {
        name: kind[0]!.toUpperCase() + kind.slice(1),
        type: "prop",
        mesh: (b) => (b.scale(s), plantMesh(b, kind, M, p.theme)),
        collision: solid ? cylinderCollision(0.35 * s, h, [0, h / 2, 0]) : "none",
        tags: [kind, "plant", "nature"],
        behaviours: kind === "kelp" ? [behaviour("swing", { axis: [1, 0, 0], degrees: 6, periodS: 4 })] : [],
      },
      parts: [],
    };
  },
  examples: { pine: { variant: "pine" }, oak: {}, birch: { variant: "birch" }, palm: { variant: "palm" }, bush: { variant: "bush" }, flowers: { variant: "flowers" }, mushroom: { variant: "mushroom" }, cactus: { variant: "cactus" }, kelp: { variant: "kelp" }, coral: { variant: "coral" }, antenna: { variant: "pine", theme: "scifi" }, snowpine: { variant: "pine", theme: "winter" } },
});

export const RockParams = z.strictObject({
  variant: z.enum(ROCK_KINDS).default("rock"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const rockRecipe = defineRecipe({
  kind: "rock",
  version: 1,
  title: "Rock",
  description: "Faceted rock, boulder pair, pebbles, glowing crystal cluster or ice shards.",
  tags: ["rock", "stone", "boulder", "pebble", "crystal", "gem", "ice", "nature"],
  budgetClass: "prop",
  params: RockParams,
  build: (p): AssetSpec => {
    const M = vegMats(palette(p.theme));
    const s = p.scale;
    return {
      root: {
        name: { rock: "Rock", boulder: "Boulder", pebbles: "Pebbles", crystal: "Crystal cluster", ice: "Ice shards" }[p.variant],
        type: "prop",
        mesh: (b) => (b.scale(s), rockMesh(b, p.variant, M, p.theme)),
        collision: p.variant === "pebbles" ? "none" : "auto",
        tags: [p.variant, "rock", "nature"],
        behaviours: p.variant === "crystal" ? [behaviour("light", { colour: palette(p.theme).crystal, range: 4 })] : [],
      },
      parts: [],
    };
  },
  examples: { rock: {}, boulder: { variant: "boulder" }, pebbles: { variant: "pebbles" }, crystal: { variant: "crystal" }, ice: { variant: "ice" }, snowrock: { variant: "boulder", theme: "winter" } },
});

// ------------------------------------------------------------------------------------------------
// Scatter
// ------------------------------------------------------------------------------------------------

const Vec2 = z.tuple([z.number().min(-2048).max(2048), z.number().min(-2048).max(2048)]);

export const ScatterAreaParam = z.union([
  z.strictObject({ kind: z.literal("circle"), centre: Vec2, radius: z.number().positive().max(1024) }),
  z.strictObject({ kind: z.literal("ring"), centre: Vec2, inner: z.number().min(0).max(1024), outer: z.number().positive().max(1024) }),
  z.strictObject({ kind: z.literal("rect"), min: Vec2, max: Vec2 }),
  z.strictObject({ kind: z.literal("polygon"), points: z.array(Vec2).min(3).max(64) }),
]);

export const KeepOutParam = z.union([
  z.strictObject({ kind: z.literal("circle"), centre: Vec2, radius: z.number().positive().max(1024) }),
  z.strictObject({ kind: z.literal("rect"), min: Vec2, max: Vec2 }),
]);

export const CorridorParam = z.strictObject({ from: Vec2, to: Vec2, halfWidth: z.number().positive().max(64) });

export const ScatterItem = z.strictObject({
  kind: z.enum([...PLANT_KINDS, ...ROCK_KINDS] as [string, ...string[]]),
  weight: z.number().min(0).max(100).default(1),
  /** Uniform scale range. */
  scale: z.tuple([Scale, Scale]).default([0.8, 1.25]),
});

export const ScatterParams = z.strictObject({
  area: ScatterAreaParam.default({ kind: "circle", centre: [0, 0], radius: 30 }),
  items: z.array(ScatterItem).min(1).max(8).default(() => [{ kind: "pine", weight: 3 }, { kind: "oak", weight: 2 }, { kind: "bush", weight: 2 }, { kind: "rock", weight: 1 }, { kind: "flowers", weight: 2 }].map((i) => ({ ...i, scale: [0.8, 1.25] as [number, number] }))),
  /** Minimum spacing between items (m). */
  spacing: z.number().min(0.5).max(50).default(4.5),
  maxItems: z.number().int().min(1).max(2048).default(160),
  keepOut: z.array(KeepOutParam).max(32).default([]),
  corridors: z.array(CorridorParam).max(32).default([]),
  maxSlopeDeg: z.number().min(0).max(90).default(32),
  /** Allow items below the water line (underwater themes). */
  allowUnderwater: z.boolean().default(false),
  theme: ThemeSchema.default("medieval"),
});

export type ScatterParamsT = z.output<typeof ScatterParams>;

export const scatterRecipe = defineRecipe({
  kind: "scatter",
  version: 1,
  title: "Vegetation scatter",
  description: "Seeded Poisson-disc scatter of plants and rocks as instance batches (one per species), honouring keep-outs, corridors (e.g. a castle approach), slope and water. Coordinates are world XZ relative to the root position.",
  tags: ["forest", "trees", "scatter", "vegetation", "woods", "garden", "nature", "rocks", "reef"],
  budgetClass: "terrain",
  params: ScatterParams,
  build: (p, seed, ctx): AssetSpec => {
    const pal = palette(p.theme);
    const M = vegMats(pal);
    const [ox, oy, oz] = ctx.position ?? [0, 0, 0];
    const toKeepOut = (k: z.output<typeof KeepOutParam>): KeepOut =>
      k.kind === "circle" ? { kind: "circle", centre: [k.centre[0] + ox, k.centre[1] + oz], radius: k.radius } : { kind: "aabb", box: { min: [k.min[0] + ox, -1e4, k.min[1] + oz], max: [k.max[0] + ox, 1e4, k.max[1] + oz] } };
    const shift = (v: readonly [number, number]): [number, number] => [v[0] + ox, v[1] + oz];
    const a = p.area;
    const area: ScatterArea =
      a.kind === "circle" ? { kind: "circle", centre: shift(a.centre), radius: a.radius }
      : a.kind === "ring" ? { kind: "ring", centre: shift(a.centre), inner: a.inner, outer: a.outer }
      : a.kind === "rect" ? { kind: "rect", min: shift(a.min), max: shift(a.max) }
      : { kind: "polygon", points: a.points.map(shift) };
    const pts = scatterPoints({
      seed: derive(seed, "scatter"),
      area,
      minSpacing: p.spacing,
      maxPoints: p.maxItems,
      itemRadius: Math.min(1.5, p.spacing * 0.3),
      keepOut: [...p.keepOut.map(toKeepOut), ...(ctx.keepOut ?? [])],
      corridors: [...p.corridors.map((c) => ({ from: shift(c.from), to: shift(c.to), halfWidth: c.halfWidth })), ...(ctx.corridors ?? [])],
      ...(ctx.terrain
        ? { ground: { terrain: ctx.terrain, maxSlopeDeg: p.maxSlopeDeg, ...(p.allowUnderwater ? { waterLevel: -1e6, minHeightAboveWater: -1e6 } : {}) } }
        : {}),
    });
    const rng = createRng(derive(seed, "scatter-pick"));
    const total = p.items.reduce((n, it) => n + it.weight, 0) || 1;
    const groups = new Map<string, { position: V3; rotation: ReturnType<typeof qClean>; scale: number; tint: V3 }[]>();
    for (const q of pts) {
      let t = rng.float() * total;
      let item = p.items[p.items.length - 1]!;
      for (const it of p.items) {
        t -= it.weight;
        if (t < 0) {
          item = it;
          break;
        }
      }
      const kind = (ROCK_KINDS as readonly string[]).includes(item.kind) ? item.kind : themedPlant(item.kind as PlantKind, p.theme);
      const sc = item.scale[0] + (item.scale[1] - item.scale[0]) * rng.float();
      const yaw = rng.float() * TAU;
      const tilt = (rng.float() - 0.5) * 0.08;
      const g = 0.9 + rng.float() * 0.1;
      const list = groups.get(kind) ?? [];
      list.push({ position: [q[0] - ox, q[1] - oy, q[2] - oz], rotation: qClean(qMul(qYaw(yaw), qAxisAngle([1, 0, 0], tilt))), scale: Math.round(sc * 1000) / 1000, tint: [g, g * (0.97 + rng.float() * 0.06), g] });
      groups.set(kind, list);
    }
    const instances = [...groups.keys()].sort().map((kind) => ({
      batch: kind,
      mesh: `inst-${kind}`,
      build: (b: MeshBuilder) => ((PLANT_KINDS as readonly string[]).includes(kind) ? plantMesh(b, kind as PlantKind, M, p.theme) : rockMesh(b, kind as RockKind, M, p.theme)),
      items: groups.get(kind)!,
    }));
    const parts: PartSpec[] = [];
    return {
      root: { name: p.theme === "underwater" ? "Reef" : "Woodland", type: "group", tags: ["scatter", "vegetation", p.theme], collision: "none" },
      parts,
      instances,
      extras: { count: pts.length },
    };
  },
  examples: {
    forest: { maxItems: 60, area: { kind: "circle", centre: [0, 0], radius: 22 } },
    clearing: { maxItems: 80, area: { kind: "circle", centre: [0, 0], radius: 24 }, corridors: [{ from: [0, -24], to: [0, 24], halfWidth: 3 }], keepOut: [{ kind: "circle", centre: [0, 0], radius: 7 }] },
    reef: { theme: "underwater", allowUnderwater: true, maxItems: 50, area: { kind: "circle", centre: [0, 0], radius: 16 }, spacing: 3, items: [{ kind: "kelp", weight: 2 }, { kind: "coral", weight: 3 }, { kind: "rock", weight: 1 }] },
    crystals: { theme: "scifi", maxItems: 40, area: { kind: "circle", centre: [0, 0], radius: 18 }, items: [{ kind: "pine", weight: 2 }, { kind: "crystal", weight: 1 }, { kind: "pebbles", weight: 1 }] },
    tropics: { theme: "tropical", maxItems: 40, area: { kind: "circle", centre: [0, 0], radius: 18 }, items: [{ kind: "palm", weight: 3 }, { kind: "bush", weight: 1 }, { kind: "flowers", weight: 1 }] },
  },
});
