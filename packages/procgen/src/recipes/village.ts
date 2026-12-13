/**
 * Village family: houses (cottage, shop, tavern, mill with rotating sails), village props (well,
 * market stall, fence, lamp post, barrel, bench) and a village layout that grows a seeded path
 * network over given ground points and lines houses along it, facing the paths.
 */
import { z } from "zod";
import { createRng, derive } from "@buildparty/simulation";
import type { MeshBuilder } from "../mesh/builder.js";
import { qClean, qYaw } from "../mesh/matrix.js";
import { block, blob, box, boxC, cone, cylinder, lathe, sphere, taperedBox, torus } from "../mesh/primitives.js";
import type { V2, V3 } from "../mesh/types.js";
import { cos, sin, PI, TAU, HALF_PI, hypot } from "../util/dmath.js";
import type { AnimationClip } from "./animation.js";
import { behaviour, boxCollision, cylinderCollision } from "./common.js";
import { defineRecipe, GroundPoint, HexColour, Scale } from "./define.js";
import { Mats, gableRoof, hipRoof, squareWindow, archOutline, plate } from "./kit.js";
import { type Palette, type Theme, Theme as ThemeSchema, glowing, matte, palette, shiny } from "./palette.js";
import { groundSampler, ribbonMesh, type Ground } from "./ribbon.js";
import type { AssetSpec, BuildContext, PartSpec } from "./types.js";
import { yawOf } from "./vec.js";

export function villageMats(pal: Palette, theme: Theme, roofColour?: string, wallColour?: string): Mats {
  return new Mats({
    wall: matte("wallColour", wallColour ?? pal.plaster),
    timber: matte("trimColour", pal.woodDark),
    roof: theme === "scifi" ? shiny("roofColour", roofColour ?? pal.roof, 0.3) : matte("roofColour", roofColour ?? pal.roof),
    door: matte("doorColour", pal.wood),
    window: glowing("windowColour", pal.glow, 1.5),
    stone: matte("detailColour", pal.stone),
    stoneShade: matte("detailColour", pal.stoneShade),
    wood: matte("detailColour", pal.wood),
    awning: matte("accentColour", pal.accent === pal.treasure ? pal.banner : pal.accent),
    cream: matte("accentColour", pal.cream),
    metal: shiny("metalColour", pal.metal),
    glow: glowing("glowColour", pal.glow, 1.5),
    snow: matte("detailColour", pal.snow),
    leaf: matte("foliageColour", pal.leaf),
    fruit: matte("accentColour", "#F06A3C"),
    fruit2: matte("accentColour", "#FFC24B"),
    water: matte("baseColour", pal.water),
    path: matte("floorColour", pal.dirt),
  });
}

export const HOUSE_VARIANTS = ["cottage", "shop", "tavern", "mill"] as const;
export type HouseVariant = (typeof HOUSE_VARIANTS)[number];

export interface HouseLook {
  pal: Palette;
  theme: Theme;
  M: Mats;
}

/** Footprint half-extents [x, z] of each variant (for layout spacing). */
export const HOUSE_FOOTPRINT: Record<HouseVariant, V2> = { cottage: [3.0, 2.6], shop: [3.3, 2.9], tavern: [5.2, 3.6], mill: [3.2, 3.2] };

const use = (M: Mats) => (b: MeshBuilder, k: string) => void M.use(b, k);

function footing(b: MeshBuilder, M: Mats, w: number, d: number, top: number): void {
  M.use(b, "stoneShade");
  // extends below ground so houses sit on slopes without gaps
  box(b, [-w / 2 - 0.2, -1.2, -d / 2 - 0.2], [w / 2 + 0.2, top, d / 2 + 0.2]);
}

function timberFrame(b: MeshBuilder, M: Mats, w: number, d: number, y0: number, h: number): void {
  M.use(b, "timber");
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as V2[]) boxC(b, (sx * w) / 2, y0 + h / 2, (sz * d) / 2, 0.28, h, 0.28);
  // horizontal beams front/back, proud of the wall
  for (const z of [d / 2 + 0.04, -d / 2 - 0.04]) {
    boxC(b, 0, y0 + h - 0.12, z, w, 0.22, 0.1);
    boxC(b, 0, y0 + 0.12, z, w, 0.22, 0.1);
  }
  // diagonal brace on the left of the facade
  b.with(() => {
    b.translate(-w / 2 + 0.75, y0 + h / 2, d / 2 + 0.05);
    b.rotateZ(0.6);
    boxC(b, 0, 0, 0, 0.18, h * 0.85, 0.08);
  });
}

function door(b: MeshBuilder, M: Mats, x: number, z: number, w = 1.0, h = 1.9): void {
  M.use(b, "timber");
  b.with(() => {
    b.translate(x, 0.5, z);
    plate(b, archOutline(w + 0.25, h + 0.15, 4), 0.05);
  });
  M.use(b, "door");
  b.with(() => {
    b.translate(x, 0.5, z);
    plate(b, archOutline(w, h, 4), 0.09);
  });
  M.use(b, "metal");
  boxC(b, x + w * 0.3, 0.5 + h * 0.45, z + 0.11, 0.1, 0.1, 0.05);
}

