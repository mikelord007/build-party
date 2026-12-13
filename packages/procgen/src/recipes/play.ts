/**
 * Play family: obstacle-course pieces, farm, amusement rides, floating islands, spawn pads and
 * quest props. Moving pieces are separate parts with behaviour hooks and animation clips.
 */
import { z } from "zod";
import { createRng, derive } from "@buildparty/simulation";
import type { MeshBuilder } from "../mesh/builder.js";
import { qClean, qYaw } from "../mesh/matrix.js";
import { bevelBox, blob, block, box, boxC, cone, cylinder, disc, extrude, gem, lathe, loft, sphere, torus, triOut, tube } from "../mesh/primitives.js";
import type { V2, V3 } from "../mesh/types.js";
import { cos, sin, PI, TAU, HALF_PI } from "../util/dmath.js";
import type { AnimationClip } from "./animation.js";
import { behaviour, boxCollision, cylinderCollision, sphereCollision } from "./common.js";
import { defineRecipe, Scale } from "./define.js";
import { Mats, archOutline, gableRoof, plate } from "./kit.js";
import { type Palette, type Theme, Theme as ThemeSchema, glowing, matte, palette, shiny } from "./palette.js";
import type { AssetSpec, PartSpec } from "./types.js";
import { plantMesh, vegMats, themedPlant } from "./vegetation.js";

export function playMats(pal: Palette, theme: Theme): Mats {
  const scifi = theme === "scifi";
  return new Mats({
    deck: matte("floorColour", scifi ? "#8C86A8" : "#F2EAD8"),
    side: matte("wallColour", scifi ? "#5E5878" : pal.accent === pal.treasure ? "#F04C12" : pal.accent),
    stripe: matte("accentColour", "#FBC82A"),
    mint: matte("accentColour", "#74F2BE"),
    sky: matte("accentColour", "#2FB4F8"),
    grape: matte("accentColour", "#9866F3"),
    pink: matte("accentColour", "#F27BB6"),
    metal: shiny("metalColour", pal.metal),
    darkMetal: shiny("metalColour", "#5A5468"),
    wood: matte("detailColour", pal.wood),
    woodDark: matte("trimColour", pal.woodDark),
    stone: matte("detailColour", pal.stone),
    stoneShade: matte("detailColour", pal.stoneShade),
    glow: glowing("glowColour", scifi ? "#7FE8FF" : pal.glow, 1.6),
    fire: glowing("glowColour", "#FF8A3C", 2.0),
    fireCore: glowing("glowColour", "#FFE27A", 2.2),
    gold: shiny("accentColour", pal.treasure, 0.8),
    banner: matte("accentColour", pal.banner),
    cream: matte("accentColour", pal.cream),
    roof: matte("roofColour", pal.roof),
    wall: matte("wallColour", "#C8463A"),
    soil: matte("floorColour", "#8A5A3C"),
    soilDark: matte("floorColour", "#6E4430"),
    grass: matte("detailColour", pal.grass),
    grassShade: matte("detailColour", pal.grassShade),
    wheat: matte("foliageColour", "#F2C14E"),
    leaf: matte("foliageColour", pal.leaf),
    carrot: matte("accentColour", "#F28A2E"),
    pumpkin: matte("accentColour", "#F08A24"),
    straw: matte("detailColour", "#E8C86A"),
    cloth: matte("clothColour", "#3E7CB1"),
    rock: matte("detailColour", pal.rock),
    cliff: matte("detailColour", pal.cliff),
    water: matte("baseColour", pal.water),
    snow: matte("detailColour", pal.snow),
    ink: matte("detailColour", "#1E1430"),
  });
}

// ------------------------------------------------------------------------------------------------
// Obstacle course
// ------------------------------------------------------------------------------------------------

export const OBSTACLE_VARIANTS = ["platform", "moving-platform", "hammer", "spinner", "ramp", "bounce-pad", "checkpoint", "respawn-pad"] as const;
export type ObstacleVariant = (typeof OBSTACLE_VARIANTS)[number];

export const ObstacleParams = z.strictObject({
  variant: z.enum(OBSTACLE_VARIANTS).default("platform"),
  /** Platform / ramp footprint (m). */
  width: z.number().min(1).max(30).default(4),
  length: z.number().min(1).max(30).default(4),
  /** Moving platform travel (m, local X) or hammer/spinner arm length. */
  travel: z.number().min(0.5).max(40).default(6),
  /** Seconds per cycle for moving pieces. */
  period: z.number().min(0.5).max(60).default(4),
  /** Checkpoint order (for `checkpoint`). */
  index: z.number().int().min(0).max(255).default(0),
  theme: ThemeSchema.default("medieval"),
});

function deckMesh(b: MeshBuilder, M: Mats, w: number, l: number, h = 0.6): void {
  M.use(b, "side");
  bevelBox(b, w, h, l, 0.12, -h);
  M.use(b, "deck");
  bevelBox(b, w - 0.3, 0.12, l - 0.3, 0.04, -0.06);
  // hazard stripes on the front edge
  M.use(b, "stripe");
  const n = Math.max(2, Math.round(w / 0.8));
  for (let i = 0; i < n; i += 2) boxC(b, -w / 2 + (w * (i + 0.5)) / n, -h / 2, l / 2 + 0.01, w / n, h * 0.5, 0.04);
}

