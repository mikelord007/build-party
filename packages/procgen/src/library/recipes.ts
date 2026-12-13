/**
 * Recipes behind the curated library: avatars, NPCs, creatures (dragon, horse, fish, whale,
 * jellyfish), treasure chest, pickups/power-ups, vehicles and flags. All original designs in the
 * shared low-poly style; moving bits are separate parts with clips defined as data.
 */
import { z } from "zod";
import type { MeshBuilder } from "../mesh/builder.js";
import { qAxisAngle, qClean } from "../mesh/matrix.js";
import { bevelBox, blob, box, boxC, cone, cylinder, extrude, gem, lathe, loft, sphere, torus, tube, ringXZ } from "../mesh/primitives.js";
import type { V2, V3 } from "../mesh/types.js";
import { cos, sin, PI, TAU, HALF_PI } from "../util/dmath.js";
import type { AnimationClip } from "../recipes/animation.js";
import { behaviour, boxCollision, capsuleCollision, cylinderCollision, sphereCollision } from "../recipes/common.js";
import { defineRecipe, HexColour, Scale } from "../recipes/define.js";
import { Mats, archOutline, plate, planks } from "../recipes/kit.js";
import { Theme as ThemeSchema, glowing, matte, palette, shiny, translucent } from "../recipes/palette.js";
import type { AssetSpec, PartSpec } from "../recipes/types.js";

/** Player colours (tokens.css `--player-*`). */
export const PLAYER_COLOURS = {
  ember: "#F04C12",
  sun: "#FBC82A",
  mint: "#74F2BE",
  lagoon: "#0A7C80",
  sky: "#2FB4F8",
  grape: "#9866F3",
  bubblegum: "#F27BB6",
  cocoa: "#7F4708",
} as const;
const FACE_PLATE = "#FFF0DC";
const INK = "#1E1430";

const Q = (axis: V3, deg: number) => qClean(qAxisAngle(axis, (deg * PI) / 180)) as [number, number, number, number];

// ------------------------------------------------------------------------------------------------
// Avatars & NPCs
// ------------------------------------------------------------------------------------------------

export const AVATAR_BODIES = ["bean", "block", "cone", "orb"] as const;
export const AVATAR_HATS = ["none", "party", "hard", "crown", "wizard", "bucket", "antlers", "headphones"] as const;
export const AVATAR_FACES = ["dots", "sleepy", "wide", "visor"] as const;
export type AvatarBody = (typeof AVATAR_BODIES)[number];
export type AvatarHat = (typeof AVATAR_HATS)[number];
export type AvatarFace = (typeof AVATAR_FACES)[number];

/** Avatar height to the top of the body (m), hats sit above. */
export const AVATAR_HEIGHT = 1.6;
const FACE_Y = 1.18;

function bodyRadiusAt(body: AvatarBody, y: number): number {
  switch (body) {
    case "bean":
      return 0.42;
    case "block":
      return 0.36;
    case "cone":
      return 0.5 - ((0.5 - 0.2) * (y - 0.15)) / 1.3;
    case "orb": {
      const cy = 0.88, r = 0.66;
      const dy = (y - cy) / 1.1;
      return Math.sqrt(Math.max(0, r * r - dy * dy));
    }
  }
}

function avatarBody(b: MeshBuilder, body: AvatarBody): void {
  const s = b.seg(10, 6);
  switch (body) {
    case "bean":
      lathe(b, [[0, 0.14], [0.3, 0.17], [0.4, 0.3], [0.42, 0.55], [0.42, 1.25], [0.38, 1.46], [0.26, 1.57], [0, AVATAR_HEIGHT]], s);
      return;
    case "block":
      bevelBox(b, 0.78, 1.46, 0.72, 0.12, 0.14);
      return;
    case "cone":
      lathe(b, [[0, 0.14], [0.47, 0.16], [0.5, 0.26], [0.2, 1.45], [0.12, 1.56], [0, AVATAR_HEIGHT]], s);
      return;
    case "orb":
      b.with(() => (b.translate(0, 0.88, 0), b.scale(1, 1.1, 1), sphere(b, 0.66, s, b.seg(7, 5))));
      return;
  }
}

function avatarFace(b: MeshBuilder, M: Mats, body: AvatarBody, face: AvatarFace): void {
  const z = bodyRadiusAt(body, FACE_Y) - 0.02;
  b.with(() => {
    b.translate(0, FACE_Y, z);
    if (face === "visor") {
      M.use(b, "ink");
      bevelBox(b, 0.62, 0.3, 0.1, 0.04, -0.15);
      M.use(b, "glow");
      boxC(b, 0, 0.02, 0.07, 0.42, 0.06, 0.02);
      return;
    }
    M.use(b, "face");
    b.with(() => (b.rotateX(HALF_PI), cylinder(b, 0.27, 0.27, 0.06, b.seg(10, 6), { y0: -0.03, zScale: 0.82 })));
    M.use(b, "ink");
    switch (face) {
      case "dots":
        for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.1, 0.04, 0.04), b.rotateX(HALF_PI), cylinder(b, 0.045, 0.045, 0.02, 6)));
        boxC(b, 0, -0.09, 0.045, 0.1, 0.025, 0.015);
        return;
      case "sleepy":
        for (const sx of [-1, 1]) {
          boxC(b, sx * 0.1, 0.03, 0.045, 0.1, 0.025, 0.015);
        }
        b.with(() => (b.translate(0, -0.1, 0.04), b.rotateX(HALF_PI), cylinder(b, 0.035, 0.035, 0.02, 6)));
        return;
      case "wide":
        for (const sx of [-1, 1]) {
          M.use(b, "white");
          b.with(() => (b.translate(sx * 0.1, 0.03, 0.035), b.rotateX(HALF_PI), cylinder(b, 0.075, 0.075, 0.02, 7)));
          M.use(b, "ink");
          b.with(() => (b.translate(sx * 0.09, 0.02, 0.05), b.rotateX(HALF_PI), cylinder(b, 0.035, 0.035, 0.02, 6)));
        }
        b.with(() => (b.translate(0, -0.11, 0.04), extrude(b, [[-0.07, 0.02], [0.07, 0.02], [0, -0.04]], 0.015)));
        return;
    }
  });
}

function avatarHat(b: MeshBuilder, M: Mats, hat: AvatarHat, top: number, body: AvatarBody): void {
  const s = b.seg(10, 6);
  const headR = body === "orb" ? 0.4 : body === "cone" ? 0.22 : body === "block" ? 0.42 : 0.34;
  b.with(() => {
    b.translate(0, top - 0.06, 0);
    switch (hat) {
      case "none":
        return;
      case "party":
        M.use(b, "hatA");
        cone(b, headR * 0.75, 0.55, s);
        M.use(b, "hatB");
        cylinder(b, headR * 0.6, headR * 0.45, 0.08, s, { y0: 0.12 });
        cylinder(b, headR * 0.32, headR * 0.2, 0.06, s, { y0: 0.3 });
        b.with(() => (b.translate(0, 0.56, 0), sphere(b, 0.07, 5, 3)));
        return;
      case "hard":
        M.use(b, "hatB");
        lathe(b, [[headR + 0.1, 0], [headR + 0.08, 0.04], [headR * 0.95, 0.06], [headR * 0.9, 0.2], [headR * 0.6, 0.3], [0, 0.33]], s);
        M.use(b, "hatA");
        boxC(b, 0, 0.22, 0, 0.06, 0.2, headR * 1.8);
        return;
      case "crown":
        M.use(b, "gold");
        for (let i = 0; i < 6; i++) {
          const a0 = (TAU * i) / 6, a1 = (TAU * (i + 1)) / 6, am = (a0 + a1) / 2;
          const r = headR * 0.85;
          const P = (a: number, y: number): V3 => [r * cos(a), y, r * sin(a)];
          const q = [P(a0, 0), P(a1, 0), P(a1, 0.12), P(am, 0.3), P(a0, 0.12)];
          // outward-facing band segment and its inner side
          b.poly([q[0]!, q[4]!, q[3]!, q[2]!, q[1]!].reverse());
          b.poly([q[0]!, q[4]!, q[3]!, q[2]!, q[1]!]);
          M.use(b, "gem");
          b.with(() => (b.translate(r * 1.02 * cos(am), 0.07, r * 1.02 * sin(am)), sphere(b, 0.035, 4, 2)));
          M.use(b, "gold");
        }
        return;
      case "wizard": {
        M.use(b, "hatA");
        cylinder(b, headR + 0.2, headR + 0.2, 0.04, s);
        const path: V3[] = [[0, 0, 0], [0, 0.3, 0], [0.04, 0.55, -0.04], [0.16, 0.72, -0.12]];
        tube(b, path, [headR * 0.8, headR * 0.55, headR * 0.3, 0.02], b.seg(7, 5), true);
        M.use(b, "gold");
        b.with(() => (b.translate(headR * 0.55, 0.22, headR * 0.45), b.rotateY(0.8), extrude(b, star(0.07, 0.03), 0.02)));
        return;
      }
      case "bucket":
        M.use(b, "hatA");
        lathe(b, [[headR + 0.16, 0], [headR + 0.12, 0.04], [headR * 0.92, 0.07], [headR * 0.82, 0.3], [0, 0.31]], s);
        M.use(b, "hatB");
        cylinder(b, headR * 0.9, headR * 0.88, 0.06, s, { y0: 0.08 });
        return;
      case "antlers":
        M.use(b, "antler");
        for (const sx of [-1, 1]) {
          tube(b, [[sx * headR * 0.5, -0.05, 0], [sx * headR * 0.8, 0.2, 0], [sx * headR * 1.1, 0.45, -0.05]], [0.045, 0.04, 0.025], 4, true);
          tube(b, [[sx * headR * 0.78, 0.18, 0], [sx * headR * 0.6, 0.38, 0.06]], [0.03, 0.02], 4, true);
          tube(b, [[sx * headR * 1.0, 0.36, -0.03], [sx * headR * 1.35, 0.42, 0.04]], [0.028, 0.018], 4, true);
        }
        return;
      case "headphones": {
        M.use(b, "hatA");
        const r = headR + 0.06;
        const arc: V3[] = [];
        for (let i = 0; i <= 6; i++) {
          const a = (PI * i) / 6;
          arc.push([r * cos(a), -0.2 + r * 0.6 * sin(a) + 0.05, 0]);
        }
        tube(b, arc, 0.035, 4, true);
        M.use(b, "hatB");
        for (const sx of [-1, 1]) b.with(() => (b.translate(sx * (r + 0.02), -0.2, 0), b.rotateZ(HALF_PI), cylinder(b, 0.12, 0.12, 0.1, 8, { y0: -0.05 })));
        return;
      }
    }
  });
}