function chimney(b: MeshBuilder, M: Mats, x: number, z: number, top: number): void {
  M.use(b, "stone");
  box(b, [x - 0.4, 1, z - 0.4], [x + 0.4, top, z + 0.4]);
  M.use(b, "stoneShade");
  box(b, [x - 0.5, top - 0.25, z - 0.5], [x + 0.5, top, z + 0.5]);
}

function snowOnGable(b: MeshBuilder, M: Mats, w: number, h: number, l: number, y0: number): void {
  // similar triangle about the apex: covers the upper 75 % of the roof, lifted clear of it
  M.use(b, "snow");
  const k = 0.75;
  gableRoof(b, (w + 1.0) * k - 1.0 + 0.1, h * k, l + 0.08, y0 + h * (1 - k) + 0.1, 0.5);
}

/** House mesh in local space: door faces +Z, ground at y = 0. */
export function houseMesh(b: MeshBuilder, variant: HouseVariant, look: HouseLook): void {
  const { M, theme } = look;
  const u = use(M);
  if (theme === "scifi") return podMesh(b, variant, look);
  if (theme === "tropical") return stiltHutMesh(b, variant, look);
  switch (variant) {
    case "cottage": {
      const w = 5, d = 4, h = 2.8;
      footing(b, M, w, d, 0.5);
      M.use(b, "wall");
      block(b, w, h, d, 0.5);
      timberFrame(b, M, w, d, 0.5, h);
      door(b, M, 0.9, d / 2);
      b.with(() => (b.translate(-1.1, 1.5, d / 2), squareWindow(b, 0.9, 0.9, "window", "timber", u)));
      b.with(() => (b.rotateY(HALF_PI), b.translate(0, 1.5, w / 2), squareWindow(b, 0.8, 0.8, "window", "timber", u)));
      // flower box
      M.use(b, "wood");
      boxC(b, -1.1, 1.3, d / 2 + 0.22, 1.2, 0.25, 0.3);
      M.use(b, "fruit");
      for (let i = 0; i < 4; i++) b.with(() => (b.translate(-1.5 + i * 0.27, 1.5, d / 2 + 0.25), sphere(b, 0.13, 5, 3)));
      M.use(b, "roof");
      gableRoof(b, w, 2.4, d, 0.5 + h, 0.5);
      chimney(b, M, 1.6, -0.8, 0.5 + h + 2.3);
      if (theme === "winter") snowOnGable(b, M, w, 2.4, d, 0.5 + h);
      return;
    }
    case "shop": {
      const w = 5.4, d = 4.4;
      footing(b, M, w, d, 0.4);
      M.use(b, "stone");
      block(b, w, 2.5, d, 0.4);
      M.use(b, "wall");
      block(b, w + 0.6, 2.3, d + 0.6, 2.9);
      timberFrame(b, M, w + 0.6, d + 0.6, 2.9, 2.3);
      // shop window + door
      b.with(() => (b.translate(-1.1, 1.0, d / 2), squareWindow(b, 2.0, 1.2, "window", "timber", u)));
      door(b, M, 1.6, d / 2, 0.95, 1.8);
      b.with(() => (b.translate(-1.2, 3.6, (d + 0.6) / 2), squareWindow(b, 0.8, 0.8, "window", "timber", u)));
      b.with(() => (b.translate(1.2, 3.6, (d + 0.6) / 2), squareWindow(b, 0.8, 0.8, "window", "timber", u)));
      // striped awning
      const stripes = 6;
      for (let i = 0; i < stripes; i++) {
        M.use(b, i % 2 ? "cream" : "awning");
        const x0 = -w / 2 + (w * i) / stripes, x1 = -w / 2 + (w * (i + 1)) / stripes;
        b.quad([x0, 2.75, d / 2], [x0, 2.2, d / 2 + 1.3], [x1, 2.2, d / 2 + 1.3], [x1, 2.75, d / 2]);
        b.quad([x0, 2.2, d / 2 + 1.3], [x0, 1.95, d / 2 + 1.3], [x1, 1.95, d / 2 + 1.3], [x1, 2.2, d / 2 + 1.3]);
        b.quad([x1, 2.75, d / 2], [x1, 2.2, d / 2 + 1.3], [x0, 2.2, d / 2 + 1.3], [x0, 2.75, d / 2]);
      }
      // hanging sign
      M.use(b, "metal");
      boxC(b, w / 2 + 0.5, 4.2, d / 2 - 0.2, 1.0, 0.08, 0.08);
      M.use(b, "wood");
      boxC(b, w / 2 + 0.75, 3.75, d / 2 - 0.2, 0.75, 0.6, 0.08);
      M.use(b, "roof");
      gableRoof(b, w + 0.6, 2.3, d + 0.6, 5.2, 0.45);
      chimney(b, M, -1.8, -1, 7.2);
      if (theme === "winter") snowOnGable(b, M, w + 0.6, 2.3, d + 0.6, 5.2);
      return;
    }
    case "tavern": {
      const w = 7, d = 5;
      footing(b, M, w, d, 0.5);
      M.use(b, "wall");
      block(b, w, 4.8, d, 0.5);
      timberFrame(b, M, w, d, 0.5, 2.4);
      timberFrame(b, M, w, d, 2.9, 2.4);
      door(b, M, 0, d / 2, 1.3, 2.1);
      for (const x of [-2.2, 2.2]) b.with(() => (b.translate(x, 1.4, d / 2), squareWindow(b, 1.0, 1.0, "window", "timber", u)));
      for (const x of [-2.4, 0, 2.4]) b.with(() => (b.translate(x, 3.7, d / 2), squareWindow(b, 0.8, 0.9, "window", "timber", u)));
      M.use(b, "roof");
      hipRoof(b, w + 1.0, d + 1.0, 2.8, 5.3, 0.55);
      // side wing
      M.use(b, "stone");
      box(b, [w / 2, -1, -d / 2 + 0.3], [w / 2 + 3.2, 2.8, d / 2 - 0.6]);
      M.use(b, "roof");
      b.with(() => (b.translate(w / 2 + 1.6, 0, -0.15), b.rotateY(HALF_PI), gableRoof(b, d - 0.9, 1.5, 3.2, 2.8, 0.35)));
      chimney(b, M, -2.4, -1.2, 8.6);
      // sign: board with a mug
      M.use(b, "metal");
      boxC(b, -w / 2 - 0.6, 3.4, d / 2 - 0.3, 1.2, 0.09, 0.09);
      M.use(b, "wood");
      boxC(b, -w / 2 - 0.85, 2.85, d / 2 - 0.3, 0.95, 0.85, 0.1);
      M.use(b, "fruit2");
      boxC(b, -w / 2 - 0.9, 2.85, d / 2 - 0.22, 0.34, 0.45, 0.1);
      b.with(() => (b.translate(-w / 2 - 0.66, 2.88, d / 2 - 0.22), torus(b, 0.13, 0.05, 6, 4)));
      // barrels by the door
      M.use(b, "wood");
      for (const [x, z] of [[1.6, d / 2 + 0.6], [2.3, d / 2 + 0.5]] as V2[]) b.with(() => (b.translate(x, 0, z), lathe(b, [[0.32, 0], [0.4, 0.4], [0.32, 0.8]], 7)));
      if (theme === "winter") {
        M.use(b, "snow");
        hipRoof(b, w + 1.1, d + 1.1, 2.9, 5.45, 0.55);
      }
      return;
    }
    case "mill": {
      // windmill body (the sails are a separate rotating part)
      M.use(b, "stoneShade");
      cylinder(b, 3.0, 2.8, 1.0, b.seg(8, 6), { y0: -1, phase: PI / 8 });
      M.use(b, "wall");
      cylinder(b, 2.7, 1.9, 7.2, b.seg(8, 6), { phase: PI / 8 });
      M.use(b, "timber");
      cylinder(b, 2.4, 2.45, 0.25, b.seg(8, 6), { y0: 3.4, phase: PI / 8 });
      M.use(b, "roof");
      lathe(b, [[2.25, 7.1], [2.4, 7.3], [1.6, 8.6], [0.4, 9.5], [0, 9.6]], b.seg(8, 6), PI / 8);
      door(b, M, 0, 2.62, 1.0, 1.8);
      b.with(() => (b.translate(0, 4.6, 2.18), squareWindow(b, 0.7, 0.8, "window", "timber", u)));
      M.use(b, "timber");
      boxC(b, 0, 7.6, 2.1, 0.6, 0.6, 0.9); // axle housing
      if (theme === "winter") {
        M.use(b, "snow");
        lathe(b, [[1.9, 8.0], [0.5, 9.4], [0, 9.68]], b.seg(8, 6), PI / 8);
      }
      return;
    }
  }
}