export function buildObstacle(p: z.output<typeof ObstacleParams>): AssetSpec {
  const M = playMats(palette(p.theme), p.theme);
  const { width: w, length: l } = p;
  switch (p.variant) {
    case "platform":
      return { root: { name: "Platform", type: "structure", mesh: (b) => deckMesh(b, M, w, l), tags: ["platform", "obstacle"], anchors: { top: { position: [0, 0, 0] } } }, parts: [] };
    case "moving-platform": {
      const clip: AnimationClip = { name: "move", description: "Platform glides back and forth.", duration: p.period, loop: true, tracks: [{ part: "platform", type: "move", times: [0, p.period / 2, p.period], offsets: [[0, 0, 0], [p.travel, 0, 0], [0, 0, 0]] }] };
      return {
        root: {
          name: "Moving platform",
          type: "group",
          mesh: (b) => {
            // end markers showing the travel
            M.use(b, "metal");
            for (const x of [-0.2, p.travel + 0.2]) cylinder(b, 0.15, 0.12, 0.8, 5, { y0: -2.2, phase: x });
          },
          collision: "none",
          tags: ["platform", "moving", "obstacle"],
        },
        parts: [
          {
            key: "platform",
            name: "Platform",
            type: "structure",
            mesh: (b) => {
              deckMesh(b, M, w, l);
              M.use(b, "glow");
              for (const sx of [-1, 1]) boxC(b, (sx * w) / 2, -0.3, 0, 0.06, 0.1, l * 0.8);
            },
            collision: boxCollision([w / 2, 0.3, l / 2], [0, -0.3, 0]),
            tags: ["platform", "kinematic"],
            behaviours: [behaviour("mover", { offset: [p.travel, 0, 0], periodS: p.period })],
            anchors: { top: { position: [0, 0, 0] } },
          },
        ],
        animations: [clip],
      };
    }
    case "hammer": {
      const arm = p.travel;
      return {
        root: {
          name: "Swinging hammer",
          type: "structure",
          mesh: (b) => {
            M.use(b, "darkMetal");
            for (const sx of [-1, 1]) {
              b.with(() => (b.translate((sx * w) / 2, 0, 0), bevelBox(b, 0.5, arm + 1.5, 0.5, 0.08)));
            }
            M.use(b, "side");
            boxC(b, 0, arm + 1.6, 0, w + 0.8, 0.5, 0.7);
            M.use(b, "stripe");
            boxC(b, 0, arm + 1.6, 0.36, w * 0.5, 0.3, 0.04);
          },
          collision: "auto",
          tags: ["hammer", "obstacle", "trap"],
        },
        parts: [
          {
            key: "hammer",
            name: "Hammer",
            type: "prop",
            position: [0, arm + 1.3, 0],
            mesh: (b) => {
              M.use(b, "metal");
              cylinder(b, 0.12, 0.12, arm - 0.6, 5, { y0: -(arm - 0.6) });
              b.with(() => {
                b.translate(0, -arm + 0.2, 0);
                b.rotateX(HALF_PI);
                M.use(b, "side");
                cylinder(b, 0.75, 0.75, 2.0, b.seg(8, 6), { y0: -1.0 });
                M.use(b, "stripe");
                for (const y of [-1.02, 0.86]) cylinder(b, 0.78, 0.78, 0.16, b.seg(8, 6), { y0: y });
              });
            },
            gradient: false,
            collision: sphereCollision(0.9, [0, -arm + 0.2, 0]),
            tags: ["hammer", "kinematic", "hazard"],
            behaviours: [behaviour("swing", { axis: [1, 0, 0], degrees: 60, periodS: p.period, knockback: 12 })],
          },
        ],
        animations: [{ name: "swing", description: "Hammer swings across the path.", duration: p.period, loop: true, tracks: [{ part: "hammer", type: "swing", axis: [1, 0, 0], amplitudeDeg: 60, period: p.period }] }],
      };
    }
    case "spinner": {
      const arm = p.travel;
      return {
        root: {
          name: "Spinning bar",
          type: "structure",
          mesh: (b) => {
            M.use(b, "side");
            cylinder(b, 1.0, 1.2, 0.4, b.seg(10, 6));
            M.use(b, "darkMetal");
            cylinder(b, 0.35, 0.3, 1.1, b.seg(8, 5), { y0: 0.4 });
          },
          collision: cylinderCollision(1.1, 1.5, [0, 0.75, 0]),
          tags: ["spinner", "obstacle", "sweeper"],
        },
        parts: [
          {
            key: "bar",
            name: "Sweeper bar",
            type: "prop",
            position: [0, 1.2, 0],
            mesh: (b) => {
              M.use(b, "stripe");
              cylinder(b, 0.5, 0.5, 0.35, b.seg(8, 5), { y0: -0.1 });
              for (const s of [1, -1]) {
                b.with(() => {
                  b.rotateZ(-HALF_PI * s);
                  M.use(b, "side");
                  cylinder(b, 0.22, 0.22, arm, b.seg(6, 4), { y0: 0.3 });
                  M.use(b, "pink");
                  b.translate(0, arm + 0.3, 0);
                  sphere(b, 0.35, 6, 4);
                });
              }
            },
            gradient: false,
            collision: boxCollision([arm + 0.6, 0.3, 0.3], [0, 0.1, 0]),
            tags: ["spinner", "kinematic", "hazard"],
            behaviours: [behaviour("spin", { axis: [0, 1, 0], periodS: p.period, knockback: 8 })],
          },
        ],
        animations: [{ name: "spin", description: "Bar sweeps around.", duration: p.period, loop: true, tracks: [{ part: "bar", type: "spin", axis: [0, 1, 0], period: p.period }] }],
      };
    }
    case "ramp": {
      const h = Math.min(l * 0.45, 3);
      return {
        root: {
          name: "Ramp",
          type: "structure",
          mesh: (b) => {
            M.use(b, "side");
            b.with(() => {
              b.rotateY(-HALF_PI);
              b.translate(0, 0, -w / 2);
              extrude(b, [[-l / 2, 0], [l / 2, 0], [l / 2, h], [l / 2 - 0.6, h]], w);
            });
            M.use(b, "stripe");
            for (let i = 0; i < 3; i++) {
              const t0 = 0.2 + i * 0.25, t1 = t0 + 0.1;
              const z0 = -l / 2 + (l - 0.6) * t0, z1 = -l / 2 + (l - 0.6) * t1;
              const y0 = (h * (z0 + l / 2)) / (l - 0.6) + 0.02, y1 = (h * (z1 + l / 2)) / (l - 0.6) + 0.02;
              b.quad([-w / 2 + 0.2, y0, z0], [-w / 2 + 0.2, y1, z1], [w / 2 - 0.2, y1, z1], [w / 2 - 0.2, y0, z0]);
            }
          },
          tags: ["ramp", "jump", "obstacle"],
          anchors: { top: { position: [0, h, l / 2 - 0.3] } },
        },
        parts: [],
      };
    }
    case "bounce-pad":
      return {
        root: {
          name: "Bounce pad",
          type: "structure",
          mesh: (b) => {
            M.use(b, "darkMetal");
            cylinder(b, 1.3, 1.2, 0.35, b.seg(10, 6));
            M.use(b, "mint");
            cylinder(b, 1.0, 0.95, 0.15, b.seg(10, 6), { y0: 0.35 });
            M.use(b, "glow");
            for (let i = 0; i < 3; i++) b.with(() => (b.translate(0, 0.52 + i * 0.01, 0.0), b.rotateY((TAU * i) / 3), extrude(b, [[-0.15, 0], [0.15, 0], [0, 0.35]].map(([x, y]) => [x!, y! - 0.6] as V2), 0.02)));
          },
          collision: cylinderCollision(1.3, 0.5, [0, 0.25, 0]),
          tags: ["bounce", "jump", "pad", "obstacle"],
          behaviours: [behaviour("interact", { verb: "bounce", impulse: 14 })],
          anchors: { top: { position: [0, 0.5, 0] } },
        },
        parts: [],
      };
    case "checkpoint":
      return {
        root: {
          name: `Checkpoint ${p.index}`,
          type: "checkpoint",
          mesh: (b) => {
            M.use(b, "stone");
            cylinder(b, 1.6, 1.7, 0.25, b.seg(10, 6));
            M.use(b, "glow");
            cylinder(b, 1.2, 1.2, 0.05, b.seg(10, 6), { y0: 0.25 });
            M.use(b, "metal");
            b.with(() => (b.translate(1.4, 0, 0), cylinder(b, 0.08, 0.07, 3.2, 5)));
            M.use(b, "banner");
            b.with(() => (b.translate(1.44, 2.1, -0.03), extrude(b, [[0, 0], [1.3, 0.45], [0, 1.0]], 0.06)));
            M.use(b, "gold");
            b.with(() => (b.translate(1.4, 3.25, 0), sphere(b, 0.15, 5, 3)));
          },
          collision: cylinderCollision(1.6, 3, [0, 1.5, 0], "trigger"),
          tags: ["checkpoint", "flag", "save"],
          behaviours: [behaviour("checkpoint", { index: p.index })],
          anchors: { respawn: { position: [0, 0.3, 0] } },
        },
        parts: [],
      };
    case "respawn-pad":
      return {
        root: {
          name: "Respawn pad",
          type: "spawn",
          mesh: (b) => {
            M.use(b, "darkMetal");
            cylinder(b, 1.5, 1.6, 0.3, b.seg(8, 6), { phase: PI / 8 });
            M.use(b, "sky");
            cylinder(b, 1.2, 1.2, 0.08, b.seg(8, 6), { y0: 0.3, phase: PI / 8 });
            M.use(b, "glow");
            for (let i = 0; i < 4; i++) b.with(() => (b.rotateY((TAU * i) / 4), boxC(b, 0, 0.36, 1.35, 0.5, 0.06, 0.12)));
          },
          collision: cylinderCollision(1.6, 0.4, [0, 0.2, 0]),
          tags: ["respawn", "spawn", "pad"],
          behaviours: [behaviour("respawn", {})],
          anchors: { spawn: { position: [0, 0.4, 0] } },
        },
        parts: [],
      };
  }
}