function star(R: number, r: number): V2[] {
  const out: V2[] = [];
  for (let i = 0; i < 10; i++) {
    const a = HALF_PI + (PI * i) / 5;
    const rr = i % 2 ? r : R;
    out.push([rr * cos(a), rr * sin(a)]);
  }
  return out;
}

const HAT_COLOURS: Record<AvatarHat, [string, string]> = {
  none: ["#FFFFFF", "#FFFFFF"],
  party: ["#F27BB6", "#FBC82A"],
  hard: ["#F04C12", "#FBC82A"],
  crown: ["#FBC82A", "#FBC82A"],
  wizard: ["#5B3FA8", "#FBC82A"],
  bucket: ["#2FB4F8", "#FFF0DC"],
  antlers: ["#B07A4F", "#B07A4F"],
  headphones: ["#3A3450", "#74F2BE"],
};

export const AvatarParams = z.strictObject({
  body: z.enum(AVATAR_BODIES).default("bean"),
  hat: z.enum(AVATAR_HATS).default("none"),
  face: z.enum(AVATAR_FACES).default("dots"),
  /** Player colour (body tint, `bodyColour` slot). */
  colour: HexColour.default(PLAYER_COLOURS.ember),
});

export interface AvatarExtras {
  /** Extra decorations drawn into the body part (NPC outfits). */
  outfit?: (b: MeshBuilder, M: Mats) => void;
  mats?: Record<string, ReturnType<typeof matte>>;
  name?: string;
  type?: "character";
  tags?: string[];
  behaviours?: PartSpec["behaviours"];
}

export function avatarMats(colour: string, hat: AvatarHat): Mats {
  const [h1, h2] = HAT_COLOURS[hat];
  return new Mats({
    body: matte("bodyColour", colour),
    limb: matte("bodyColour", colour),
    face: matte("skinColour", FACE_PLATE),
    white: matte("detailColour", "#FFFFFF"),
    ink: matte("detailColour", INK),
    glow: glowing("glowColour", "#7FE8FF", 1.5),
    hatA: matte("accentColour", h1),
    hatB: matte("trimColour", h2),
    gold: shiny("accentColour", "#FBC82A", 0.8),
    gem: glowing("glowColour", "#F27BB6", 0.8),
    antler: matte("accentColour", "#B07A4F"),
    cloth: matte("clothColour", "#3E7CB1"),
    cloth2: matte("clothColour", "#F2EAD8"),
    leather: matte("detailColour", "#7F4708"),
    metal: shiny("metalColour", "#B8C0D0"),
    hair: matte("hairColour", "#7F4708"),
    straw: matte("detailColour", "#E8C86A"),
  });
}

export function buildAvatar(p: z.output<typeof AvatarParams>, x: AvatarExtras = {}): AssetSpec {
  let M = avatarMats(p.colour, p.hat);
  if (x.mats) M = M.with(x.mats);
  const handY = 0.78;
  const handX = (p.body === "orb" ? 0.68 : p.body === "cone" ? 0.46 : p.body === "block" ? 0.5 : 0.53) + 0.06;
  const top = p.body === "orb" ? 0.88 + 0.66 * 1.1 : AVATAR_HEIGHT;
  const limbs: PartSpec[] = [];
  for (const [side, sx] of [["l", 1], ["r", -1]] as const) {
    limbs.push({
      key: `hand-${side}`,
      parent: "body",
      name: side === "l" ? "Left mitten" : "Right mitten",
      type: "character",
      position: [sx * handX, handY, 0.04],
      mesh: (b) => {
        M.use(b, "limb");
        b.with(() => (b.scale(1, 1.15, 0.9), sphere(b, 0.13, b.seg(7, 5), 4)));
        b.with(() => (b.translate(-sx * 0.06, 0.04, 0.08), sphere(b, 0.055, 5, 3)));
      },
      gradient: false,
      collision: "none",
      tags: ["hand"],
      anchors: side === "r" ? { grip: { position: [0, -0.02, 0.05] } } : { grip: { position: [0, -0.02, 0.05] } },
    });
    limbs.push({
      key: `foot-${side}`,
      name: side === "l" ? "Left foot" : "Right foot",
      type: "character",
      position: [sx * 0.18, 0, 0.02],
      mesh: (b) => {
        M.use(b, "limb");
        b.grey(0.82);
        bevelBox(b, 0.22, 0.16, 0.32, 0.06, 0);
      },
      gradient: false,
      collision: "none",
      tags: ["foot"],
    });
  }
  const parts: PartSpec[] = [
    {
      key: "body",
      name: "Body",
      type: "character",
      mesh: (b) => {
        M.use(b, "body");
        avatarBody(b, p.body);
        x.outfit?.(b, M);
        avatarFace(b, M, p.body, p.face);
        avatarHat(b, M, p.hat, top, p.body);
      },
      gradient: { base: 0.85, height: 1.4 },
      collision: "none",
      tags: ["body"],
      anchors: { head: { position: [0, top, 0] }, back: { position: [0, 0.95, -0.45], rotation: Q([0, 1, 0], 180) } },
    },
    ...limbs,
  ];
  const idle: AnimationClip = {
    name: "idle",
    description: "Gentle breathing bob, mittens sway.",
    duration: 2.4,
    loop: true,
    tracks: [
      { part: "body", type: "bob", amplitude: [0, 0.025, 0], period: 2.4 },
      { part: "hand-l", type: "bob", amplitude: [0, 0.03, 0], period: 2.4, phase: 0.1 },
      { part: "hand-r", type: "bob", amplitude: [0, 0.03, 0], period: 2.4, phase: 0.1 },
    ],
  };
  const walk: AnimationClip = {
    name: "walk",
    description: "Waddle: feet step, mittens swing, body bounces.",
    duration: 0.8,
    loop: true,
    tracks: [
      { part: "body", type: "bob", amplitude: [0, 0.05, 0], period: 0.4 },
      { part: "foot-l", type: "swing", axis: [1, 0, 0], amplitudeDeg: 28, period: 0.8 },
      { part: "foot-r", type: "swing", axis: [1, 0, 0], amplitudeDeg: 28, period: 0.8, phase: 0.5 },
      { part: "hand-l", type: "swing", axis: [1, 0, 0], amplitudeDeg: 20, period: 0.8, phase: 0.5 },
      { part: "hand-r", type: "swing", axis: [1, 0, 0], amplitudeDeg: 20, period: 0.8 },
    ],
  };
  const wave: AnimationClip = { name: "wave", description: "Right mitten waves.", duration: 1.2, loop: false, tracks: [{ part: "hand-r", type: "rotate", axis: [0, 0, 1], times: [0, 0.3, 0.6, 0.9, 1.2], anglesDeg: [0, 150, 120, 150, 0] }] };
  return {
    root: {
      name: x.name ?? "Avatar",
      type: x.type ?? "character",
      collision: capsuleCollision(0.42, 1.6),
      tags: x.tags ?? ["avatar", "player", "character", p.body],
      behaviours: x.behaviours ?? [],
      anchors: { head: { position: [0, top, 0] }, grip: { position: [-handX, handY - 0.02, 0.09] }, back: { position: [0, 0.95, -0.45], rotation: Q([0, 1, 0], 180) } },
      material: {},
    },
    parts,
    animations: [idle, walk, wave],
  };
}

export const avatarRecipe = defineRecipe({
  kind: "avatar",
  version: 1,
  title: "Player avatar",
  description: "Chunky toy avatar 1.6 m tall: Bean/Block/Cone/Orb body tinted by the player colour, face plate, mitten hands and feet as separate parts, optional hat. Under 600 triangles.",
  tags: ["avatar", "player", "character", "body", "hat", "face"],
  budgetClass: "character",
  params: AvatarParams,
  build: (p) => buildAvatar(p),
  examples: {
    bean: {},
    block: { body: "block", hat: "hard", face: "wide", colour: PLAYER_COLOURS.sky },
    cone: { body: "cone", hat: "wizard", face: "sleepy", colour: PLAYER_COLOURS.grape },
    orb: { body: "orb", hat: "headphones", face: "visor", colour: PLAYER_COLOURS.mint },
    party: { hat: "party", colour: PLAYER_COLOURS.bubblegum },
    crown: { body: "block", hat: "crown", colour: PLAYER_COLOURS.sun },
    bucket: { body: "cone", hat: "bucket", face: "wide", colour: PLAYER_COLOURS.lagoon },
    antlers: { body: "orb", hat: "antlers", colour: PLAYER_COLOURS.cocoa },
  },
});

export const NPC_VARIANTS = ["villager", "robot", "merchant"] as const;

export const NpcParams = z.strictObject({
  variant: z.enum(NPC_VARIANTS).default("villager"),
  colour: HexColour.optional(),
});