/** Mill sails (local: hub at origin, rotating about local Z). */
export function sailsMesh(b: MeshBuilder, look: HouseLook): void {
  const { M, theme } = look;
  M.use(b, "timber");
  cylinder(b, 0.35, 0.35, 0.5, 6, { y0: -0.25 });
  if (theme === "scifi") {
    M.use(b, "metal");
    for (let i = 0; i < 3; i++) {
      b.with(() => {
        b.rotateZ((TAU * i) / 3);
        taperedBox(b, 0.7, 0.1, 4.2, 0.25, 0.06, 0.3);
      });
    }
    return;
  }
  for (let i = 0; i < 4; i++) {
    b.with(() => {
      b.rotateZ((TAU * i) / 4 + PI / 4);
      M.use(b, "timber");
      boxC(b, 0, 2.6, 0.05, 0.2, 5.0, 0.16);
      M.use(b, "cream");
      box(b, [0.12, 1.0, 0.0], [1.05, 4.9, 0.08]);
      M.use(b, "timber");
      for (let k = 0; k < 4; k++) boxC(b, 0.6, 1.3 + k * 1.15, 0.1, 1.0, 0.08, 0.05);
    });
  }
}

function podMesh(b: MeshBuilder, variant: HouseVariant, look: HouseLook): void {
  const { M } = look;
  const u = use(M);
  const r = variant === "tavern" ? 3.6 : variant === "shop" ? 3.0 : 2.6;
  const n = b.seg(12, 6);
  M.use(b, "stoneShade");
  cylinder(b, r * 1.05, r, 0.7, n, { y0: -1 });
  M.use(b, "wall");
  lathe(b, [[r, -0.3], [r * 1.02, 0.9], [r * 0.92, r * 0.75], [r * 0.6, r * 1.15], [r * 0.2, r * 1.32], [0, r * 1.35]], n);
  M.use(b, "glow");
  cylinder(b, r * 1.04, r * 1.035, 0.22, n, { y0: 1.4 });
  M.use(b, "metal");
  b.with(() => (b.translate(0, 0, r * 0.98), b.scale(1, 1, 0.5), cylinder(b, 0.9, 0.9, 0.5, 8, { y0: -0.3 })));
  M.use(b, "glow");
  b.with(() => (b.translate(0, 0.3, r + 0.02), plate(b, archOutline(0.9, 1.8, 4), 0.06)));
  if (variant === "tavern") {
    M.use(b, "wall");
    b.with(() => (b.translate(r * 1.3, 0, -0.6), lathe(b, [[r * 0.6, -0.3], [r * 0.6, 0.5], [r * 0.45, r * 0.65], [0, r * 0.8]], n)));
  }
  M.use(b, "metal");
  cylinder(b, 0.08, 0.05, variant === "mill" ? 0.5 : 1.6, 5, { y0: r * 1.3 });
  M.use(b, "glow");
  b.with(() => (b.translate(0, r * 1.3 + (variant === "mill" ? 0.5 : 1.6), 0), sphere(b, 0.18, 6, 3)));
  void u;
}