export const obstacleRecipe = defineRecipe({
  kind: "obstacle",
  version: 1,
  title: "Obstacle course piece",
  description: "Obby pieces: platform, moving platform, swinging hammer, spinning bar, ramp, bounce pad, checkpoint flag and respawn pad. Moving parts carry behaviour hooks and clips.",
  tags: ["obstacle", "obby", "parkour", "platform", "hammer", "spinner", "ramp", "jump", "checkpoint", "respawn", "course"],
  budgetClass: "prop",
  params: ObstacleParams,
  build: (p) => buildObstacle(p),
  examples: { platform: {}, mover: { variant: "moving-platform" }, hammer: { variant: "hammer", width: 5 }, spinner: { variant: "spinner", travel: 4 }, ramp: { variant: "ramp", length: 6 }, bounce: { variant: "bounce-pad" }, checkpoint: { variant: "checkpoint", index: 1 }, respawn: { variant: "respawn-pad" } },
});

// ------------------------------------------------------------------------------------------------
// Farm
// ------------------------------------------------------------------------------------------------

export const CROPS = ["wheat", "carrot", "pumpkin", "corn"] as const;
export type Crop = (typeof CROPS)[number];
export const CROP_STAGES = 4;

/** Crop mesh for one 2 x 2 m plot at a growth stage (0 = seedling .. 3 = ripe). */
export function cropMesh(b: MeshBuilder, M: Mats, crop: Crop, stage: number): void {
  const g = (stage + 1) / CROP_STAGES;
  const r = b.rng;
  for (let ix = 0; ix < 3; ix++) {
    for (let iz = 0; iz < 3; iz++) {
      const x = -0.6 + ix * 0.6 + (r.float() - 0.5) * 0.1, z = -0.6 + iz * 0.6 + (r.float() - 0.5) * 0.1;
      b.with(() => {
        b.translate(x, 0.12, z);
        switch (crop) {
          case "wheat": {
            M.use(b, stage >= 3 ? "wheat" : "leaf");
            for (let k = 0; k < 2; k++) {
              const a = PI * k + r.float();
              const h = 0.25 + g * 0.75;
              b.tri([0.05 * cos(a), 0, 0.05 * sin(a)], [0.05 * cos(a + 2), 0, 0.05 * sin(a + 2)], [0.08 * cos(a), h, 0.08 * sin(a)]);
              b.tri([0.05 * cos(a + 2), 0, 0.05 * sin(a + 2)], [0.05 * cos(a), 0, 0.05 * sin(a)], [0.08 * cos(a), h, 0.08 * sin(a)]);
            }
            if (stage >= 2) {
              M.use(b, "wheat");
              b.with(() => (b.translate(0.05, 0.25 + g * 0.75, 0), gem(b, 0.06, 0.18, 0.04, 4)));
            }
            break;
          }
          case "carrot": {
            M.use(b, "leaf");
            for (let k = 0; k < 3; k++) {
              const a = (TAU * k) / 3;
              b.with(() => (b.rotateY(a), extrude(b, [[-0.05, 0], [0.05, 0], [0.12, 0.15 + g * 0.3], [0, 0.2 + g * 0.35]], 0.02)));
            }
            if (stage >= 3) {
              M.use(b, "carrot");
              cylinder(b, 0.09, 0.07, 0.08, 5, { y0: -0.04 });
            }
            break;
          }
          case "pumpkin": {
            if ((ix + iz) % 2) break;
            M.use(b, "leaf");
            for (let k = 0; k < 3; k++) {
              const a = (TAU * k) / 3 + 0.4;
              b.tri([0, 0.02, 0], [0.32 * cos(a + 0.3), 0.02, 0.32 * sin(a + 0.3)], [0.32 * cos(a - 0.3), 0.02, 0.32 * sin(a - 0.3)]);
            }
            if (stage >= 1) {
              M.use(b, stage >= 3 ? "pumpkin" : "leaf");
              const s = 0.1 + g * 0.22;
              b.with(() => (b.translate(0, s * 0.8, 0), b.scale(1, 0.75, 1), lathe(b, [[0, -s], [s, -s * 0.35], [s, s * 0.35], [0.04, s]], b.seg(7, 5))));
              M.use(b, "woodDark");
              b.with(() => (b.translate(0, s * 1.5, 0), cylinder(b, 0.03, 0.02, 0.08, 4)));
            }
            break;
          }
          case "corn": {
            if ((ix + iz) % 2) break;
            M.use(b, "leaf");
            const h = 0.3 + g * 1.6;
            cylinder(b, 0.05, 0.03, h, 4);
            for (let k = 0; k < 2; k++) b.with(() => (b.translate(0, h * (0.35 + k * 0.3), 0), b.rotateY(k * 2.6), extrude(b, [[0, 0], [0.4, 0.15], [0.45, 0.1]], 0.02)));
            if (stage >= 3) {
              M.use(b, "wheat");
              b.with(() => (b.translate(0.07, h * 0.6, 0), cylinder(b, 0.06, 0.03, 0.3, 5)));
            }
            break;
          }
        }
      });
    }
  }
}

function barnMesh(b: MeshBuilder, M: Mats): void {
  const w = 6, d = 8, h = 3.6;
  M.use(b, "stoneShade");
  box(b, [-w / 2 - 0.15, -1, -d / 2 - 0.15], [w / 2 + 0.15, 0.3, d / 2 + 0.15]);
  M.use(b, "wall");
  block(b, w, h, d, 0.3);
  // gambrel-ish roof: steep lower gable + shallow upper
  M.use(b, "roof");
  gableRoof(b, w + 0.4, 2.6, d + 0.4, h + 0.3, 0.3);
  M.use(b, "cream");
  // white X doors and trims on the gable end (+Z)
  b.with(() => {
    b.translate(0, 0.3, d / 2);
    boxC(b, 0, 1.3, 0.04, 2.8, 2.6, 0.06);
    M.use(b, "wall");
    boxC(b, -0.72, 1.3, 0.08, 1.25, 2.4, 0.04);
    boxC(b, 0.72, 1.3, 0.08, 1.25, 2.4, 0.04);
    M.use(b, "cream");
    for (const sx of [-1, 1]) {
      b.with(() => (b.translate(sx * 0.72, 1.3, 0.12), b.rotateZ(0.95), boxC(b, 0, 0, 0, 0.14, 2.6, 0.04)));
      b.with(() => (b.translate(sx * 0.72, 1.3, 0.12), b.rotateZ(-0.95), boxC(b, 0, 0, 0, 0.14, 2.6, 0.04)));
    }
    boxC(b, 0, 2.65, 0.06, 3.0, 0.14, 0.08);
  });
  M.use(b, "wall");
  b.with(() => (b.translate(0, h + 1.1, d / 2 + 0.2), plate(b, archOutline(0.9, 0.9, 3), 0.05)));
  M.use(b, "glow");
  b.with(() => (b.translate(0, h + 1.15, d / 2 + 0.25), plate(b, archOutline(0.6, 0.7, 3), 0.03)));
  M.use(b, "straw");
  for (let i = 0; i < 2; i++) b.with(() => (b.translate(w / 2 + 0.9, 0.45, -1.2 + i * 1.3), b.rotateX(HALF_PI), cylinder(b, 0.45, 0.45, 1.0, 7, { y0: -0.5 })));
}