export const npcRecipe = defineRecipe({
  kind: "npc",
  version: 1,
  title: "NPC",
  description: "Non-player characters built on the avatar rig: villager (straw hat, tunic), robot (visor, antenna), merchant (apron, big backpack). Carry a `talk` interaction.",
  tags: ["npc", "character", "villager", "robot", "merchant", "shopkeeper", "person", "quest-giver"],
  budgetClass: "character",
  params: NpcParams,
  build: (p): AssetSpec => {
    switch (p.variant) {
      case "villager":
        return buildAvatar(
          { body: "bean", hat: "none", face: "dots", colour: p.colour ?? "#F2B48A" },
          {
            name: "Villager",
            tags: ["npc", "villager"],
            behaviours: [behaviour("interact", { verb: "talk" })],
            outfit: (b, M) => {
              M.use(b, "cloth");
              cylinder(b, 0.45, 0.44, 0.62, b.seg(10, 6), { y0: 0.3 });
              M.use(b, "leather");
              cylinder(b, 0.46, 0.46, 0.08, b.seg(10, 6), { y0: 0.62 });
              M.use(b, "straw");
              lathe(b, [[0.62, 1.5], [0.58, 1.53], [0.3, 1.55], [0.28, 1.72], [0, 1.74]], b.seg(10, 6));
            },
          },
        );
      case "robot":
        return buildAvatar(
          { body: "block", hat: "none", face: "visor", colour: p.colour ?? "#B8C0D0" },
          {
            name: "Robot",
            tags: ["npc", "robot", "droid", "scifi"],
            behaviours: [behaviour("interact", { verb: "talk" })],
            mats: { body: shiny("bodyColour", p.colour ?? "#B8C0D0", 0.5) },
            outfit: (b, M) => {
              M.use(b, "metal");
              cylinder(b, 0.03, 0.03, 0.35, 4, { y0: 1.6 });
              M.use(b, "glow");
              b.with(() => (b.translate(0, 1.98, 0), sphere(b, 0.07, 5, 3)));
              boxC(b, 0, 0.75, 0.37, 0.3, 0.2, 0.02);
            },
          },
        );
      case "merchant":
        return buildAvatar(
          { body: "bean", hat: "none", face: "wide", colour: p.colour ?? "#F2C14E" },
          {
            name: "Merchant",
            tags: ["npc", "merchant", "shopkeeper", "trader"],
            behaviours: [behaviour("interact", { verb: "trade" })],
            mats: { hatA: matte("accentColour", "#9866F3") },
            outfit: (b, M) => {
              M.use(b, "cloth2");
              b.with(() => (b.translate(0, 0.3, 0.38), extrude(b, [[-0.3, 0], [0.3, 0], [0.26, 0.62], [-0.26, 0.62]], 0.06)));
              M.use(b, "leather");
              b.with(() => (b.translate(0, 0.45, -0.62), bevelBox(b, 0.7, 0.85, 0.4, 0.08)));
              M.use(b, "cloth");
              b.with(() => (b.translate(0, 1.15, -0.62), b.rotateZ(HALF_PI), cylinder(b, 0.18, 0.18, 0.8, 6, { y0: -0.4 })));
              // floppy merchant's cap with a feather
              M.use(b, "hatA");
              cylinder(b, 0.36, 0.3, 0.22, 7, { y0: 1.52 });
              M.use(b, "gold");
              b.with(() => (b.translate(0.22, 1.72, -0.05), b.rotateZ(-0.5), extrude(b, [[0, 0], [0.06, 0.25], [0, 0.4], [-0.05, 0.2]], 0.02)));
            },
          },
        );
    }
  },
  examples: { villager: {}, robot: { variant: "robot" }, merchant: { variant: "merchant" } },
});

// ------------------------------------------------------------------------------------------------
// Creatures
// ------------------------------------------------------------------------------------------------

export const CREATURES = ["dragon", "horse", "fish", "whale", "jellyfish"] as const;
export type CreatureKind = (typeof CREATURES)[number];

export const CreatureParams = z.strictObject({
  variant: z.enum(CREATURES).default("dragon"),
  colour: HexColour.optional(),
  scale: Scale.default(1),
});

function creatureMats(main: string, belly: string, accent: string): Mats {
  return new Mats({
    skin: matte("bodyColour", main),
    belly: matte("skinColour", belly),
    accent: matte("accentColour", accent),
    wing: matte("accentColour", accent),
    horn: matte("detailColour", "#FFF0DC"),
    ink: matte("detailColour", INK),
    white: matte("detailColour", "#FFFFFF"),
    saddle: matte("detailColour", "#8A4B2A"),
    gold: shiny("trimColour", "#FBC82A", 0.8),
    hoof: matte("detailColour", "#3A3048"),
    mane: matte("hairColour", accent),
    glow: glowing("glowColour", accent, 1.2),
    jelly: translucent("bodyColour", main, 0.8),
  });
}

function eye(b: MeshBuilder, M: Mats, x: number, y: number, z: number, r: number): void {
  M.use(b, "white");
  b.with(() => (b.translate(x, y, z), sphere(b, r, 6, 4)));
  M.use(b, "ink");
  b.with(() => (b.translate(x + Math.sign(x) * r * 0.45, y + r * 0.1, z + r * 0.35), sphere(b, r * 0.55, 5, 3)));
}

function saddleMesh(b: MeshBuilder, M: Mats, w: number, l: number): void {
  M.use(b, "saddle");
  bevelBox(b, w, 0.18, l, 0.06, 0);
  M.use(b, "gold");
  boxC(b, 0, 0.22, l / 2 - 0.08, w * 0.3, 0.16, 0.08);
  M.use(b, "accent");
  for (const sx of [-1, 1]) boxC(b, sx * (w / 2 + 0.02), -0.15, 0, 0.04, 0.4, l * 0.7);
}

function buildDragon(c: string): AssetSpec {
  const M = creatureMats(c, "#FBC82A", "#F27BB6");
  // body along +Z (head forward), saddle on top
  const parts: PartSpec[] = [
    {
      key: "body",
      name: "Body",
      type: "mount",
      position: [0, 1.6, 0],
      mesh: (b) => {
        M.use(b, "skin");
        b.with(() => (b.scale(1, 0.85, 1.35), sphere(b, 0.95, b.seg(10, 6), b.seg(7, 5))));
        M.use(b, "belly");
        b.with(() => (b.translate(0, -0.25, 0.15), b.scale(0.8, 0.6, 1.2), sphere(b, 0.85, b.seg(8, 6), 4)));
        M.use(b, "accent");
        for (let i = 0; i < 4; i++) b.with(() => (b.translate(0, 0.78 - i * 0.02, 0.6 - i * 0.55), b.rotateX(-0.3), cone(b, 0.14, 0.32, 4)));
        // legs
        M.use(b, "skin");
        for (const [x, z] of [[0.55, 0.65], [-0.55, 0.65], [0.6, -0.7], [-0.6, -0.7]] as V2[]) {
          b.with(() => {
            b.translate(x, -0.45, z);
            cylinder(b, 0.24, 0.2, 1.0, b.seg(6, 4), { y0: -1.15 });
            M.use(b, "horn");
            for (let k = -1; k <= 1; k++) b.with(() => (b.translate(k * 0.1, -1.15, 0.2), b.rotateX(HALF_PI), cone(b, 0.05, 0.12, 4)));
            M.use(b, "skin");
          });
        }
        b.with(() => (b.translate(0, 0.72, -0.1), saddleMesh(b, M, 0.8, 0.9)));
      },
      gradient: false,
      collision: capsuleCollision(0.95, 2.6),
      tags: ["body"],
      anchors: { saddle: { position: [0, 0.9, -0.1] } },
    },
    {
      key: "neck",
      parent: "body",
      name: "Neck",
      type: "mount",
      position: [0, 0.35, 1.05],
      mesh: (b) => {
        M.use(b, "skin");
        tube(b, [[0, 0, 0], [0, 0.6, 0.35], [0, 1.1, 0.55]], [0.38, 0.3, 0.26], b.seg(7, 5), false);
        M.use(b, "accent");
        for (let i = 0; i < 2; i++) b.with(() => (b.translate(0, 0.55 + i * 0.45, 0.12 + i * 0.2), b.rotateX(-0.6), cone(b, 0.1, 0.25, 4)));
      },
      gradient: false,
      collision: "none",
      tags: ["neck"],
    },
    {
      key: "head",
      parent: "neck",
      name: "Head",
      type: "mount",
      position: [0, 1.2, 0.6],
      mesh: (b) => {
        M.use(b, "skin");
        b.with(() => (b.scale(1, 0.85, 1.1), sphere(b, 0.42, b.seg(8, 6), 5)));
        b.with(() => (b.translate(0, -0.08, 0.45), bevelBox(b, 0.5, 0.36, 0.5, 0.1, -0.18)));
        M.use(b, "ink");
        for (const sx of [-1, 1]) boxC(b, sx * 0.12, 0.04, 0.71, 0.05, 0.05, 0.02);
        eye(b, M, 0.24, 0.18, 0.22, 0.11);
        eye(b, M, -0.24, 0.18, 0.22, 0.11);
        M.use(b, "horn");
        for (const sx of [-1, 1]) tube(b, [[sx * 0.18, 0.3, -0.1], [sx * 0.28, 0.6, -0.35], [sx * 0.3, 0.7, -0.6]], [0.08, 0.05, 0.01], 4, false);
      },
      gradient: false,
      collision: "none",
      tags: ["head"],
    },
  ];
  // tail segments chained
  let prev = "body";
  const tailPos: V3[] = [[0, 0.05, -1.2], [0, -0.05, -0.75], [0, -0.05, -0.7]];
  tailPos.forEach((pos, i) => {
    const key = `tail-${i + 1}`;
    const r0 = 0.42 - i * 0.12;
    parts.push({
      key,
      parent: prev,
      name: `Tail ${i + 1}`,
      type: "mount",
      position: pos,
      mesh: (b) => {
        M.use(b, "skin");
        tube(b, [[0, 0, 0], [0, -0.05, -0.8]], [r0, r0 - 0.1], b.seg(6, 4), i === 2);
        M.use(b, "accent");
        b.with(() => (b.translate(0, r0 - 0.05, -0.35), b.rotateX(-0.4), cone(b, 0.08, 0.2, 4)));
        if (i === 2) {
          b.with(() => (b.translate(0, -0.05, -0.85), b.rotateX(-HALF_PI), extrude(b, [[0, 0.35], [0.25, 0], [0, -0.1], [-0.25, 0]], 0.06, -0.03)));
        }
      },
      gradient: false,
      collision: "none",
      tags: ["tail"],
    });
    prev = key;
  });
  for (const [side, sx] of [["l", 1], ["r", -1]] as const) {
    parts.push({
      key: `wing-${side}`,
      parent: "body",
      name: side === "l" ? "Left wing" : "Right wing",
      type: "mount",
      position: [sx * 0.6, 0.6, 0.25],
      mesh: (b) => {
        // bat-like wing in the XZ plane spreading along +X (mirrored for the right)
        b.scale(sx, 1, 1);
        M.use(b, "skin");
        tube(b, [[0, 0, 0], [1.1, 0.35, -0.1], [2.4, 0.2, -0.3]], [0.1, 0.08, 0.04], 4, false);
        M.use(b, "wing");
        const tip: V3 = [2.4, 0.2, -0.3];
        const pts: V3[] = [[0, 0, 0], [1.1, 0.35, -0.1], tip, [2.0, 0.05, -1.1], [1.3, 0.05, -0.85], [0.9, 0.05, -1.4], [0.3, 0, -1.0]];
        for (let i = 1; i < pts.length - 1; i++) {
          const j = b.nextJitter();
          b.tri(pts[0]!, pts[i]!, pts[i + 1]!, j);
          b.tri(pts[0]!, pts[i + 1]!, pts[i]!, j);
        }
      },
      gradient: false,
      collision: "none",
      tags: ["wing"],
    });
  }
  const flap: AnimationClip = {
    name: "flap",
    description: "Wings beat, tail and neck follow.",
    duration: 1.0,
    loop: true,
    tracks: [
      { part: "wing-l", type: "swing", axis: [0, 0, 1], amplitudeDeg: 38, period: 1.0, offsetDeg: 8 },
      { part: "wing-r", type: "swing", axis: [0, 0, 1], amplitudeDeg: -38, period: 1.0, offsetDeg: -8 },
      { part: "body", type: "bob", amplitude: [0, 0.12, 0], period: 1.0, phase: 0.25 },
      { part: "tail-1", type: "swing", axis: [0, 1, 0], amplitudeDeg: 10, period: 2.0 },
      { part: "tail-2", type: "swing", axis: [0, 1, 0], amplitudeDeg: 14, period: 2.0, phase: 0.15 },
      { part: "tail-3", type: "swing", axis: [0, 1, 0], amplitudeDeg: 18, period: 2.0, phase: 0.3 },
    ],
  };
  const glide: AnimationClip = {
    name: "glide",
    description: "Wings held out, gentle sway.",
    duration: 3,
    loop: true,
    tracks: [
      { part: "wing-l", type: "swing", axis: [0, 0, 1], amplitudeDeg: 4, period: 3, offsetDeg: 6 },
      { part: "wing-r", type: "swing", axis: [0, 0, 1], amplitudeDeg: -4, period: 3, offsetDeg: -6 },
      { part: "neck", type: "swing", axis: [1, 0, 0], amplitudeDeg: 4, period: 3 },
    ],
  };
  const idle: AnimationClip = {
    name: "idle",
    description: "Breathing; head looks around; wings folded.",
    duration: 4,
    loop: true,
    tracks: [
      { part: "body", type: "bob", amplitude: [0, 0.04, 0], period: 2 },
      { part: "neck", type: "swing", axis: [0, 1, 0], amplitudeDeg: 12, period: 4 },
      { part: "wing-l", type: "swing", axis: [0, 0, 1], amplitudeDeg: 3, period: 2, offsetDeg: -35 },
      { part: "wing-r", type: "swing", axis: [0, 0, 1], amplitudeDeg: -3, period: 2, offsetDeg: 35 },
      { part: "tail-3", type: "swing", axis: [0, 1, 0], amplitudeDeg: 15, period: 3 },
    ],
  };
  return {
    root: {
      name: "Dragon",
      type: "mount",
      collision: capsuleCollision(1.0, 3.2),
      tags: ["dragon", "mount", "rideable", "flying", "creature", "fantasy"],
      behaviours: [behaviour("mount", { seat: "saddle", fly: true, speed: 12 })],
      anchors: { saddle: { position: [0, 2.5, -0.1] }, head: { position: [0, 3.3, 1.9] } },
    },
    parts,
    animations: [flap, glide, idle],
  };
}