function stiltHutMesh(b: MeshBuilder, variant: HouseVariant, look: HouseLook): void {
  const { M } = look;
  const u = use(M);
  const w = variant === "tavern" ? 7 : 5, d = variant === "tavern" ? 5 : 4;
  M.use(b, "timber");
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 1], [0, -1]] as V2[]) boxC(b, (sx * w) / 2.2, 0.0, (sz * d) / 2.2, 0.25, 2.4, 0.25);
  M.use(b, "wood");
  box(b, [-w / 2 - 0.6, 1.1, -d / 2 - 0.2], [w / 2 + 0.2, 1.35, d / 2 + 1.0]);
  M.use(b, "door");
  box(b, [-w / 2 + 0.2, 1.35, -d / 2 + 0.2], [w / 2 - 0.2, 3.6, d / 2 - 0.2]);
  M.use(b, "timber");
  for (let i = 0; i < 7; i++) boxC(b, -w / 2 + 0.35 + (i * (w - 0.7)) / 6, 2.5, d / 2 - 0.15, 0.08, 2.2, 0.06);
  M.use(b, "window");
  b.with(() => (b.translate(0.8, 1.35, d / 2 - 0.18), plate(b, [[-0.45, 0], [0.45, 0], [0.45, 1.6], [-0.45, 1.6]], 0.05)));
  M.use(b, "roof");
  hipRoof(b, w + 1.8, d + 1.8, 2.6, 3.5, 0.3);
  // steps
  M.use(b, "wood");
  for (let i = 0; i < 3; i++) box(b, [-1.4, 0.35 * i, d / 2 + 1.0 + (2 - i) * 0.35], [-0.4, 0.35 * i + 0.12, d / 2 + 1.35 + (2 - i) * 0.35]);
  if (variant === "mill") {
    M.use(b, "leaf");
    b.with(() => (b.translate(w / 2, 4.5, 0), blob(b, 0.6, b.rng, { subdiv: 0 })));
  }
  void u;
}

export function housePart(key: string, variant: HouseVariant, look: HouseLook, position: V3, yaw: number, parent?: string): PartSpec[] {
  const fp = HOUSE_FOOTPRINT[variant];
  const names: Record<HouseVariant, string> = {
    cottage: look.theme === "scifi" ? "Pod home" : look.theme === "tropical" ? "Stilt hut" : "Cottage",
    shop: look.theme === "scifi" ? "Pod shop" : "Shop",
    tavern: look.theme === "scifi" ? "Pod cantina" : "Tavern",
    mill: look.theme === "scifi" ? "Wind turbine pod" : "Windmill",
  };
  const parts: PartSpec[] = [
    {
      key,
      ...(parent ? { parent } : {}),
      name: names[variant],
      type: "structure",
      position,
      rotation: qClean(qYaw(yaw)),
      mesh: (b) => houseMesh(b, variant, look),
      collision: boxCollision([fp[0], 3, fp[1]], [0, 3, 0]),
      tags: ["house", variant, "building", look.theme],
      anchors: { door: { position: [variant === "cottage" ? 0.9 : 0, 0, fp[1] + 0.8], rotation: [0, 0, 0, 1] } },
    },
  ];
  if (variant === "mill" && look.theme !== "tropical") {
    const scifi = look.theme === "scifi";
    parts.push({
      key: `${key}-sails`,
      parent: key,
      name: scifi ? "Rotor" : "Sails",
      type: "prop",
      position: scifi ? [0, 2.6 * 1.35 + 1.6, 1.2] : [0, 7.6, 2.75],
      mesh: (b) => sailsMesh(b, look),
      gradient: false,
      collision: "none",
      tags: ["wheel", "sails", "spinning"],
      behaviours: [behaviour("spin", { axis: [0, 0, 1], periodS: 6 })],
    });
  }
  return parts;
}