function scarecrowMesh(b: MeshBuilder, M: Mats): void {
  M.use(b, "woodDark");
  cylinder(b, 0.07, 0.06, 2.3, 5, { y0: -0.3 });
  boxC(b, 0, 1.55, 0, 1.7, 0.08, 0.08);
  M.use(b, "cloth");
  taper(b);
  M.use(b, "straw");
  for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.9, 1.55, 0), cone(b, 0.12, 0.25, 5)));
  b.with(() => (b.translate(0, 2.05, 0), sphere(b, 0.27, 6, 4)));
  M.use(b, "wheat");
  b.with(() => (b.translate(0, 2.25, 0), cylinder(b, 0.48, 0.42, 0.05, 7), cylinder(b, 0.26, 0.2, 0.25, 7, { y0: 0.05 })));
  M.use(b, "ink");
  for (const sx of [-1, 1]) boxC(b, sx * 0.09, 2.08, 0.25, 0.06, 0.06, 0.04);
}

function taper(b: MeshBuilder): void {
  loft(b, [
    [[-0.32, 0.7, -0.18], [0.32, 0.7, -0.18], [0.32, 0.7, 0.18], [-0.32, 0.7, 0.18]],
    [[-0.38, 1.72, -0.16], [0.38, 1.72, -0.16], [0.38, 1.72, 0.16], [-0.38, 1.72, 0.16]],
  ], { capStart: true, capEnd: true });
  boxC(b, 0, 1.55, 0, 1.4, 0.3, 0.3);
}

export const FarmParams = z.strictObject({
  rows: z.number().int().min(1).max(8).default(3),
  cols: z.number().int().min(1).max(8).default(4),
  crops: z.array(z.enum(CROPS)).min(1).max(4).default(["wheat", "carrot", "pumpkin", "corn"]),
  /** Growth stage shown at build time (0..3); `crop` behaviours advance it at runtime. */
  stage: z.number().int().min(0).max(3).default(3),
  barn: z.boolean().default(true),
  scarecrow: z.boolean().default(true),
  fence: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});

export const farmRecipe = defineRecipe({
  kind: "farm",
  version: 1,
  title: "Farm",
  description: "Plot tiles with crops (wheat, carrot, pumpkin, corn) whose four growth stages are distinct meshes (extra meshes crop-<crop>-<stage>), a red barn, scarecrow and fence.",
  tags: ["farm", "crops", "field", "barn", "scarecrow", "garden", "plots", "harvest", "wheat", "pumpkin"],
  budgetClass: "landmark",
  params: FarmParams,
  build: (p): AssetSpec => {
    const M = playMats(palette(p.theme), p.theme);
    const plot = 2.2;
    const fw = p.cols * plot, fd = p.rows * plot;
    const parts: PartSpec[] = [];
    for (let r = 0; r < p.rows; r++) {
      for (let c = 0; c < p.cols; c++) {
        const crop = p.crops[(r + c * 0) % p.crops.length]!;
        const stage = p.stage;
        parts.push({
          key: `plot-${r}-${c}`,
          name: `${crop[0]!.toUpperCase()}${crop.slice(1)} plot`,
          type: "prop",
          position: [-fw / 2 + plot * (c + 0.5), 0, -fd / 2 + plot * (r + 0.5)],
          mesh: (b) => {
            M.use(b, "soil");
            bevelBox(b, 2.0, 0.22, 2.0, 0.06, -0.1);
            M.use(b, "soilDark");
            for (let k = 0; k < 3; k++) boxC(b, 0, 0.13, -0.6 + k * 0.6, 1.8, 0.06, 0.22);
            cropMesh(b, M, crop, stage);
          },
          collision: "none",
          tags: ["plot", "crop", crop],
          behaviours: [behaviour("crop", { crop, stage, stages: CROP_STAGES, growS: 60 })],
        });
      }
    }
    if (p.barn) parts.push({ key: "barn", name: "Barn", type: "structure", position: [fw / 2 + 5.5, 0, -fd / 2 + 2], rotation: qClean(qYaw(-HALF_PI)), mesh: (b) => barnMesh(b, M), tags: ["barn", "building"], anchors: { door: { position: [0, 0, 5] } } });
    if (p.scarecrow) parts.push({ key: "scarecrow", name: "Scarecrow", type: "prop", position: [0, 0, fd / 2 + 1.2], mesh: (b) => scarecrowMesh(b, M), collision: cylinderCollision(0.3, 2.3, [0, 1.15, 0]), tags: ["scarecrow"] });
    if (p.fence) {
      parts.push({
        key: "fence",
        name: "Fence",
        type: "structure",
        mesh: (b) => {
          const x0 = -fw / 2 - 0.6, x1 = fw / 2 + 0.6, z0 = -fd / 2 - 0.6, z1 = fd / 2 + 0.6;
          const runs: [V3, V3][] = [[[x0, 0, z0], [x1, 0, z0]], [[x1, 0, z0], [x1, 0, z1]], [[x0, 0, z1], [-0.8, 0, z1]], [[0.8, 0, z1], [x1, 0, z1]], [[x0, 0, z0], [x0, 0, z1]]];
          for (const [a, c] of runs) {
            const len = Math.sqrt((c[0] - a[0]) ** 2 + (c[2] - a[2]) ** 2);
            const posts = Math.max(2, Math.round(len / 1.6) + 1);
            M.use(b, "wood");
            for (let i = 0; i < posts; i++) {
              const t = i / (posts - 1);
              b.with(() => (b.translate(a[0] + (c[0] - a[0]) * t, 0, a[2] + (c[2] - a[2]) * t), block(b, 0.16, 0.95, 0.16)));
            }
            M.use(b, "woodDark");
            const horiz = Math.abs(c[0] - a[0]) > Math.abs(c[2] - a[2]);
            for (const y of [0.35, 0.7]) {
              if (horiz) box(b, [Math.min(a[0], c[0]), y, a[2] - 0.04], [Math.max(a[0], c[0]), y + 0.12, a[2] + 0.04]);
              else box(b, [a[0] - 0.04, y, Math.min(a[2], c[2])], [a[0] + 0.04, y + 0.12, Math.max(a[2], c[2])]);
            }
          }
        },
        tags: ["fence"],
        collision: "none",
      });
    }
    const extraMeshes: Record<string, (b: MeshBuilder) => void> = {};
    for (const crop of p.crops) for (let s = 0; s < CROP_STAGES; s++) extraMeshes[`crop-${crop}-${s}`] = (b) => cropMesh(b, M, crop, s);
    return {
      root: { name: "Farm", type: "group", tags: ["farm", "crops"], collision: "none", anchors: { gate: { position: [0, 0, fd / 2 + 0.6] } } },
      parts,
      extraMeshes,
      extras: { cropStages: CROP_STAGES },
    };
  },
  examples: { farm: {}, sprouts: { stage: 1, barn: false, rows: 2, cols: 3 }, pumpkins: { crops: ["pumpkin"], rows: 2, cols: 2, scarecrow: true, barn: false } },
});

// ------------------------------------------------------------------------------------------------
// Rides
// ------------------------------------------------------------------------------------------------