function buildHorse(c: string): AssetSpec {
  const M = creatureMats(c, "#FFF0DC", "#3A3048");
  const legs: PartSpec[] = [];
  const legPos: [string, number, number][] = [["fl", 0.28, 0.65], ["fr", -0.28, 0.65], ["bl", 0.28, -0.65], ["br", -0.28, -0.65]];
  for (const [k, x, z] of legPos) {
    legs.push({
      key: `leg-${k}`,
      parent: "body",
      name: `Leg ${k.toUpperCase()}`,
      type: "mount",
      position: [x, -0.2, z],
      mesh: (b) => {
        M.use(b, "skin");
        cylinder(b, 0.13, 0.09, 0.85, b.seg(6, 4), { y0: -0.85 });
        M.use(b, "hoof");
        cylinder(b, 0.11, 0.12, 0.18, b.seg(6, 4), { y0: -1.03 });
      },
      gradient: false,
      collision: "none",
      tags: ["leg"],
    });
  }
  const parts: PartSpec[] = [
    {
      key: "body",
      name: "Body",
      type: "mount",
      position: [0, 1.25, 0],
      mesh: (b) => {
        M.use(b, "skin");
        b.with(() => (b.scale(0.85, 0.85, 1.55), sphere(b, 0.55, b.seg(9, 6), b.seg(6, 5))));
        b.with(() => (b.translate(0, 0.4, -0.05), saddleMesh(b, M, 0.6, 0.6)));
      },
      gradient: false,
      collision: capsuleCollision(0.5, 1.9),
      tags: ["body"],
      anchors: { saddle: { position: [0, 0.6, -0.05] } },
    },
    {
      key: "head",
      parent: "body",
      name: "Head",
      type: "mount",
      position: [0, 0.25, 0.8],
      mesh: (b) => {
        M.use(b, "skin");
        tube(b, [[0, 0, 0], [0, 0.45, 0.2], [0, 0.75, 0.3]], [0.26, 0.2, 0.18], b.seg(6, 5), false);
        b.with(() => {
          b.translate(0, 0.78, 0.45);
          b.rotateX(1.0);
          bevelBox(b, 0.32, 0.6, 0.36, 0.1, -0.3);
          M.use(b, "belly");
          bevelBox(b, 0.3, 0.14, 0.34, 0.05, 0.28);
          M.use(b, "ink");
          for (const sx of [-1, 1]) boxC(b, sx * 0.07, 0.36, 0.17, 0.05, 0.05, 0.02);
        });
        eye(b, M, 0.15, 0.88, 0.42, 0.07);
        eye(b, M, -0.15, 0.88, 0.42, 0.07);
        M.use(b, "mane");
        for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.09, 1.08, 0.3), cone(b, 0.06, 0.18, 4)));
        for (let i = 0; i < 5; i++) b.with(() => (b.translate(0, 0.25 + i * 0.17, 0.02 + i * 0.07 - 0.12), bevelBox(b, 0.08, 0.2, 0.14, 0.03)));
      },
      gradient: false,
      collision: "none",
      tags: ["head"],
    },
    {
      key: "tail",
      parent: "body",
      name: "Tail",
      type: "mount",
      position: [0, 0.2, -0.85],
      mesh: (b) => {
        M.use(b, "mane");
        tube(b, [[0, 0, 0], [0, -0.2, -0.25], [0, -0.65, -0.3]], [0.1, 0.13, 0.05], 5, true);
      },
      gradient: false,
      collision: "none",
      tags: ["tail"],
    },
    ...legs,
  ];
  const gallop: AnimationClip = {
    name: "gallop",
    description: "Four-beat gallop: legs swing in sequence, body rocks.",
    duration: 0.6,
    loop: true,
    tracks: [
      { part: "leg-fl", type: "swing", axis: [1, 0, 0], amplitudeDeg: 35, period: 0.6, phase: 0 },
      { part: "leg-fr", type: "swing", axis: [1, 0, 0], amplitudeDeg: 35, period: 0.6, phase: 0.12 },
      { part: "leg-bl", type: "swing", axis: [1, 0, 0], amplitudeDeg: 35, period: 0.6, phase: 0.5 },
      { part: "leg-br", type: "swing", axis: [1, 0, 0], amplitudeDeg: 35, period: 0.6, phase: 0.62 },
      { part: "body", type: "bob", amplitude: [0, 0.08, 0], period: 0.3 },
      { part: "head", type: "swing", axis: [1, 0, 0], amplitudeDeg: 6, period: 0.6 },
      { part: "tail", type: "swing", axis: [1, 0, 0], amplitudeDeg: 15, period: 0.6, offsetDeg: -20 },
    ],
  };
  const walk: AnimationClip = {
    name: "walk",
    description: "Walk cycle.",
    duration: 1.2,
    loop: true,
    tracks: [
      { part: "leg-fl", type: "swing", axis: [1, 0, 0], amplitudeDeg: 18, period: 1.2, phase: 0 },
      { part: "leg-fr", type: "swing", axis: [1, 0, 0], amplitudeDeg: 18, period: 1.2, phase: 0.5 },
      { part: "leg-bl", type: "swing", axis: [1, 0, 0], amplitudeDeg: 18, period: 1.2, phase: 0.5 },
      { part: "leg-br", type: "swing", axis: [1, 0, 0], amplitudeDeg: 18, period: 1.2, phase: 0 },
      { part: "head", type: "swing", axis: [1, 0, 0], amplitudeDeg: 4, period: 0.6 },
    ],
  };
  const idle: AnimationClip = { name: "idle", description: "Tail swish, head nod.", duration: 3, loop: true, tracks: [{ part: "tail", type: "swing", axis: [0, 1, 0], amplitudeDeg: 20, period: 1.5 }, { part: "head", type: "swing", axis: [1, 0, 0], amplitudeDeg: 5, period: 3 }] };
  return {
    root: {
      name: "Horse",
      type: "mount",
      collision: capsuleCollision(0.55, 2.2),
      tags: ["horse", "pony", "mount", "rideable", "animal", "creature"],
      behaviours: [behaviour("mount", { seat: "saddle", speed: 9 })],
      anchors: { saddle: { position: [0, 1.85, -0.05] } },
    },
    parts,
    animations: [gallop, walk, idle],
  };
}