export function millClip(sailsKey: string): AnimationClip {
  return { name: "wheel-spin", description: "Mill sails turn about their axle.", duration: 6, loop: true, tracks: [{ part: sailsKey, type: "spin", axis: [0, 0, 1], period: 6 }] };
}

export const HouseParams = z.strictObject({
  variant: z.enum(HOUSE_VARIANTS).default("cottage"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
  roofColour: HexColour.optional(),
  wallColour: HexColour.optional(),
});

export const houseRecipe = defineRecipe({
  kind: "house",
  version: 1,
  title: "Village house",
  description: "Village building: cottage, shop, tavern or windmill (rotating sails). Re-skins: sci-fi pods, tropical stilt huts, snowy roofs.",
  tags: ["house", "home", "building", "village", "cottage", "shop", "tavern", "mill", "windmill"],
  budgetClass: "building",
  params: HouseParams,
  build: (p): AssetSpec => {
    const look: HouseLook = { pal: palette(p.theme), theme: p.theme, M: villageMats(palette(p.theme), p.theme, p.roofColour, p.wallColour) };
    const parts = housePart("house", p.variant, look, [0, 0, 0], 0);
    const [main, ...rest] = parts;
    const s = p.scale;
    return {
      root: { name: main!.name, type: "group", tags: ["house", p.variant], collision: "none", anchors: { door: { position: [0, 0, HOUSE_FOOTPRINT[p.variant][1] * s + 0.8] } } },
      parts: [{ ...main!, scale: [s, s, s] }, ...rest],
      animations: rest.length ? [millClip(rest[0]!.key)] : [],
    };
  },
  examples: { cottage: {}, shop: { variant: "shop" }, tavern: { variant: "tavern" }, mill: { variant: "mill" }, pod: { theme: "scifi" }, hut: { theme: "tropical" }, snowy: { theme: "winter", variant: "tavern" } },
});

// ------------------------------------------------------------------------------------------------
// Village props
// ------------------------------------------------------------------------------------------------

export const VILLAGE_PROPS = ["well", "market-stall", "fence", "lamp-post", "barrel", "bench"] as const;
export type VillageProp = (typeof VILLAGE_PROPS)[number];

export function villagePropMesh(b: MeshBuilder, variant: VillageProp, look: HouseLook, length = 4): void {
  const { M, theme } = look;
  switch (variant) {
    case "well": {
      M.use(b, "stone");
      lathe(b, [[1.0, 0], [1.05, 0.9], [0.8, 0.9], [0.8, 0.5]], b.seg(10, 6));
      M.use(b, "stoneShade");
      cylinder(b, 1.12, 1.12, 0.2, b.seg(10, 6), { y0: 0.9 });
      M.use(b, "water");
      cylinder(b, 0.8, 0.8, 0.05, b.seg(10, 6), { y0: 0.55 });
      M.use(b, "timber");
      boxC(b, -0.95, 1.6, 0, 0.18, 1.6, 0.18);
      boxC(b, 0.95, 1.6, 0, 0.18, 1.6, 0.18);
      boxC(b, 0, 2.05, 0, 2.1, 0.12, 0.12);
      M.use(b, "roof");
      gableRoof(b, 2.4, 0.9, 1.4, 2.35, 0.2);
      M.use(b, "wood");
      b.with(() => (b.translate(0.2, 1.2, 0), lathe(b, [[0.18, 0], [0.22, 0.3]], 6)));
      return;
    }
    case "market-stall": {
      M.use(b, "wood");
      block(b, 2.6, 0.9, 1.1);
      M.use(b, "timber");
      for (const [x, z] of [[-1.3, -0.55], [1.3, -0.55], [-1.3, 0.55], [1.3, 0.55]] as V2[]) boxC(b, x, 1.2, z, 0.12, 2.4, 0.12);
      const stripes = 5;
      for (let i = 0; i < stripes; i++) {
        M.use(b, i % 2 ? "cream" : "awning");
        const x0 = -1.5 + (3 * i) / stripes, x1 = -1.5 + (3 * (i + 1)) / stripes;
        b.quad([x0, 2.4, -0.8], [x0, 2.75, 0], [x1, 2.75, 0], [x1, 2.4, -0.8]);
        b.quad([x0, 2.75, 0], [x0, 2.25, 1.0], [x1, 2.25, 1.0], [x1, 2.75, 0]);
        b.quad([x1, 2.4, -0.8], [x1, 2.75, 0], [x0, 2.75, 0], [x0, 2.4, -0.8]);
        b.quad([x1, 2.75, 0], [x1, 2.25, 1.0], [x0, 2.25, 1.0], [x0, 2.75, 0]);
      }
      // goods
      M.use(b, "fruit");
      for (let i = 0; i < 5; i++) b.with(() => (b.translate(-0.9 + i * 0.22, 1.0, 0.2), sphere(b, 0.12, 5, 3)));
      M.use(b, "fruit2");
      for (let i = 0; i < 4; i++) b.with(() => (b.translate(0.3 + i * 0.22, 1.0, 0.15), sphere(b, 0.12, 5, 3)));
      M.use(b, "wood");
      boxC(b, 1.6, 0.25, 0.9, 0.5, 0.5, 0.5);
      return;
    }
    case "fence": {
      const posts = Math.max(2, Math.round(length / 1.6) + 1);
      M.use(b, "wood");
      for (let i = 0; i < posts; i++) {
        const x = -length / 2 + (length * i) / (posts - 1);
        b.with(() => (b.translate(x, 0, 0), block(b, 0.18, 1.0, 0.18), taperedBox(b, 0.18, 0.18, 0.15, 0.02, 0.18, 1.0)));
      }
      M.use(b, "timber");
      box(b, [-length / 2, 0.35, -0.05], [length / 2, 0.5, 0.05]);
      box(b, [-length / 2, 0.7, -0.05], [length / 2, 0.85, 0.05]);
      return;
    }
    case "lamp-post": {
      M.use(b, theme === "scifi" ? "metal" : "timber");
      cylinder(b, 0.14, 0.1, 3.0, 6);
      cylinder(b, 0.25, 0.25, 0.25, 6);
      boxC(b, 0.35, 2.85, 0, 0.8, 0.1, 0.1);
      M.use(b, "glow");
      b.with(() => (b.translate(0.7, 2.1, 0), cylinder(b, 0.2, 0.26, 0.5, 4, { phase: PI / 4 })));
      M.use(b, "metal");
      b.with(() => (b.translate(0.7, 2.0, 0), cylinder(b, 0.24, 0.24, 0.1, 4, { phase: PI / 4 })));
      b.with(() => (b.translate(0.7, 2.6, 0), cone(b, 0.38, 0.32, 4, { phase: PI / 4 }), cylinder(b, 0.04, 0.04, 0.3, 4, { y0: 0.2 })));
      return;
    }
    case "barrel": {
      M.use(b, "wood");
      lathe(b, [[0.38, 0], [0.46, 0.45], [0.38, 0.9]], b.seg(8, 5));
      M.use(b, "metal");
      cylinder(b, 0.43, 0.43, 0.06, b.seg(8, 5), { y0: 0.2 });
      cylinder(b, 0.43, 0.43, 0.06, b.seg(8, 5), { y0: 0.64 });
      return;
    }
    case "bench": {
      M.use(b, "wood");
      box(b, [-0.9, 0.42, -0.22], [0.9, 0.52, 0.22]);
      box(b, [-0.9, 0.55, -0.26], [0.9, 0.9, -0.18]);
      M.use(b, "timber");
      for (const x of [-0.75, 0.75]) box(b, [x - 0.07, 0, -0.2], [x + 0.07, 0.45, 0.2]);
      return;
    }
  }
}

export const VillagePropParams = z.strictObject({
  variant: z.enum(VILLAGE_PROPS).default("well"),
  /** Fence length (m). */
  length: z.number().min(1).max(30).default(4),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const villagePropRecipe = defineRecipe({
  kind: "village-prop",
  version: 1,
  title: "Village prop",
  description: "Small village pieces: well, market stall, fence run, lamp post, barrel, bench.",
  tags: ["well", "market", "stall", "fence", "lamp", "lantern", "barrel", "bench", "village", "prop"],
  budgetClass: "prop",
  params: VillagePropParams,
  build: (p): AssetSpec => {
    const look: HouseLook = { pal: palette(p.theme), theme: p.theme, M: villageMats(palette(p.theme), p.theme) };
    const s = p.scale;
    return {
      root: {
        name: { well: "Well", "market-stall": "Market stall", fence: "Fence", "lamp-post": "Lamp post", barrel: "Barrel", bench: "Bench" }[p.variant],
        type: "prop",
        mesh: (b) => (b.scale(s), villagePropMesh(b, p.variant, look, p.length)),
        collision: p.variant === "well" ? cylinderCollision(1.1 * s, 1.1 * s, [0, 0.55 * s, 0]) : "auto",
        tags: [p.variant, "village"],
        behaviours: p.variant === "lamp-post" ? [behaviour("light", { colour: "#FFC24B", range: 6 })] : p.variant === "well" ? [behaviour("interact", { verb: "draw water" })] : [],
        anchors: p.variant === "bench" ? { seat: { position: [0, 0.5 * s, 0] } } : {},
      },
      parts: [],
    };
  },
  examples: { well: {}, stall: { variant: "market-stall" }, fence: { variant: "fence", length: 6 }, lamp: { variant: "lamp-post" }, barrel: { variant: "barrel" }, bench: { variant: "bench" } },
});

// ------------------------------------------------------------------------------------------------
// Village layout
// ------------------------------------------------------------------------------------------------

export const VillageParams = z.strictObject({
  /** Ground points the path network connects (world x, z). One point = grow branches around it. */
  points: z.array(GroundPoint).min(1).max(16).default([[0, 0]]),
  houses: z.number().int().min(1).max(24).default(7),
  /** Branch length when growing from a single point. */
  radius: z.number().min(10).max(120).default(30),
  pathWidth: z.number().min(1).max(6).default(2.6),
  props: z.boolean().default(true),
  theme: ThemeSchema.default("medieval"),
});

interface Seg {
  a: V2;
  b: V2;
  path: V3[];
}

function distToSeg(p: V2, a: V2, b: V2): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2));
  const x = a[0] + dx * t - p[0], z = a[1] + dz * t - p[1];
  return Math.sqrt(x * x + z * z);
}