export const RideParams = z.strictObject({
  variant: z.enum(["carousel", "ferris-wheel"]).default("carousel"),
  seats: z.number().int().min(4).max(12).default(8),
  /** Seconds per revolution. */
  period: z.number().min(4).max(120).default(16),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export function buildRide(p: z.output<typeof RideParams>): AssetSpec {
  const M = playMats(palette(p.theme), p.theme);
  const n = p.seats;
  const seatCols = ["mint", "sky", "pink", "grape", "stripe"];
  if (p.variant === "carousel") {
    const R = 4.2;
    const anchors: Record<string, { position: V3; rotation: [number, number, number, number] }> = {};
    for (let i = 0; i < n; i++) {
      const a = (TAU * i) / n;
      anchors[`seat${i + 1}`] = { position: [R * 0.72 * cos(a), 1.45, R * 0.72 * sin(a)], rotation: qClean(qYaw(-a)) as [number, number, number, number] };
    }
    return {
      root: {
        name: "Carousel",
        type: "structure",
        mesh: (b) => {
          M.use(b, "stoneShade");
          cylinder(b, R + 0.6, R + 0.7, 0.35, b.seg(16, 8));
          M.use(b, "cream");
          cylinder(b, R + 0.4, R + 0.4, 0.1, b.seg(16, 8), { y0: 0.35 });
        },
        collision: cylinderCollision(R + 0.7, 0.45, [0, 0.22, 0]),
        tags: ["carousel", "ride", "merry-go-round", "amusement", "fair"],
        behaviours: [behaviour("ride", { seats: n, periodS: p.period })],
        // rest-pose copies of the platform's seat anchors (the live ones ride on the platform part)
        anchors: Object.fromEntries(Object.entries(anchors).map(([k, a]) => [k, { position: [a.position[0], a.position[1] + 0.45, a.position[2]] as V3, rotation: a.rotation }])),
      },
      parts: [
        {
          key: "platform",
          name: "Rotating platform",
          type: "structure",
          position: [0, 0.45, 0],
          mesh: (b) => {
            M.use(b, "deck");
            cylinder(b, R, R, 0.25, b.seg(16, 8));
            M.use(b, "stripe");
            cylinder(b, R + 0.05, R + 0.05, 0.12, b.seg(16, 8), { y0: 0.06 });
            M.use(b, "metal");
            cylinder(b, 0.45, 0.4, 4.4, b.seg(8, 6));
            M.use(b, "gold");
            for (let i = 0; i < n; i++) {
              const a = (TAU * i) / n;
              b.with(() => (b.translate(R * 0.72 * cos(a), 0.25, R * 0.72 * sin(a)), cylinder(b, 0.06, 0.06, 4.1, 5)));
            }
            // seats: chunky toy ponies (body + head + legs)
            for (let i = 0; i < n; i++) {
              const a = (TAU * i) / n;
              M.use(b, seatCols[i % seatCols.length]!);
              b.with(() => {
                b.translate(R * 0.72 * cos(a), 1.2 + (i % 2) * 0.25, R * 0.72 * sin(a));
                b.rotateY(-a);
                bevelBox(b, 0.42, 0.45, 1.1, 0.12, -0.2);
                b.with(() => (b.translate(0, 0.2, -0.55), b.rotateX(-0.5), bevelBox(b, 0.3, 0.55, 0.32, 0.08)));
                for (const [lx, lz] of [[-0.14, 0.35], [0.14, 0.35], [-0.14, -0.35], [0.14, -0.35]] as V2[]) boxC(b, lx, -0.4, lz, 0.1, 0.4, 0.1);
                M.use(b, "banner");
                boxC(b, 0, 0.3, 0.05, 0.46, 0.08, 0.5);
              });
            }
            // canopy
            b.translate(0, 4.4, 0);
            for (let i = 0; i < 2 * n; i++) {
              M.use(b, i % 2 ? "cream" : "banner");
              const a0 = (TAU * i) / (2 * n), a1 = (TAU * (i + 1)) / (2 * n);
              const P = (a: number, r: number, y: number): V3 => [r * cos(a), y, r * sin(a)];
              const j = b.nextJitter();
              triOut(b, P(a0, R + 0.4, 0), P(a1, R + 0.4, 0), [0, 1.6, 0], [0, -2, 0], j);
              triOut(b, P(a0, R + 0.4, 0), P(a1, R + 0.4, 0), [0, 0.3, 0], [0, 3, 0], j);
              triOut(b, P(a0, R + 0.4, 0), P(a0, R + 0.4, -0.45), P(a1, R + 0.4, -0.45), [0, -0.2, 0]);
              triOut(b, P(a0, R + 0.4, 0), P(a1, R + 0.4, -0.45), P(a1, R + 0.4, 0), [0, -0.2, 0]);
            }
            M.use(b, "gold");
            b.with(() => (b.translate(0, 1.6, 0), cylinder(b, 0.05, 0.05, 0.5, 4), b.translate(0, 0.55, 0), sphere(b, 0.18, 6, 3)));
          },
          gradient: false,
          collision: cylinderCollision(R, 0.3, [0, 0.12, 0]),
          tags: ["platform", "kinematic", "spinning"],
          anchors,
          behaviours: [behaviour("spin", { axis: [0, 1, 0], periodS: p.period })],
        },
      ],
      animations: [{ name: "spin", description: "Carousel turns.", duration: p.period, loop: true, tracks: [{ part: "platform", type: "spin", axis: [0, 1, 0], period: p.period }] }],
    };
  }
  // ferris wheel: wheel turns about local Z (plane XY facing +Z), gondolas counter-rotate to stay level
  const R = 7;
  const hub = R + 1.6;
  const parts: PartSpec[] = [
    {
      key: "wheel",
      name: "Wheel",
      type: "structure",
      position: [0, hub, 0],
      mesh: (b) => {
        for (const z of [-0.9, 0.9]) {
          M.use(b, "side");
          b.with(() => (b.translate(0, 0, z), torus(b, R, 0.16, b.seg(16, 10), 4)));
          M.use(b, "metal");
          for (let i = 0; i < n; i++) {
            const a = (TAU * i) / n;
            tube(b, [[0, 0, z], [R * cos(a), R * sin(a), z]], 0.07, 4, false);
          }
          M.use(b, "glow");
          for (let i = 0; i < n * 2; i++) {
            const a = (TAU * (i + 0.5)) / (n * 2);
            b.with(() => (b.translate(R * cos(a), R * sin(a), z * 1.2), sphere(b, 0.14, 4, 2)));
          }
        }
        M.use(b, "metal");
        for (let i = 0; i < n; i++) {
          const a = (TAU * i) / n;
          b.with(() => (b.translate(R * cos(a), R * sin(a), 0), b.rotateX(HALF_PI), cylinder(b, 0.08, 0.08, 1.9, 4, { y0: -0.95 })));
        }
        M.use(b, "stripe");
        b.with(() => (b.rotateX(HALF_PI), cylinder(b, 0.7, 0.7, 2.2, b.seg(8, 6), { y0: -1.1 })));
      },
      gradient: false,
      collision: "none",
      tags: ["wheel", "kinematic", "spinning"],
      behaviours: [behaviour("spin", { axis: [0, 0, 1], periodS: p.period })],
    },
  ];
  const tracks: AnimationClip["tracks"] = [{ part: "wheel", type: "spin", axis: [0, 0, 1], period: p.period }];
  const rootAnchors: Record<string, { position: V3 }> = {};
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n;
    const key = `gondola-${i + 1}`;
    parts.push({
      key,
      parent: "wheel",
      name: `Gondola ${i + 1}`,
      type: "prop",
      position: [R * cos(a), R * sin(a), 0],
      mesh: (b) => {
        M.use(b, "metal");
        cylinder(b, 0.05, 0.05, 1.0, 4, { y0: -1.0 });
        M.use(b, seatCols[i % seatCols.length]!);
        b.translate(0, -1.0, 0);
        lathe(b, [[0.5, -0.9], [0.85, -0.7], [0.9, -0.2], [0.75, -0.15], [0.7, -0.6]], b.seg(8, 6));
        M.use(b, "banner");
        b.with(() => (b.translate(0, 0.1, 0), cone(b, 0.75, 0.45, b.seg(8, 6), { y0: 0 })));
        M.use(b, "metal");
        for (let k = 0; k < 4; k++) b.with(() => (b.rotateY(PI / 4 + (k * PI) / 2), b.translate(0.62, -0.2, 0), cylinder(b, 0.03, 0.03, 0.32, 3)));
      },
      gradient: false,
      collision: boxCollision([0.9, 0.5, 0.9], [0, -1.6, 0]),
      tags: ["gondola", "seat"],
      anchors: { seat: { position: [0, -1.65, 0] } },
    });
    tracks.push({ part: key, type: "spin", axis: [0, 0, 1], period: -p.period });
    rootAnchors[`seat${i + 1}`] = { position: [Math.round(R * cos(a) * 1000) / 1000, Math.round((hub + R * sin(a) - 1.65) * 1000) / 1000, 0] };
  }
  return {
    root: {
      name: "Ferris wheel",
      type: "structure",
      mesh: (b) => {
        M.use(b, "stoneShade");
        bevelBox(b, 6, 0.5, 4.2, 0.1);
        M.use(b, "side");
        for (const z of [-1.4, 1.4]) {
          for (const sx of [-1, 1]) tube(b, [[sx * 3.2, 0.4, z], [0, hub, z * 0.85]], 0.18, 5, true);
          b.with(() => (b.translate(0, hub, z * 0.85), sphere(b, 0.3, 6, 3)));
        }
        M.use(b, "stripe");
        bevelBox(b, 2.0, 2.2, 1.6, 0.1, 0.5);
        M.use(b, "glow");
        b.with(() => (b.translate(0, 1.0, 0.81), plate(b, archOutline(0.8, 1.2, 3), 0.04)));
      },
      collision: boxCollision([3, 1.4, 2.1], [0, 1.4, 0]),
      tags: ["ferris-wheel", "ride", "wheel", "amusement", "fair"],
      behaviours: [behaviour("ride", { seats: n, periodS: p.period })],
      anchors: rootAnchors,
    },
    parts,
    animations: [{ name: "spin", description: "Wheel turns; gondolas counter-rotate to stay level.", duration: p.period, loop: true, tracks }],
  };
}

export const rideRecipe = defineRecipe({
  kind: "ride",
  version: 1,
  title: "Amusement ride",
  description: "Carousel with pony seats or a small ferris wheel with level gondolas; seat anchors and a looping spin clip.",
  tags: ["ride", "carousel", "ferris", "wheel", "fair", "funfair", "amusement", "park", "seat"],
  budgetClass: "building",
  params: RideParams,
  build: (p) => {
    const spec = buildRide(p);
    if (p.scale !== 1) spec.root = { ...spec.root, scale: [p.scale, p.scale, p.scale] };
    return spec;
  },
  examples: { carousel: {}, "ferris-wheel": { variant: "ferris-wheel" } },
});

// ------------------------------------------------------------------------------------------------
// Floating island
// ------------------------------------------------------------------------------------------------

export const FloatingIslandParams = z.strictObject({
  radius: z.number().min(3).max(60).default(9),
  /** Depth of the rocky underside relative to the radius. */
  depth: z.number().min(0.3).max(3).default(1.1),
  trees: z.number().int().min(0).max(24).default(4),
  waterfall: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});

export const floatingIslandRecipe = defineRecipe({
  kind: "floating-island",
  version: 1,
  title: "Floating island",
  description: "Sky island: grassy top (surface at y = 0), layered rocky underside tapering to a point, trees, dangling rocks and an optional waterfall.",
  tags: ["island", "floating", "sky", "fantasy", "platform", "cloud"],
  budgetClass: "building",
  params: FloatingIslandParams,
  build: (p, seed): AssetSpec => {
    const pal = palette(p.theme);
    const M = playMats(pal, p.theme);
    const V = vegMats(pal);
    const rng = createRng(derive(seed, "island"));
    const n = 12;
    const radii: number[] = [];
    for (let i = 0; i < n; i++) radii.push(p.radius * (0.8 + rng.float() * 0.3));
    const ring = (scale: number, y: number, wob = 0): V3[] =>
      radii.map((r, i) => {
        const a = (TAU * i) / n;
        const rr = r * scale * (1 + (wob ? (rng.float() - 0.5) * wob : 0));
        return [rr * cos(a), y, rr * sin(a)];
      });
    const D = p.radius * p.depth;
    const top = ring(1, 0);
    const lip = ring(1.02, -0.6);
    const layers = [ring(0.92, -D * 0.25, 0.1), ring(0.7, -D * 0.5, 0.15), ring(0.42, -D * 0.75, 0.2), ring(0.12, -D, 0.2)];
    const treeSpots: V3[] = [];
    for (let i = 0; i < p.trees; i++) {
      const a = rng.float() * TAU, d = p.radius * (0.25 + rng.float() * 0.5);
      treeSpots.push([d * cos(a), 0, d * sin(a)]);
    }
    const parts: PartSpec[] = [];
    if (p.trees > 0) {
      parts.push({
        key: "trees",
        name: "Trees",
        type: "vegetation",
        mesh: (b) => {
          treeSpots.forEach((q, i) => b.with(() => (b.translate(q[0], q[1], q[2]), b.rotateY(i * 1.7), b.scale(0.8 + (i % 3) * 0.15), plantMesh(b, themedPlant(i % 3 ? "pine" : "oak", p.theme), V, p.theme))));
        },
        collision: "none",
        tags: ["trees"],
      });
    }
    return {
      root: {
        name: "Floating island",
        type: "terrainFeature",
        mesh: (b) => {
          M.use(b, p.theme === "winter" ? "snow" : "grass");
          cap0(b, top);
          loft(b, [top, lip]);
          M.use(b, "cliff");
          const strata = [lip, ...layers];
          for (let k = 0; k < strata.length - 1; k++) {
            b.grey(k % 2 ? 0.9 : 1);
            loft(b, [strata[k]!, strata[k + 1]!]);
          }
          b.grey(1);
          // tip cap
          const last = layers[layers.length - 1]!;
          const tip: V3 = [0, -D * 1.15, 0];
          for (let i = 0; i < n; i++) {
            const a = last[i]!, c = last[(i + 1) % n]!;
            b.tri(a, tip, c);
          }
          // dangling rocks
          M.use(b, "rock");
          for (let i = 0; i < 3; i++) {
            const a = rng.float() * TAU, r = p.radius * (0.9 + rng.float() * 0.4);
            b.with(() => (b.translate(r * cos(a), -D * (0.4 + rng.float() * 0.4), r * sin(a)), blob(b, p.radius * 0.08 + 0.3, b.rng, { subdiv: 0, roughness: 0.3, stretch: [1, 1.4, 1] })));
          }
          if (p.waterfall) {
            const a = TAU * 0.125, r = radii[1]! * 1.0;
            M.use(b, "water");
            b.with(() => {
              b.translate(r * cos(a), 0, r * sin(a));
              b.rotateY(HALF_PI - a);
              boxC(b, 0, 0.02, -p.radius * 0.3, 1.2, 0.08, p.radius * 0.6);
              boxC(b, 0, -D * 0.45, 0.25, 1.2, D * 0.9, 0.12);
            });
          }
        },
        collision: cylinderCollision(Math.round(p.radius * 0.95 * 100) / 100, 1, [0, -0.5, 0]),
        tags: ["island", "floating", "sky"],
        anchors: { top: { position: [0, 0, 0] } },
      },
      parts,
    };
  },
  examples: { island: {}, small: { radius: 5, trees: 1, waterfall: false }, frosty: { theme: "winter", radius: 8 } },
});

function cap0(b: MeshBuilder, ring: V3[]): void {
  // top faces up: centre fan
  const n = ring.length;
  const c: V3 = [0, 0.15, 0];
  for (let i = 0; i < n; i++) {
    const a = ring[i]!, d = ring[(i + 1) % n]!;
    const ny = (d[2] - a[2]) * (c[0] - a[0]) - (d[0] - a[0]) * (c[2] - a[2]);
    if (ny >= 0) b.tri(a, d, c);
    else b.tri(a, c, d);
  }
}

// ------------------------------------------------------------------------------------------------
// Spawn pad
// ------------------------------------------------------------------------------------------------

export const SpawnPadParams = z.strictObject({
  slots: z.number().int().min(1).max(16).default(8),
  radius: z.number().min(2).max(20).default(4.5),
  arch: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});

export const spawnPadRecipe = defineRecipe({
  kind: "spawn-pad",
  version: 1,
  title: "Spawn pad",
  description: "Round arrival plaza with a glowing ring, welcome arch and N spawn anchors (spawn1..N) facing outwards.",
  tags: ["spawn", "start", "arrival", "plaza", "pad", "lobby"],
  budgetClass: "prop",
  params: SpawnPadParams,
  build: (p): AssetSpec => {
    const M = playMats(palette(p.theme), p.theme);
    const R = p.radius;
    const anchors: Record<string, { position: V3; rotation: [number, number, number, number] }> = {};
    for (let i = 0; i < p.slots; i++) {
      const a = (TAU * i) / p.slots;
      const r = p.slots === 1 ? 0 : R * 0.55;
      anchors[`spawn${i + 1}`] = { position: [Math.round(r * sin(a) * 1000) / 1000, 0.35, Math.round(r * cos(a) * 1000) / 1000], rotation: qClean(qYaw(a)) as [number, number, number, number] };
    }
    return {
      root: {
        name: "Spawn pad",
        type: "spawn",
        mesh: (b) => {
          const s = b.seg(16, 8);
          M.use(b, "stoneShade");
          cylinder(b, R + 0.4, R + 0.6, 0.6, s, { y0: -0.4 });
          M.use(b, "stone");
          cylinder(b, R, R, 0.15, s, { y0: 0.2 });
          M.use(b, "glow");
          cylinder(b, R * 0.75, R * 0.75, 0.04, s, { y0: 0.35, capBottom: false });
          M.use(b, "stone");
          cylinder(b, R * 0.7, R * 0.7, 0.05, s, { y0: 0.35 });
          M.use(b, "stripe");
          disc(b, R * 0.25, 6, 0.41);
          for (const a of Object.values(anchors)) {
            M.use(b, "sky");
            b.with(() => (b.translate(a.position[0], 0.4, a.position[2]), b.rotateQ(a.rotation), extrude(b, [[-0.25, -0.1], [0.25, -0.1], [0, 0.4]].map(([x, y]) => [x!, y!] as V2), 0.02), void 0));
          }
          if (p.arch) {
            M.use(b, "side");
            for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 2.2, 0, -R - 0.2), bevelBox(b, 0.6, 3.6, 0.6, 0.1)));
            b.with(() => (b.translate(0, 3.6, -R - 0.2), bevelBox(b, 5.4, 0.7, 0.8, 0.12)));
            M.use(b, "banner");
            for (let i = 0; i < 5; i++) b.with(() => (b.translate(-1.6 + i * 0.8, 3.6, -R + 0.21), extrude(b, [[-0.3, 0], [0.3, 0], [0, -0.6]], 0.04)));
            M.use(b, "glow");
            b.with(() => (b.translate(0, 4.05, -R + 0.21), boxC(b, 0, 0, 0, 3.6, 0.12, 0.04)));
          }
        },
        collision: cylinderCollision(R + 0.5, 0.8, [0, -0.0, 0]),
        tags: ["spawn", "pad"],
        behaviours: [behaviour("spawnPoint", { slots: p.slots })],
        anchors,
      },
      parts: [],
    };
  },
  examples: { pad: {}, duo: { slots: 2, radius: 3, arch: false }, scifi: { theme: "scifi" } },
});