function swimmer(kind: "fish" | "whale", c: string): AssetSpec {
  const big = kind === "whale";
  const M = creatureMats(c, big ? "#D8E4F0" : "#FFF0DC", big ? "#2A5C8A" : "#F27BB6");
  const L = big ? 7 : 0.8;
  const H = big ? 2.4 : 0.42;
  const W = big ? 2.6 : 0.26;
  return {
    root: {
      name: big ? "Whale" : "Fish",
      type: "character",
      collision: capsuleCollision(H / 2, L),
      tags: big ? ["whale", "sea", "ocean", "creature", "underwater", "big", "mount", "rideable"] : ["fish", "sea", "ocean", "creature", "underwater", "small"],
      behaviours: big ? [behaviour("mount", { seat: "saddle", swim: true, speed: 6 })] : [behaviour("bob", { height: 0.1, periodS: 2 })],
      anchors: big ? { saddle: { position: [0, H + 0.95, 0.4] } } : {},
    },
    parts: [
      {
        key: "body",
        name: "Body",
        type: "character",
        position: [0, H / 2 + (big ? 0.6 : 0.3), 0],
        mesh: (b) => {
          M.use(b, "skin");
          const rings: V3[][] = [];
          const prof: [number, number][] = [[-0.5, 0.2], [-0.35, 0.65], [-0.1, 0.95], [0.15, 1], [0.35, 0.85], [0.47, 0.5], [0.5, 0.12]];
          for (const [z, r] of prof) rings.push(ringXZ(b.seg(8, 6), 1, 0, PI / 8).map(([x, , zz]) => [x * r * W * 0.5, zz * r * H * 0.5, z * L] as V3));
          loft(b, rings, { capStart: true, capEnd: true });
          M.use(b, "belly");
          b.with(() => (b.translate(0, -H * 0.18, L * 0.05), b.scale(W * 0.42, H * 0.3, L * 0.38), sphere(b, 1, b.seg(8, 6), 4)));
          const ex = W * 0.38, ey = H * 0.12, ez = L * 0.33;
          eye(b, M, ex, ey, ez, big ? 0.16 : 0.05);
          eye(b, M, -ex, ey, ez, big ? 0.16 : 0.05);
          M.use(b, "accent");
          // dorsal and side fins
          b.with(() => (b.translate(0, H * 0.45, -L * 0.05), b.rotateY(HALF_PI), extrude(b, [[-L * 0.12, 0], [L * 0.12, 0], [-L * 0.08, H * (big ? 0.25 : 0.5)]], W * 0.05, -W * 0.025)));
          for (const sx of [-1, 1]) {
            b.with(() => {
              b.translate(sx * W * 0.45, -H * 0.15, L * 0.12);
              b.scale(sx, 1, 1);
              const fin: V3[] = [[0, 0, 0], [W * 0.5, -H * 0.2, -L * 0.1], [0, -H * 0.05, -L * 0.15]];
              const j = b.nextJitter();
              b.tri(fin[0]!, fin[1]!, fin[2]!, j);
              b.tri(fin[0]!, fin[2]!, fin[1]!, j);
            });
          }
          if (big) {
            M.use(b, "glow");
            b.with(() => (b.translate(0, H * 0.48, L * 0.2), cylinder(b, 0.12, 0.08, 0.1, 5)));
            b.with(() => (b.translate(0, H * 0.5 - 0.05, L * 0.05), saddleMesh(b, M, 1.0, 1.1)));
          }
        },
        gradient: false,
        collision: "none",
        tags: ["body"],
        anchors: big ? { saddle: { position: [0, H * 0.5 + 0.2, L * 0.05] } } : {},
      },
      {
        key: "tail",
        parent: "body",
        name: big ? "Fluke" : "Tail fin",
        type: "character",
        position: [0, 0, -L * 0.5],
        mesh: (b) => {
          M.use(b, "accent");
          const tw = big ? 1.8 : 0.32;
          const tl = big ? 1.2 : 0.3;
          const t = big ? 0.18 : 0.03;
          if (big) b.rotateZ(HALF_PI);
          b.rotateY(HALF_PI);
          extrude(b, [[0, 0.05 * tw], [tl, tw / 2], [tl * 0.7, 0], [tl, -tw / 2], [0, -0.05 * tw]], t, -t / 2);
        },
        gradient: false,
        collision: "none",
        tags: ["tail"],
      },
    ],
    animations: [
      {
        name: "swim",
        description: "Tail beats, body sways.",
        duration: big ? 3 : 0.8,
        loop: true,
        tracks: [
          { part: "tail", type: "swing", axis: big ? [1, 0, 0] : [0, 1, 0], amplitudeDeg: big ? 18 : 30, period: big ? 3 : 0.8 },
          { part: "body", type: big ? "bob" : "swing", ...(big ? { amplitude: [0, 0.3, 0] as V3, period: 3 } : { axis: [0, 1, 0] as V3, amplitudeDeg: 8, period: 0.8, phase: 0.5 }) } as AnimationClip["tracks"][number],
        ],
      },
    ],
  };
}

function buildJellyfish(c: string): AssetSpec {
  const M = creatureMats(c, "#FFF0DC", "#F27BB6");
  return {
    root: {
      name: "Jellyfish",
      type: "character",
      collision: sphereCollision(0.6, [0, 1.3, 0]),
      tags: ["jellyfish", "sea", "ocean", "creature", "underwater", "glow"],
      behaviours: [behaviour("bob", { height: 0.3, periodS: 3 })],
    },
    parts: [
      {
        key: "bell",
        name: "Bell",
        type: "character",
        position: [0, 1.4, 0],
        mesh: (b) => {
          M.use(b, "jelly");
          lathe(b, [[0.62, 0], [0.66, 0.12], [0.58, 0.38], [0.36, 0.6], [0, 0.68]], b.seg(10, 6));
          M.use(b, "glow");
          lathe(b, [[0.3, 0.05], [0.32, 0.18], [0.18, 0.36], [0, 0.4]], b.seg(8, 5));
          eye(b, M, 0.2, 0.32, 0.5, 0.07);
          eye(b, M, -0.2, 0.32, 0.5, 0.07);
        },
        gradient: false,
        collision: "none",
        tags: ["bell"],
      },
      {
        key: "tentacles",
        parent: "bell",
        name: "Tentacles",
        type: "character",
        mesh: (b) => {
          M.use(b, "accent");
          for (let i = 0; i < 6; i++) {
            const a = (TAU * i) / 6;
            const x = 0.38 * cos(a), z = 0.38 * sin(a);
            const path: V3[] = [];
            for (let k = 0; k <= 4; k++) path.push([x + 0.08 * sin(k * 1.4 + i), -k * 0.28, z + 0.08 * cos(k * 1.2 + i)]);
            tube(b, path, path.map((_, k) => 0.05 - k * 0.009), 4, false);
          }
        },
        gradient: false,
        collision: "none",
        tags: ["tentacles"],
      },
    ],
    animations: [
      {
        name: "swim",
        description: "Bell pulses and the body bobs upward.",
        duration: 2,
        loop: true,
        tracks: [
          { part: "bell", type: "pulse", amplitude: 0.08, period: 2 },
          { part: "bell", type: "bob", amplitude: [0, 0.25, 0], period: 2, phase: 0.25 },
          { part: "tentacles", type: "swing", axis: [1, 0, 0], amplitudeDeg: 8, period: 2, phase: 0.5 },
        ],
      },
    ],
  };
}

export const creatureRecipe = defineRecipe({
  kind: "creature",
  version: 1,
  title: "Creature",
  description: "Rigged-by-parts creatures: dragon (neck, head, 3 tail segments, two wings; saddle; flap/glide/idle), horse (four legs as parts; saddle; gallop/walk/idle), fish, whale (rideable), jellyfish.",
  tags: ["creature", "animal", "dragon", "horse", "pony", "fish", "whale", "jellyfish", "mount", "pet"],
  budgetClass: "building",
  params: CreatureParams,
  build: (p): AssetSpec => {
    const def = { dragon: "#74C98A", horse: "#B07A4F", fish: "#FFA35C", whale: "#5B8FC8", jellyfish: "#C6A6FF" }[p.variant];
    const c = p.colour ?? def;
    const spec = p.variant === "dragon" ? buildDragon(c) : p.variant === "horse" ? buildHorse(c) : p.variant === "jellyfish" ? buildJellyfish(c) : swimmer(p.variant, c);
    if (p.scale !== 1) spec.root = { ...spec.root, scale: [p.scale, p.scale, p.scale] };
    return spec;
  },
  examples: { dragon: {}, horse: { variant: "horse" }, fish: { variant: "fish" }, whale: { variant: "whale" }, jellyfish: { variant: "jellyfish" }, "red-dragon": { colour: "#F04C12" } },
});

// ------------------------------------------------------------------------------------------------
// Treasure chest
// ------------------------------------------------------------------------------------------------