function groundY(g: Ground | undefined, x: number, z: number): number {
  return g ? g(x, z) : 0;
}

export function buildVillage(p: z.output<typeof VillageParams>, seed: number, ctx: BuildContext): AssetSpec {
  const rng = createRng(derive(seed, "village"));
  const pal = palette(p.theme);
  const look: HouseLook = { pal, theme: p.theme, M: villageMats(pal, p.theme) };
  const hf = groundSampler(ctx);
  const sea = ctx.terrain ? ctx.terrain.seaLevel - (ctx.position?.[1] ?? 0) : -Infinity;
  // 1. nodes
  const nodes: V2[] = p.points.map((q) => [q[0], q[1]]);
  if (nodes.length === 1) {
    const c = nodes[0]!;
    const k = 3 + rng.int(0, 1);
    const a0 = rng.float() * TAU;
    for (let i = 0; i < k; i++) {
      const a = a0 + (TAU * i) / k + (rng.float() - 0.5) * 0.6;
      const r = p.radius * (0.75 + rng.float() * 0.35);
      nodes.push([c[0] + r * cos(a), c[1] + r * sin(a)]);
    }
  }
  // 2. MST (Prim) -> deterministic edges
  const inTree = [0];
  const edges: [number, number][] = [];
  while (inTree.length < nodes.length) {
    let best: [number, number, number] | null = null;
    for (const i of inTree) {
      for (let j = 0; j < nodes.length; j++) {
        if (inTree.includes(j)) continue;
        const d = hypot(nodes[i]![0] - nodes[j]![0], nodes[i]![1] - nodes[j]![1]);
        if (!best || d < best[2]) best = [i, j, d];
      }
    }
    edges.push([best![0], best![1]]);
    inTree.push(best![1]);
  }
  // 3. paths with a gentle seeded bend
  const segs: Seg[] = edges.map(([i, j]) => {
    const a = nodes[i]!, c = nodes[j]!;
    const mid: V2 = [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2];
    const dx = c[0] - a[0], dz = c[1] - a[1];
    const len = hypot(dx, dz) || 1;
    const off = (rng.float() - 0.5) * len * 0.18;
    const m: V2 = [mid[0] - (dz / len) * off, mid[1] + (dx / len) * off];
    const pts: V3[] = [];
    const n = Math.max(4, Math.round(len / 2));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      // quadratic bezier a-m-c
      const x = (1 - t) * (1 - t) * a[0] + 2 * (1 - t) * t * m[0] + t * t * c[0];
      const z = (1 - t) * (1 - t) * a[1] + 2 * (1 - t) * t * m[1] + t * t * c[1];
      pts.push([x, groundY(hf, x, z) + 0.06, z]);
    }
    return { a, b: c, path: pts };
  });
  const parts: PartSpec[] = [];
  const pathW = p.pathWidth;
  parts.push({
    key: "paths",
    name: "Village paths",
    type: "terrainFeature",
    mesh: (b) => {
      look.M.use(b, "path");
      for (const sg of segs) ribbonMesh(b, sg.path, pathW, { closed: false, drape: hf, lift: 0.06, skirt: 0.25 });
      // plaza disc at the first node
      const c = nodes[0]!;
      const ring: V3[] = [];
      const n = b.seg(12, 6);
      for (let i = 0; i < n; i++) {
        const x = c[0] + 4.5 * cos((TAU * i) / n), z = c[1] + 4.5 * sin((TAU * i) / n);
        ring.push([x, groundY(hf, x, z) + 0.07, z]);
      }
      b.poly([...ring].reverse());
    },
    gradient: false,
    collision: "none",
    tags: ["path", "road", "village"],
  });
  // 4. houses along paths, facing them
  const placed: { p: V2; r: number }[] = [{ p: nodes[0]!, r: 5.5 }];
  const keepOut = [...(ctx.keepOut ?? [])];
  const variants: HouseVariant[] = ["tavern", "shop", "cottage", "mill", "cottage", "cottage", "shop", "cottage"];
  const animations: AnimationClip[] = [];
  let hi = 0;
  const candidates: { p: V2; yaw: number }[] = [];
  for (const sg of segs) {
    const dx = sg.b[0] - sg.a[0], dz = sg.b[1] - sg.a[1];
    const len = hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    for (let d = 7; d < len - 4; d += 9 + rng.float() * 3) {
      for (const side of [1, -1]) {
        const off = pathW / 2 + 5.2 + rng.float() * 1.2;
        const c: V2 = [sg.a[0] + ux * d - uz * off * side, sg.a[1] + uz * d + ux * off * side];
        // face the path: door (+Z) points towards it
        candidates.push({ p: c, yaw: yawOf(uz * side, -ux * side) });
      }
    }
  }
  const order = rng.shuffle(candidates.map((_, i) => i));
  for (const ci of order) {
    if (hi >= p.houses) break;
    const c = candidates[ci]!;
    const variant = variants[hi % variants.length]!;
    const fp = HOUSE_FOOTPRINT[variant];
    const r = Math.max(fp[0], fp[1]) + 1.2;
    if (placed.some((q) => hypot(q.p[0] - c.p[0], q.p[1] - c.p[1]) < q.r + r)) continue;
    if (segs.some((sg) => distToSeg(c.p, sg.a, sg.b) < pathW / 2 + r - 0.8)) continue;
    if (keepOut.some((k) => k.kind === "circle" && hypot(k.centre[0] - c.p[0], k.centre[1] - c.p[1]) < k.radius + r)) continue;
    if (hf && hf(c.p[0], c.p[1]) < sea + 0.3) continue;
    placed.push({ p: c.p, r });
    const key = `house-${hi}`;
    const y = hf ? Math.min(hf(c.p[0] - fp[0], c.p[1] - fp[1]), hf(c.p[0] + fp[0], c.p[1] + fp[1]), hf(c.p[0], c.p[1])) : 0;
    const hp = housePart(key, variant, look, [c.p[0], y, c.p[1]], c.yaw);
    parts.push(...hp);
    if (hp.length > 1) animations.push({ ...millClip(hp[1]!.key), name: `wheel-spin-${hi}`.slice(0, 32) });
    hi++;
  }
  // 5. props: well at the plaza, stalls and lamps along paths
  const anchors: Record<string, { position: V3 }> = { plaza: { position: [nodes[0]![0], groundY(hf, nodes[0]![0], nodes[0]![1]), nodes[0]![1]] } };
  if (p.props) {
    const c = nodes[0]!;
    parts.push({ key: "well", name: "Well", type: "prop", position: [c[0], groundY(hf, c[0], c[1]), c[1]], mesh: (b) => villagePropMesh(b, "well", look), tags: ["well", "village"], collision: cylinderCollision(1.1, 1.1, [0, 0.55, 0]) });
    for (let i = 0; i < 2; i++) {
      const a = (TAU * i) / 2 + rng.float();
      const x = c[0] + 3.6 * cos(a), z = c[1] + 3.6 * sin(a);
      if (segs.some((sg) => distToSeg([x, z], sg.a, sg.b) < pathW / 2 + 1)) continue;
      parts.push({ key: `stall-${i}`, name: "Market stall", type: "prop", position: [x, groundY(hf, x, z), z], rotation: qClean(qYaw(yawOf(c[0] - x, c[1] - z))), mesh: (b) => villagePropMesh(b, "market-stall", look), tags: ["market", "stall"] });
    }
    let li = 0;
    for (const sg of segs) {
      const len = hypot(sg.b[0] - sg.a[0], sg.b[1] - sg.a[1]);
      for (let d = 6; d < len - 3 && li < 12; d += 14) {
        const t = d / len;
        const k = Math.min(sg.path.length - 1, Math.round(t * (sg.path.length - 1)));
        const q = sg.path[k]!;
        const q2 = sg.path[Math.min(sg.path.length - 1, k + 1)]!;
        const q1 = sg.path[Math.max(0, k - 1)]!;
        const tx = q2[0] - q1[0], tz = q2[2] - q1[2];
        const tl = hypot(tx, tz) || 1;
        const side = li % 2 ? 1 : -1;
        const x = q[0] - (tz / tl) * (pathW / 2 + 0.6) * side, z = q[2] + (tx / tl) * (pathW / 2 + 0.6) * side;
        if (placed.some((pl) => hypot(pl.p[0] - x, pl.p[1] - z) < pl.r)) continue;
        parts.push({ key: `lamp-${li}`, name: "Lamp post", type: "prop", position: [x, groundY(hf, x, z), z], rotation: qClean(qYaw(yawOf(tx * side, tz * side) + HALF_PI)), mesh: (b) => villagePropMesh(b, "lamp-post", look), gradient: false, tags: ["lamp", "light"], behaviours: [behaviour("light", { colour: "#FFC24B", range: 6 })], collision: cylinderCollision(0.2, 3, [0, 1.5, 0]) });
        li++;
      }
    }
  }
  return {
    root: { name: p.theme === "scifi" ? "Pod settlement" : "Village", type: "group", tags: ["village", "settlement", p.theme], collision: "none", anchors },
    parts,
    animations,
    extras: { nodes, edges },
  };
}

export const villageRecipe = defineRecipe({
  kind: "village",
  version: 1,
  title: "Village layout",
  description: "Seeded path network over ground points with houses facing the paths, a well plaza, market stalls and lamp posts. Drapes on terrain when given.",
  tags: ["village", "town", "settlement", "houses", "paths", "layout"],
  budgetClass: "landmark",
  params: VillageParams,
  build: (p, seed, ctx) => buildVillage(p, seed, ctx),
  examples: { hamlet: { houses: 6 }, town: { points: [[0, 0], [30, 10], [-20, 25], [10, -30]], houses: 10 }, pods: { theme: "scifi", houses: 5 } },
});