// ------------------------------------------------------------------------------------------------
// Quest props
// ------------------------------------------------------------------------------------------------

export const QUEST_PROPS = ["signpost", "campfire", "crate", "key", "lever", "torch", "bell"] as const;
export type QuestProp = (typeof QUEST_PROPS)[number];

export const QuestPropParams = z.strictObject({
  variant: z.enum(QUEST_PROPS).default("signpost"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export function buildQuestProp(p: z.output<typeof QuestPropParams>): AssetSpec {
  const M = playMats(palette(p.theme), p.theme);
  const s = p.scale;
  const S = [s, s, s] as V3;
  switch (p.variant) {
    case "signpost":
      return {
        root: {
          name: "Signpost",
          type: "prop",
          scale: S,
          mesh: (b) => {
            M.use(b, "woodDark");
            cylinder(b, 0.11, 0.09, 2.6, 5, { y0: -0.2 });
            cone(b, 0.13, 0.2, 5, { y0: 2.4 });
            const boards: [number, number, number][] = [[2.05, 0.4, 1], [1.6, -0.5, -1], [1.15, 1.3, 1]];
            for (const [y, yaw, dir] of boards) {
              M.use(b, "wood");
              b.with(() => {
                b.translate(0, y, 0);
                b.rotateY(yaw);
                b.translate(dir * 0.65, 0, 0.12);
                extrude(b, [[-0.6 * dir, -0.17], [0.45 * dir, -0.17], [0.65 * dir, 0], [0.45 * dir, 0.17], [-0.6 * dir, 0.17]], 0.07);
                M.use(b, "ink");
                boxC(b, -0.05 * dir, 0, 0.08, 0.6, 0.05, 0.01);
              });
            }
          },
          collision: cylinderCollision(0.15, 2.6, [0, 1.3, 0]),
          tags: ["signpost", "sign", "direction", "waypoint"],
          behaviours: [behaviour("interact", { verb: "read" })],
        },
        parts: [],
      };
    case "campfire":
      return {
        root: {
          name: "Campfire",
          type: "prop",
          scale: S,
          mesh: (b) => {
            M.use(b, "stone");
            for (let i = 0; i < 8; i++) {
              const a = (TAU * i) / 8;
              b.with(() => (b.translate(0.62 * cos(a), 0.05, 0.62 * sin(a)), blob(b, 0.17, b.rng, { subdiv: 0, roughness: 0.3, stretch: [1.2, 0.8, 1], floor: 0.4 })));
            }
            M.use(b, "woodDark");
            for (let i = 0; i < 4; i++) b.with(() => (b.rotateY((PI * i) / 4 + 0.3), b.translate(0, 0.14, 0), b.rotateZ(HALF_PI * 0.85), cylinder(b, 0.07, 0.07, 1.0, 5, { y0: -0.5 })));
            M.use(b, "ink");
            disc(b, 0.45, 7, 0.02);
          },
          collision: cylinderCollision(0.8, 0.4, [0, 0.2, 0]),
          tags: ["campfire", "fire", "camp", "light"],
          behaviours: [behaviour("light", { colour: "#FF8A3C", range: 8, flicker: true })],
          anchors: { cook: { position: [0, 0.6, 0] } },
        },
        parts: [
          {
            key: "flame",
            name: "Flame",
            type: "light",
            position: [0, 0.15, 0],
            mesh: (b) => {
              M.use(b, "fire");
              for (let i = 0; i < 3; i++) {
                const a = (TAU * i) / 3;
                b.with(() => (b.translate(0.12 * cos(a), 0, 0.12 * sin(a)), b.rotateY(a), lathe(b, [[0.18, 0], [0.2, 0.15], [0, 0.6 + i * 0.12]], 4)));
              }
              M.use(b, "fireCore");
              lathe(b, [[0.16, 0], [0.17, 0.1], [0, 0.85]], 4, PI / 4);
            },
            gradient: false,
            collision: "none",
            tags: ["flame", "glow"],
          },
        ],
        animations: [{ name: "flicker", description: "Flames pulse.", duration: 0.8, loop: true, tracks: [{ part: "flame", type: "pulse", amplitude: 0.12, period: 0.8 }] }],
      };
    case "crate":
      return {
        root: {
          name: "Crate",
          type: "prop",
          scale: S,
          mesh: (b) => {
            M.use(b, "wood");
            block(b, 1, 1, 1);
            M.use(b, "woodDark");
            for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as V2[]) boxC(b, sx * 0.47, 0.5, sz * 0.47, 0.12, 1.02, 0.12);
            for (const y of [0.06, 0.94]) {
              boxC(b, 0, y, 0.5, 1.0, 0.12, 0.04);
              boxC(b, 0, y, -0.5, 1.0, 0.12, 0.04);
              boxC(b, 0.5, y, 0, 0.04, 0.12, 1.0);
              boxC(b, -0.5, y, 0, 0.04, 0.12, 1.0);
            }
            for (const yaw of [0, HALF_PI, PI, -HALF_PI]) b.with(() => (b.rotateY(yaw), b.translate(0, 0.5, 0.51), b.rotateZ(0.78), boxC(b, 0, 0, 0, 0.1, 1.15, 0.03)));
          },
          tags: ["crate", "box", "loot", "container"],
          behaviours: [behaviour("interact", { verb: "open" })],
          anchors: { top: { position: [0, 1, 0] } },
        },
        parts: [],
      };
    case "key":
      return {
        root: {
          name: "Golden key",
          type: "collectible",
          scale: S,
          mesh: (b) => {
            M.use(b, "gold");
            b.translate(0, 0.9, 0);
            b.rotateZ(HALF_PI * 0.4);
            b.with(() => (b.translate(0, 0.32, 0), torus(b, 0.2, 0.065, 8, 4)));
            cylinder(b, 0.055, 0.055, 0.7, 5, { y0: -0.55 });
            for (const [y, w] of [[-0.48, 0.2], [-0.32, 0.14]] as V2[]) boxC(b, w / 2 + 0.04, y, 0, w, 0.08, 0.06);
            M.use(b, "glow");
            b.with(() => (b.translate(0, 0.32, 0), gem(b, 0.08, 0.06, 0.06, 4)));
          },
          gradient: false,
          collision: sphereCollision(0.45, [0, 0.9, 0], "trigger"),
          tags: ["key", "collectible", "quest", "unlock"],
          behaviours: [behaviour("pickup", { item: "key" }), behaviour("bob", { height: 0.15, periodS: 2, spin: true })],
        },
        parts: [],
        animations: [{ name: "bob", description: "Hovers and turns.", duration: 2, loop: true, tracks: [{ part: "root", type: "bob", amplitude: [0, 0.15, 0], period: 2 }, { part: "root", type: "spin", axis: [0, 1, 0], period: 4 }] }],
      };
    case "lever":
      return {
        root: {
          name: "Lever",
          type: "prop",
          scale: S,
          mesh: (b) => {
            M.use(b, "stoneShade");
            bevelBox(b, 0.8, 0.45, 0.6, 0.08);
            M.use(b, "darkMetal");
            boxC(b, 0, 0.5, 0, 0.5, 0.12, 0.3);
            M.use(b, "stripe");
            for (const sx of [-1, 1]) boxC(b, sx * 0.3, 0.46, 0.31, 0.12, 0.2, 0.02);
          },
          tags: ["lever", "switch", "puzzle", "trigger"],
          behaviours: [behaviour("interact", { verb: "pull", toggles: true })],
        },
        parts: [
          {
            key: "handle",
            name: "Handle",
            type: "prop",
            position: [0, 0.5, 0],
            rotation: qClean([0.2588190451, 0, 0, 0.9659258263]),
            mesh: (b) => {
              M.use(b, "metal");
              cylinder(b, 0.05, 0.05, 0.75, 5);
              M.use(b, "banner");
              b.with(() => (b.translate(0, 0.8, 0), sphere(b, 0.12, 6, 4)));
            },
            gradient: false,
            collision: "none",
            tags: ["handle"],
            behaviours: [behaviour("hinge", { axis: [1, 0, 0], fromDeg: 30, toDeg: -30 })],
          },
        ],
        animations: [{ name: "pull", description: "Lever flips from on to off.", duration: 0.5, loop: false, tracks: [{ part: "handle", type: "rotate", axis: [1, 0, 0], times: [0, 0.5], anglesDeg: [0, -60] }] }],
      };
    case "torch":
      return {
        root: {
          name: "Torch",
          type: "light",
          scale: S,
          mesh: (b) => {
            M.use(b, "woodDark");
            cylinder(b, 0.07, 0.05, 1.6, 5, { y0: -0.2 });
            M.use(b, "metal");
            cylinder(b, 0.16, 0.12, 0.2, 5, { y0: 1.35 });
            M.use(b, "fire");
            lathe(b, [[0.14, 1.55], [0.16, 1.65], [0, 2.05]], 4);
            M.use(b, "fireCore");
            lathe(b, [[0.09, 1.56], [0, 1.9]], 4, PI / 4);
          },
          collision: cylinderCollision(0.12, 1.8, [0, 0.9, 0]),
          tags: ["torch", "light", "fire"],
          behaviours: [behaviour("light", { colour: "#FF8A3C", range: 6, flicker: true })],
        },
        parts: [],
      };
    case "bell":
      return {
        root: {
          name: "Bell",
          type: "prop",
          scale: S,
          mesh: (b) => {
            M.use(b, "woodDark");
            for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.8, 0, 0), block(b, 0.2, 2.4, 0.2)));
            boxC(b, 0, 2.45, 0, 2.0, 0.2, 0.3);
            M.use(b, "roof");
            gableRoof(b, 1.9, 0.6, 0.6, 2.55, 0.15);
          },
          tags: ["bell", "alarm", "signal", "quest"],
          behaviours: [behaviour("interact", { verb: "ring" })],
        },
        parts: [
          {
            key: "bell",
            name: "Bell",
            type: "prop",
            position: [0, 2.35, 0],
            mesh: (b) => {
              M.use(b, "gold");
              lathe(b, [[0.45, -0.9], [0.4, -0.75], [0.28, -0.4], [0.22, -0.1], [0, 0]], b.seg(8, 6));
              M.use(b, "darkMetal");
              b.with(() => (b.translate(0, -0.85, 0), sphere(b, 0.09, 5, 3)));
            },
            gradient: false,
            collision: "none",
            tags: ["bell"],
          },
        ],
        animations: [{ name: "ring", description: "Bell swings.", duration: 1.2, loop: false, tracks: [{ part: "bell", type: "swing", axis: [1, 0, 0], amplitudeDeg: 25, period: 0.6 }] }],
      };
  }
}

export const questPropRecipe = defineRecipe({
  kind: "quest-prop",
  version: 1,
  title: "Quest prop",
  description: "Small interactive props for quests: signpost, campfire (flickering flame), crate, golden key (pickup, bobbing), lever (pull clip), torch and bell.",
  tags: ["quest", "prop", "signpost", "sign", "campfire", "fire", "crate", "key", "lever", "switch", "torch", "bell", "puzzle"],
  budgetClass: "prop",
  params: QuestPropParams,
  build: (p) => buildQuestProp(p),
  examples: { signpost: {}, campfire: { variant: "campfire" }, crate: { variant: "crate" }, key: { variant: "key" }, lever: { variant: "lever" }, torch: { variant: "torch" }, bell: { variant: "bell" } },
});