export const ChestParams = z.strictObject({
  open: z.boolean().default(false),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const chestRecipe = defineRecipe({
  kind: "chest",
  version: 1,
  title: "Treasure chest",
  description: "Banded treasure chest with a hinged lid part (chest-open clip), glowing coin pile inside and a `lid` anchor.",
  tags: ["chest", "treasure", "loot", "gold", "coins", "reward", "container"],
  budgetClass: "prop",
  params: ChestParams,
  build: (p): AssetSpec => {
    const pal = palette(p.theme);
    const M = new Mats({
      wood: matte("baseColour", p.theme === "scifi" ? "#5E5878" : "#9A5A34"),
      band: shiny("metalColour", p.theme === "scifi" ? "#7FE8FF" : "#5A4A6A"),
      gold: shiny("accentColour", pal.treasure, 0.85),
      glow: glowing("glowColour", "#FFD86A", 1.4),
      inside: matte("detailColour", "#3A2030"),
    });
    const w = 1.2, d = 0.8, h = 0.65;
    const s = p.scale;
    return {
      root: {
        name: "Treasure chest",
        type: "prop",
        scale: [s, s, s],
        mesh: (b) => {
          M.use(b, "wood");
          box(b, [-w / 2, 0, -d / 2], [w / 2, h, d / 2]);
          M.use(b, "inside");
          box(b, [-w / 2 + 0.08, h - 0.02, -d / 2 + 0.08], [w / 2 - 0.08, h + 0.001, d / 2 - 0.08]);
          M.use(b, "band");
          for (const x of [-w / 2 + 0.18, w / 2 - 0.18]) box(b, [x - 0.07, -0.01, -d / 2 - 0.03], [x + 0.07, h + 0.01, d / 2 + 0.03]);
          box(b, [-w / 2 - 0.02, 0, -d / 2 - 0.02], [w / 2 + 0.02, 0.08, d / 2 + 0.02]);
          M.use(b, "gold");
          for (let i = 0; i < 9; i++) {
            const x = -0.4 + (i % 5) * 0.2, z = -0.18 + Math.floor(i / 5) * 0.3;
            b.with(() => (b.translate(x, h - 0.03 + (i % 2) * 0.04, z), cylinder(b, 0.09, 0.09, 0.03, 7)));
          }
          M.use(b, "glow");
          b.with(() => (b.translate(0.05, h + 0.02, 0.0), gem(b, 0.1, 0.12, 0.08, 5)));
        },
        collision: boxCollision([w / 2, h / 2, d / 2], [0, h / 2, 0]),
        tags: ["chest", "treasure"],
        behaviours: [behaviour("chest", { opensWith: "interact", lid: "lid" })],
        anchors: { lid: { position: [0, h + 0.1, 0] }, inside: { position: [0, h - 0.05, 0] } },
      },
      parts: [
        {
          key: "lid",
          name: "Lid",
          type: "prop",
          position: [0, h, -d / 2],
          ...(p.open ? { rotation: Q([1, 0, 0], -105) } : {}),
          mesh: (b) => {
            // hinge at local origin (back top edge); lid extends along +Z
            M.use(b, "wood");
            const prof: V2[] = [];
            for (let i = 0; i <= 4; i++) {
              const a = (PI * i) / 4;
              prof.push([-(d / 2) * cos(a), 0.3 * sin(a)]);
            }
            // half-cylinder lid along X: extrude the YZ arch profile along X
            b.with(() => {
              b.translate(-w / 2, 0, d / 2);
              b.rotateY(HALF_PI);
              extrude(b, prof.map(([z, y]) => [-z, y] as V2), w);
            });
            M.use(b, "band");
            for (const x of [-w / 2 + 0.18, w / 2 - 0.18]) {
              b.with(() => {
                b.translate(x - 0.07, 0, d / 2);
                b.rotateY(HALF_PI);
                extrude(b, prof.map(([z, y]) => [-z * 1.04, y * 1.08 + 0.005] as V2), 0.14);
              });
            }
            M.use(b, "gold");
            boxC(b, 0, 0.0, d + 0.03, 0.18, 0.22, 0.06);
          },
          gradient: false,
          collision: "none",
          tags: ["lid", "hinged"],
          behaviours: [behaviour("hinge", { axis: [1, 0, 0], fromDeg: 0, toDeg: -105 })],
        },
      ],
      animations: [
        { name: "chest-open", description: "Lid swings open.", duration: 0.8, loop: false, tracks: [{ part: "lid", type: "rotate", axis: [1, 0, 0], times: [0, 0.6, 0.8], anglesDeg: [0, -112, -105] }] },
        { name: "chest-close", description: "Lid closes.", duration: 0.5, loop: false, tracks: [{ part: "lid", type: "rotate", axis: [1, 0, 0], times: [0, 0.5], anglesDeg: [-105, 0] }] },
      ],
    };
  },
  examples: { chest: {}, open: { open: true }, scifi: { theme: "scifi" } },
});

// ------------------------------------------------------------------------------------------------
// Pickups / power-ups
// ------------------------------------------------------------------------------------------------

export const PICKUPS = ["coin", "gem", "star", "heart", "boost", "shield", "magnet", "mushroom"] as const;
export type Pickup = (typeof PICKUPS)[number];

export const PickupParams = z.strictObject({
  variant: z.enum(PICKUPS).default("coin"),
  colour: HexColour.optional(),
  scale: Scale.default(1),
});

export const pickupRecipe = defineRecipe({
  kind: "pickup",
  version: 1,
  title: "Pickup / power-up",
  description: "Hovering collectibles with a bob-and-spin clip and trigger collider: coin, gem, star, heart, speed boost (bolt), shield bubble, magnet, grow mushroom.",
  tags: ["pickup", "collectible", "coin", "gem", "star", "heart", "power-up", "powerup", "boost", "shield", "magnet", "reward"],
  budgetClass: "prop",
  params: PickupParams,
  build: (p): AssetSpec => {
    const def: Record<Pickup, string> = { coin: "#FBC82A", gem: "#2FB4F8", star: "#FBC82A", heart: "#F04C12", boost: "#74F2BE", shield: "#2FB4F8", magnet: "#F04C12", mushroom: "#9866F3" };
    const c = p.colour ?? def[p.variant];
    const M = new Mats({
      main: shiny("accentColour", c, 0.6),
      glow: glowing("glowColour", c, 1.2),
      white: matte("detailColour", "#FFF0DC"),
      metal: shiny("metalColour", "#B8C0D0"),
      bubble: translucent("glowColour", c, 0.5),
      stem: matte("detailColour", "#F4E6CC"),
      ink: matte("detailColour", INK),
    });
    const y = 1.0;
    const s = p.scale;
    const mesh = (b: MeshBuilder): void => {
      b.translate(0, y, 0);
      switch (p.variant) {
        case "coin":
          M.use(b, "main");
          b.with(() => (b.rotateX(HALF_PI), cylinder(b, 0.35, 0.35, 0.08, b.seg(12, 8), { y0: -0.04 })));
          M.use(b, "glow");
          b.with(() => (b.rotateX(HALF_PI), cylinder(b, 0.22, 0.22, 0.1, b.seg(12, 8), { y0: -0.05 })));
          M.use(b, "main");
          b.with(() => (b.translate(0, 0, 0.0), extrude(b, star(0.14, 0.06), 0.12, -0.06)));
          return;
        case "gem":
          M.use(b, "main");
          gem(b, 0.3, 0.18, 0.4, 6);
          M.use(b, "glow");
          b.with(() => (b.translate(0, 0.181, 0), cylinder(b, 0.16, 0.16, 0.01, 6)));
          return;
        case "star":
          M.use(b, "main");
          extrude(b, star(0.45, 0.2), 0.16, -0.08);
          M.use(b, "ink");
          for (const sx of [-1, 1]) boxC(b, sx * 0.08, 0.05, 0.085, 0.04, 0.1, 0.02);
          return;
        case "heart": {
          M.use(b, "main");
          const pts: V2[] = [[0, -0.38]];
          for (let i = 0; i <= 6; i++) {
            const a = -0.75 + ((PI + 0.75) * i) / 6;
            pts.push([0.18 + 0.18 * cos(a), 0.1 + 0.18 * sin(a)]);
          }
          for (let i = 1; i <= 6; i++) {
            const a = ((PI + 0.75) * i) / 6;
            pts.push([-0.18 + 0.18 * cos(a), 0.1 + 0.18 * sin(a)]);
          }
          extrude(b, pts, 0.16, -0.08);
          return;
        }
        case "boost":
          M.use(b, "main");
          extrude(b, [[0.08, 0.45], [-0.22, -0.02], [-0.02, -0.02], [-0.1, -0.45], [0.22, 0.06], [0.02, 0.06]], 0.14, -0.07);
          M.use(b, "glow");
          b.with(() => (b.rotateX(HALF_PI), torus(b, 0.5, 0.03, b.seg(14, 8), 3)));
          return;
        case "shield":
          M.use(b, "bubble");
          sphere(b, 0.45, b.seg(10, 6), b.seg(6, 4));
          M.use(b, "glow");
          extrude(b, [[0, -0.28], [0.22, -0.08], [0.2, 0.2], [0, 0.25], [-0.2, 0.2], [-0.22, -0.08]], 0.1, -0.05);
          return;
        case "magnet":
          M.use(b, "main");
          b.with(() => {
            const arc: V3[] = [];
            for (let i = 0; i <= 6; i++) {
              const a = PI + (PI * i) / 6;
              arc.push([0.22 * cos(a), 0.22 * sin(a), 0]);
            }
            tube(b, [[-0.22, 0.25, 0], ...arc, [0.22, 0.25, 0]], 0.09, 6, true);
          });
          M.use(b, "metal");
          for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.22, 0.25, 0), cylinder(b, 0.095, 0.095, 0.12, 6)));
          return;
        case "mushroom":
          M.use(b, "stem");
          cylinder(b, 0.13, 0.11, 0.3, 7, { y0: -0.3 });
          M.use(b, "main");
          lathe(b, [[0.1, -0.02], [0.4, 0.02], [0.36, 0.16], [0.2, 0.3], [0, 0.33]], b.seg(9, 6));
          M.use(b, "white");
          for (let i = 0; i < 4; i++) b.with(() => (b.translate(0.26 * cos(i * 1.6), 0.18, 0.26 * sin(i * 1.6)), sphere(b, 0.06, 4, 2)));
          M.use(b, "ink");
          for (const sx of [-1, 1]) boxC(b, sx * 0.05, -0.15, 0.125, 0.03, 0.07, 0.02);
          return;
      }
    };
    return {
      root: {
        name: { coin: "Coin", gem: "Gem", star: "Star", heart: "Heart", boost: "Speed boost", shield: "Shield bubble", magnet: "Magnet", mushroom: "Grow mushroom" }[p.variant],
        type: "collectible",
        scale: [s, s, s],
        collision: sphereCollision(0.5, [0, y, 0], "trigger"),
        tags: [p.variant, "pickup", "collectible", ...(p.variant === "coin" || p.variant === "gem" ? ["currency", "treasure"] : ["power-up"])],
        behaviours: [behaviour("pickup", { item: p.variant }), behaviour("bob", { height: 0.15, periodS: 1.6, spin: true })],
      },
      parts: [{ key: "item", name: "Item", type: "collectible", mesh, gradient: false, collision: "none", tags: ["item"] }],
      animations: [{ name: "bob", description: "Hover and spin.", duration: 2, loop: true, tracks: [{ part: "item", type: "bob", amplitude: [0, 0.15, 0], period: 2 }, { part: "item", type: "spin", axis: [0, 1, 0], period: 2 }] }],
    };
  },
  examples: { coin: {}, gem: { variant: "gem" }, star: { variant: "star" }, heart: { variant: "heart" }, boost: { variant: "boost" }, shield: { variant: "shield" }, magnet: { variant: "magnet" }, mushroom: { variant: "mushroom" } },
});

// ------------------------------------------------------------------------------------------------
// Vehicles
// ------------------------------------------------------------------------------------------------

export const VEHICLES = ["kart", "hover-kart", "boat", "spaceship", "submarine"] as const;
export type VehicleKind = (typeof VEHICLES)[number];

export const VehicleParams = z.strictObject({
  variant: z.enum(VEHICLES).default("kart"),
  colour: HexColour.default(PLAYER_COLOURS.ember),
  scale: Scale.default(1),
});

export const vehicleRecipe = defineRecipe({
  kind: "vehicle",
  version: 1,
  title: "Vehicle",
  description: "Driveable toys with a `seat` anchor and a vehicle behaviour: go-kart (spinning wheels), hover-kart (glowing pads), sail boat, spaceship, submarine (spinning propeller).",
  tags: ["vehicle", "kart", "car", "racer", "hover", "boat", "ship", "spaceship", "rocket", "submarine", "sub", "drive", "ride"],
  budgetClass: "building",
  params: VehicleParams,
  build: (p): AssetSpec => {
    const M = new Mats({
      body: shiny("bodyColour", p.colour, 0.3),
      trim: matte("trimColour", "#FFF0DC"),
      dark: matte("detailColour", "#3A3450"),
      tyre: matte("detailColour", "#2A2438"),
      metal: shiny("metalColour", "#B8C0D0"),
      glow: glowing("glowColour", "#7FE8FF", 1.6),
      flame: glowing("glowColour", "#FF8A3C", 2),
      glass: translucent("windowColour", "#9FE3FF", 0.6),
      wood: matte("detailColour", "#B07A4F"),
      sail: matte("clothColour", "#FFF0DC"),
      seat: matte("detailColour", "#3A3450"),
    });
    const s = p.scale;
    const S: V3 = [s, s, s];
    const parts: PartSpec[] = [];
    const animations: AnimationClip[] = [];
    let rootMesh: ((b: MeshBuilder) => void) | undefined;
    let seat: V3;
    let collision: PartSpec["collision"];
    let tags: string[];
    let name: string;
    switch (p.variant) {
      case "kart": {
        name = "Go-kart";
        seat = [0, 0.45, -0.25];
        collision = boxCollision([0.75, 0.45, 1.15], [0, 0.45, 0]);
        tags = ["kart", "car", "vehicle", "racing", "drive", "ride", "rideable"];
        rootMesh = (b) => {
          M.use(b, "body");
          bevelBox(b, 1.1, 0.3, 2.0, 0.1, 0.22);
          b.with(() => (b.translate(0, 0.5, 0.55), taperedNose(b)));
          M.use(b, "trim");
          boxC(b, 0, 0.42, 0.99, 1.0, 0.08, 0.06);
          M.use(b, "seat");
          b.with(() => (b.translate(0, 0.5, -0.35), bevelBox(b, 0.6, 0.12, 0.55, 0.05)));
          b.with(() => (b.translate(0, 0.5, -0.58), bevelBox(b, 0.6, 0.6, 0.12, 0.05)));
          M.use(b, "dark");
          b.with(() => (b.translate(0, 0.62, 0.25), b.rotateX(-0.9), torus(b, 0.17, 0.035, 8, 3), cylinder(b, 0.03, 0.03, 0.3, 4, { y0: -0.3 })));
          // rear wing
          M.use(b, "body");
          boxC(b, 0, 1.0, -0.95, 1.2, 0.06, 0.3);
          M.use(b, "dark");
          for (const sx of [-1, 1]) boxC(b, sx * 0.4, 0.75, -0.95, 0.06, 0.5, 0.15);
          M.use(b, "metal");
          for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.25, 0.35, -1.02), b.rotateX(HALF_PI), cylinder(b, 0.07, 0.06, 0.15, 6)));
        };
        const wheels: [string, number, number, number][] = [["fl", 0.62, 0.7, 0.26], ["fr", -0.62, 0.7, 0.26], ["bl", 0.66, -0.7, 0.3], ["br", -0.66, -0.7, 0.3]];
        for (const [k, x, z, r] of wheels) {
          parts.push({
            key: `wheel-${k}`,
            name: `Wheel ${k.toUpperCase()}`,
            type: "vehicle",
            position: [x, r, z],
            mesh: (b) => {
              b.rotateZ(HALF_PI);
              M.use(b, "tyre");
              cylinder(b, r, r, 0.24, b.seg(10, 6), { y0: -0.12 });
              M.use(b, "metal");
              cylinder(b, r * 0.5, r * 0.5, 0.26, b.seg(6, 5), { y0: -0.13 });
            },
            gradient: false,
            collision: "none",
            tags: ["wheel", "spinning"],
          });
        }
        animations.push({ name: "wheel-spin", description: "Wheels roll forward.", duration: 0.5, loop: true, tracks: wheels.map(([k]) => ({ part: `wheel-${k}`, type: "spin" as const, axis: [1, 0, 0] as V3, period: 0.5 })) });
        break;
      }
      case "hover-kart": {
        name = "Hover-kart";
        seat = [0, 0.85, -0.2];
        collision = boxCollision([0.8, 0.45, 1.2], [0, 0.8, 0]);
        tags = ["hover", "kart", "vehicle", "scifi", "racing", "drive", "ride", "rideable"];
        rootMesh = undefined;
        parts.push({
          key: "hull",
          name: "Hull",
          type: "vehicle",
          position: [0, 0.6, 0],
          mesh: (b) => {
            M.use(b, "body");
            lathe(b, [[0.2, -0.1], [0.75, 0.0], [0.8, 0.18], [0.6, 0.3], [0.2, 0.32]], b.seg(10, 6), 0, 1.45);
            M.use(b, "glass");
            b.with(() => (b.translate(0, 0.3, 0.45), b.scale(1, 0.6, 1.1), sphere(b, 0.38, 8, 4)));
            M.use(b, "seat");
            b.with(() => (b.translate(0, 0.28, -0.25), bevelBox(b, 0.55, 0.5, 0.12, 0.04, 0.0)));
            M.use(b, "glow");
            for (const [x, z] of [[0.5, 0.6], [-0.5, 0.6], [0.5, -0.6], [-0.5, -0.6]] as V2[]) b.with(() => (b.translate(x, -0.16, z), cylinder(b, 0.22, 0.16, 0.08, 8)));
            M.use(b, "flame");
            b.with(() => (b.translate(0, 0.12, -1.12), b.rotateX(-HALF_PI), cylinder(b, 0.16, 0.1, 0.12, 8)));
            M.use(b, "metal");
            b.with(() => (b.translate(0, 0.12, -1.0), b.rotateX(-HALF_PI), cylinder(b, 0.22, 0.2, 0.18, 8)));
          },
          gradient: false,
          collision: "none",
          tags: ["hull", "hover"],
        });
        animations.push({ name: "bob", description: "Hovers.", duration: 1.6, loop: true, tracks: [{ part: "hull", type: "bob", amplitude: [0, 0.08, 0], period: 1.6 }] });
        break;
      }
      case "boat": {
        name = "Sail boat";
        seat = [0, 0.45, -0.6];
        collision = boxCollision([0.9, 0.6, 1.9], [0, 0.4, 0]);
        tags = ["boat", "ship", "sail", "water", "vehicle", "ride", "rideable"];
        rootMesh = (b) => {
          M.use(b, "body");
          const rings: V3[][] = [];
          const prof: [number, number, number][] = [[-1.7, 0.75, 0.15], [-1.0, 0.9, 0.0], [0.3, 0.88, -0.05], [1.2, 0.55, 0.05], [1.9, 0.02, 0.3]];
          for (const [z, w, y0] of prof) rings.push([[-w, 0.75, z], [-w * 0.8, y0 + 0.1, z], [0, y0 - 0.05, z], [w * 0.8, y0 + 0.1, z], [w, 0.75, z]]);
          loft(b, rings, { capStart: true });
          M.use(b, "wood");
          b.with(() => (b.translate(0, 0.62, -1.5), planks(b, 1.4, 3.0, 0.06, 0.3, 0.04)));
          M.use(b, "trim");
          for (let i = 0; i < rings.length - 1; i++) {
            const a = rings[i]!, c = rings[i + 1]!;
            for (const k of [0, 4]) tube(b, [a[k]!, c[k]!], 0.05, 4, false);
          }
          M.use(b, "wood");
          cylinder(b, 0.07, 0.06, 3.2, 5, { y0: 0.6 });
        };
        parts.push({
          key: "sail",
          name: "Sail",
          type: "vehicle",
          position: [0, 0.9, 0.05],
          mesh: (b) => {
            M.use(b, "sail");
            const tri: V3[] = [[0.02, 0.1, 0], [0.02, 2.8, 0], [0.02, 0.1, -1.6]];
            const bulge: V3 = [0.25, 1.0, -0.5];
            const j = b.nextJitter();
            for (const [a, c] of [[0, 1], [1, 2], [2, 0]] as [number, number][]) {
              b.tri(tri[a]!, tri[c]!, bulge, j);
              b.tri(tri[c]!, tri[a]!, [bulge[0] - 0.05, bulge[1], bulge[2]], j);
            }
            M.use(b, "body");
            b.with(() => (b.translate(0, 2.85, 0), extrude(b, [[0, 0], [0.6, 0.15], [0, 0.3]].map(([u, v]) => [u!, v!] as V2), 0.03)));
          },
          gradient: false,
          collision: "none",
          tags: ["sail"],
        });
        animations.push({ name: "bob", description: "Rocks on the waves.", duration: 3, loop: true, tracks: [{ part: "sail", type: "swing", axis: [0, 1, 0], amplitudeDeg: 6, period: 3 }] });
        break;
      }
      case "spaceship": {
        name = "Spaceship";
        seat = [0, 1.05, 0.35];
        collision = boxCollision([1.6, 0.7, 2.0], [0, 0.9, 0]);
        tags = ["spaceship", "rocket", "ship", "scifi", "space", "fly", "vehicle", "ride", "rideable"];
        rootMesh = (b) => {
          M.use(b, "metal");
          for (const [x, z] of [[0.7, 0.8], [-0.7, 0.8], [0, -1.1]] as V2[]) b.with(() => (b.translate(x, 0, z), cylinder(b, 0.05, 0.05, 0.5, 4), cylinder(b, 0.14, 0.14, 0.05, 6)));
          b.translate(0, 0.9, 0);
          M.use(b, "body");
          b.with(() => (b.rotateX(-HALF_PI), lathe(b, [[0, -1.9], [0.25, -1.6], [0.48, -0.8], [0.55, 0.4], [0.5, 1.4], [0.35, 1.6]], b.seg(10, 6))));
          M.use(b, "trim");
          for (const sx of [-1, 1]) {
            b.with(() => {
              b.scale(sx, 1, 1);
              loft(b, [
                [[0.4, -0.05, 0.6], [0.4, 0.05, 0.6], [0.4, 0.05, -1.0], [0.4, -0.05, -1.0]],
                [[1.6, -0.15, -0.5], [1.6, -0.1, -0.5], [1.6, -0.1, -1.2], [1.6, -0.15, -1.2]],
              ], { capEnd: true });
            });
          }
          M.use(b, "body");
          b.with(() => (b.translate(0, 0.35, -1.0), b.rotateY(HALF_PI), extrude(b, [[-0.5, 0], [0.4, 0], [-0.3, 0.6]], 0.08, -0.04)));
          M.use(b, "glass");
          b.with(() => (b.translate(0, 0.35, 0.4), b.scale(1, 0.7, 1.5), sphere(b, 0.38, 8, 4)));
          M.use(b, "dark");
          b.with(() => (b.translate(0, 0, -1.6), b.rotateX(-HALF_PI), cylinder(b, 0.36, 0.3, 0.35, 8)));
          M.use(b, "flame");
          b.with(() => (b.translate(0, 0, -1.95), b.rotateX(-HALF_PI), cone(b, 0.25, 0.5, 6)));
          M.use(b, "glow");
          for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 1.6, -0.12, -0.85), sphere(b, 0.09, 5, 3)));
        };
        animations.push({ name: "bob", description: "Idle hover.", duration: 2, loop: true, tracks: [{ part: "root", type: "bob", amplitude: [0, 0.1, 0], period: 2 }] });
        break;
      }
      case "submarine": {
        name = "Submarine";
        seat = [0, 1.55, 0.3];
        collision = capsuleCollision(0.75, 3.4);
        tags = ["submarine", "sub", "underwater", "boat", "vehicle", "ride", "rideable"];
        rootMesh = (b) => {
          b.translate(0, 0.85, 0);
          M.use(b, "body");
          b.with(() => (b.rotateX(HALF_PI), lathe(b, [[0, -1.6], [0.45, -1.4], [0.72, -0.8], [0.75, 0.6], [0.6, 1.3], [0.3, 1.6], [0, 1.65]], b.seg(10, 6))));
          M.use(b, "trim");
          b.with(() => (b.translate(0, 0.62, 0.2), bevelBox(b, 0.6, 0.55, 1.0, 0.12)));
          M.use(b, "metal");
          b.with(() => (b.translate(0.12, 1.15, 0.45), cylinder(b, 0.05, 0.05, 0.45, 5), b.translate(0, 0.45, 0), b.rotateX(HALF_PI), cylinder(b, 0.07, 0.07, 0.2, 5)));
          M.use(b, "glass");
          for (let i = 0; i < 3; i++) for (const sx of [-1, 1]) b.with(() => (b.translate(sx * 0.72, 0.1, 0.8 - i * 0.6), b.rotateZ(sx * HALF_PI), cylinder(b, 0.16, 0.16, 0.06, 7, { y0: -0.03 })));
          M.use(b, "dark");
          for (const sx of [-1, 1]) b.with(() => (b.scale(sx, 1, 1), extrude(b, [[0.6, -0.05], [1.05, -0.05], [1.0, 0.05], [0.6, 0.05]].map(([u, v]) => [u!, v!] as V2), 0.6, -1.3)));
          b.with(() => (b.translate(0, 0, -1.4), b.rotateY(HALF_PI), extrude(b, [[-0.35, -0.6], [0.2, -0.05], [0.2, 0.05], [-0.35, 0.6]], 0.06, -0.03)));
        };
        parts.push({
          key: "propeller",
          name: "Propeller",
          type: "vehicle",
          position: [0, 0.85, -1.72],
          mesh: (b) => {
            M.use(b, "metal");
            b.rotateX(HALF_PI);
            cylinder(b, 0.08, 0.08, 0.2, 6, { y0: -0.1 });
            for (let i = 0; i < 3; i++) b.with(() => (b.rotateY((TAU * i) / 3), b.rotateX(0.35), box(b, [0.05, -0.02, -0.08], [0.45, 0.02, 0.08])));
          },
          gradient: false,
          collision: "none",
          tags: ["propeller", "spinning"],
        });
        animations.push({ name: "propeller-spin", description: "Propeller turns.", duration: 0.4, loop: true, tracks: [{ part: "propeller", type: "spin", axis: [0, 0, 1], period: 0.4 }] });
        break;
      }
    }
    return {
      root: {
        name,
        type: "vehicle",
        scale: S,
        ...(rootMesh ? { mesh: rootMesh } : {}),
        collision,
        tags,
        behaviours: [behaviour("vehicle", { kind: p.variant, seat: "seat" })],
        anchors: { seat: { position: seat } },
      },
      parts,
      animations,
    };
  },
  examples: { kart: {}, "hover-kart": { variant: "hover-kart", colour: PLAYER_COLOURS.sky }, boat: { variant: "boat", colour: PLAYER_COLOURS.lagoon }, spaceship: { variant: "spaceship", colour: PLAYER_COLOURS.grape }, submarine: { variant: "submarine", colour: PLAYER_COLOURS.sun } },
});

function taperedNose(b: MeshBuilder): void {
  loft(b, [
    [[-0.55, -0.28, -0.4], [0.55, -0.28, -0.4], [0.55, 0.0, -0.4], [-0.55, 0.0, -0.4]],
    [[-0.35, -0.28, 0.45], [0.35, -0.28, 0.45], [0.35, -0.12, 0.45], [-0.35, -0.12, 0.45]],
  ], { capEnd: true });
}

// ------------------------------------------------------------------------------------------------
// Flags & gates
// ------------------------------------------------------------------------------------------------

export const FlagParams = z.strictObject({
  variant: z.enum(["flag", "checkpoint-gate", "finish-gate"]).default("flag"),
  colour: HexColour.default(PLAYER_COLOURS.ember),
  index: z.number().int().min(0).max(255).default(0),
  width: z.number().min(2).max(30).default(6),
});

export const flagRecipe = defineRecipe({
  kind: "flag",
  version: 1,
  title: "Flag / checkpoint gate",
  description: "Waving flag on a pole (team colour) or an inflatable-style checkpoint / finish gate with a trigger collider and checkpoint behaviour.",
  tags: ["flag", "banner", "checkpoint", "gate", "finish", "start", "goal", "capture"],
  budgetClass: "prop",
  params: FlagParams,
  build: (p): AssetSpec => {
    const M = new Mats({
      pole: shiny("metalColour", "#B8C0D0"),
      flag: matte("accentColour", p.colour),
      white: matte("trimColour", "#FFF0DC"),
      ink: matte("detailColour", INK),
      base: matte("detailColour", "#5A5468"),
      gold: shiny("accentColour", "#FBC82A", 0.8),
      glow: glowing("glowColour", "#FFE27A", 1.4),
    });
    if (p.variant === "flag") {
      return {
        root: {
          name: "Flag",
          type: "marker",
          mesh: (b) => {
            M.use(b, "base");
            cylinder(b, 0.4, 0.45, 0.25, 8);
            M.use(b, "pole");
            cylinder(b, 0.06, 0.05, 4.2, 6, { y0: 0.25 });
            M.use(b, "gold");
            b.with(() => (b.translate(0, 4.5, 0), sphere(b, 0.12, 6, 3)));
          },
          collision: cylinderCollision(0.45, 4.4, [0, 2.2, 0]),
          tags: ["flag", "banner"],
        },
        parts: [
          {
            key: "cloth",
            name: "Flag cloth",
            type: "marker",
            position: [0.05, 3.3, 0],
            mesh: (b) => {
              const n = 4;
              for (let i = 0; i < n; i++) {
                M.use(b, i % 2 ? "white" : "flag");
                const x0 = (1.6 * i) / n, x1 = (1.6 * (i + 1)) / n;
                const z0 = 0.12 * sin(i * 1.3), z1 = 0.12 * sin((i + 1) * 1.3);
                const j = b.nextJitter();
                b.quad([x0, 0, z0], [x1, 0, z1], [x1, 1.0, z1], [x0, 1.0, z0], j);
                b.quad([x0, 1.0, z0], [x1, 1.0, z1], [x1, 0, z1], [x0, 0, z0], j);
              }
            },
            gradient: false,
            collision: "none",
            tags: ["cloth"],
          },
        ],
        animations: [{ name: "wave", description: "Flag flutters.", duration: 1.5, loop: true, tracks: [{ part: "cloth", type: "swing", axis: [0, 1, 0], amplitudeDeg: 12, period: 1.5 }] }],
      };
    }
    const finish = p.variant === "finish-gate";
    const W = p.width;
    return {
      root: {
        name: finish ? "Finish gate" : `Checkpoint gate ${p.index}`,
        type: "checkpoint",
        mesh: (b) => {
          // chunky inflatable arch: tube along a half-ellipse
          const arc: V3[] = [];
          const n = b.seg(12, 8);
          for (let i = 0; i <= n; i++) {
            const a = (PI * i) / n;
            arc.push([(W / 2) * cos(a), 3.6 * sin(a), 0]);
          }
          M.use(b, "flag");
          tube(b, arc, 0.42, b.seg(8, 6), true);
          M.use(b, finish ? "ink" : "white");
          b.with(() => (b.translate(0, 3.6, 0.35), bevelBox(b, W * 0.5, 0.8, 0.12, 0.05, -0.4)));
          if (finish) {
            M.use(b, "white");
            for (let k = 0; k < 8; k++) boxC(b, -W * 0.25 + (W * 0.5 * (k + 0.5)) / 8, 3.6 + (k % 2 ? 0.2 : -0.2), 0.42, (W * 0.5) / 8, 0.4, 0.02);
          } else {
            M.use(b, "glow");
            boxC(b, 0, 3.6, 0.42, W * 0.3, 0.14, 0.02);
          }
          M.use(b, "base");
          for (const sx of [-1, 1]) b.with(() => (b.translate((sx * W) / 2, 0, 0), cylinder(b, 0.6, 0.55, 0.3, 8)));
        },
        collision: boxCollision([W / 2 - 0.4, 1.8, 0.5], [0, 1.8, 0], "trigger"),
        tags: finish ? ["finish", "gate", "goal", "checkpoint"] : ["checkpoint", "gate"],
        behaviours: [behaviour("checkpoint", { index: p.index, finish })],
        anchors: { respawn: { position: [0, 0.1, -1.5] } },
      },
      parts: [],
    };
  },
  examples: { flag: {}, "checkpoint-gate": { variant: "checkpoint-gate", colour: PLAYER_COLOURS.sky, index: 1 }, "finish-gate": { variant: "finish-gate", colour: PLAYER_COLOURS.sun } },
});

export const LIBRARY_RECIPES = [avatarRecipe, npcRecipe, creatureRecipe, chestRecipe, pickupRecipe, vehicleRecipe, flagRecipe] as const;

void plate;
void archOutline;
void blob;
