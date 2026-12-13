/**
 * Castle family: castle (editable part tree), plus standalone tower, gate, wall segment and
 * bridge / drawbridge. Spec 10.5: 3-7 large volumes, thick slightly tapered towers (h <= 3.5 w)
 * with cone/pyramid roofs, big merlons (>= 0.8 m), one clearly tallest tower with a pennant, few
 * tall arched glowing windows, a dark gate arch >= 1/3 of the wall height, never fully symmetric.
 */
import { z } from "zod";
import type { Anchors } from "@buildparty/protocol";
import type { MeshBuilder } from "../mesh/builder.js";
import { type Q, qClean, qYaw, qAxisAngle } from "../mesh/matrix.js";
import { block, blob, box, boxC, cap, cone, cylinder, extrude, lathe, loft, newell, ringXZ, sphere, taperedBox } from "../mesh/primitives.js";
import type { V3 } from "../mesh/types.js";
import { cos, sin, DEG, PI, TAU, HALF_PI } from "../util/dmath.js";
import { shadeHex } from "../util/colour.js";
import type { AnimationClip } from "./animation.js";
import { behaviour, boxCollision, cylinderCollision } from "./common.js";
import { defineRecipe, HexColour, Scale } from "./define.js";
import {
  Mats,
  archOutline,
  archWindow,
  chain,
  coneRoof,
  crystalCluster,
  glowRing,
  icicles,
  merlonRing,
  merlonRow,
  onionDome,
  pagodaRoof,
  pennantPole,
  planks,
  plate,
  pointedArchOutline,
  snowCapCone,
  spire,
  gableRoof,
} from "./kit.js";
import { type Palette, type Theme, Theme as ThemeSchema, glowing, matte, palette, shiny, translucent } from "./palette.js";
import { groundSampler, ribbonMesh } from "./ribbon.js";
import type { AssetSpec, BuildContext, PartSpec } from "./types.js";
import { yawOf } from "./vec.js";

export const CASTLE_STYLES = ["classic", "gothic", "japanese", "floating-fantasy"] as const;
export const CastleStyle = z.enum(CASTLE_STYLES);
export type CastleStyle = z.infer<typeof CastleStyle>;

const Yaw = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);

export interface CastleLook {
  style: CastleStyle;
  theme: Theme;
  pal: Palette;
  M: Mats;
}

export function castleMats(pal: Palette, style: CastleStyle, theme: Theme, colours: { wall?: string | undefined; roof?: string | undefined; banner?: string | undefined } = {}): Mats {
  const gothic = style === "gothic";
  const japanese = style === "japanese";
  const fantasy = style === "floating-fantasy";
  const scifi = theme === "scifi";
  const wall = colours.wall ?? (japanese ? pal.plaster : gothic ? shadeHex(pal.stone, 0.92) : pal.stone);
  const roof = colours.roof ?? (gothic ? (theme === "medieval" ? "#4A5A8A" : pal.roofAlt) : japanese ? (theme === "medieval" ? "#4A4E68" : pal.roofAlt) : fantasy ? (theme === "medieval" ? "#8A5AD8" : pal.roofAlt) : pal.roof);
  return new Mats({
    wall: scifi ? shiny("wallColour", wall, 0.3) : matte("wallColour", wall),
    trim: matte("trimColour", japanese ? pal.stone : pal.stoneShade),
    base: matte("trimColour", pal.stoneShade),
    roof: scifi ? shiny("roofColour", roof, 0.4) : matte("roofColour", roof),
    door: matte("doorColour", pal.door),
    window: glowing("windowColour", pal.glow, 1.5),
    wood: matte("detailColour", pal.wood),
    woodDark: matte("detailColour", pal.woodDark),
    metal: shiny("metalColour", pal.metal),
    banner: matte("accentColour", colours.banner ?? pal.banner),
    gold: shiny("accentColour", pal.treasure, 0.8),
    water: translucent("baseColour", pal.water, 0.82),
    grass: matte("floorColour", pal.grass),
    rock: matte("detailColour", pal.rock),
    cliff: matte("detailColour", pal.cliff),
    snow: matte("detailColour", pal.snow),
    glow: glowing("glowColour", scifi ? pal.glow : pal.crystal, 1.5),
    crystal: glowing("glowColour", pal.crystal, 1.2),
    plaster: matte("wallColour", pal.plaster),
  });
}

// ------------------------------------------------------------------------------------------------
// Tower
// ------------------------------------------------------------------------------------------------

export interface TowerOpts {
  r: number;
  h: number;
  shape: "round" | "square";
  look: CastleLook;
  windows?: number;
  /** Extra height for the roof of the tallest tower. */
  roofScale?: number;
  battlements?: boolean;
}

/** Top of the tower body (where a pennant or roof sits), for a given option set. */
export function towerTopY(o: TowerOpts): number {
  return o.look.style === "japanese" ? o.h : o.h + 0.75;
}

export function towerRoofApex(o: TowerOpts): number {
  const { r, look } = o;
  const k = o.roofScale ?? 1;
  if (look.theme === "scifi") return towerTopY(o) + r * 3.2 * k;
  switch (look.style) {
    case "gothic":
      return towerTopY(o) + r * 4.2 * k;
    case "floating-fantasy":
      return towerTopY(o) + r * 2.6 * k + 0.6;
    case "japanese":
      return o.h + r * 0.95;
    default:
      return towerTopY(o) + r * 2.3 * k;
  }
}

export function towerMesh(b: MeshBuilder, o: TowerOpts): void {
  const { r, h, look } = o;
  const { M, style, theme } = look;
  const use = (bb: MeshBuilder, k: string) => void M.use(bb, k);
  const round = o.shape === "round" && style !== "japanese";
  const n = round ? b.seg(style === "gothic" ? 8 : 10, 6) : 4;
  const phase = round ? 0 : PI / 4;
  const rr = round ? r : r * Math.SQRT2;
  const k = o.roofScale ?? 1;

  if (style === "japanese") {
    // Yagura: battered stone base, white plaster block, two curved roofs.
    M.use(b, "base");
    taperedBox(b, r * 2.5, r * 2.5, h * 0.38, r * 2.05, r * 2.05);
    M.use(b, "wall");
    block(b, r * 1.85, h * 0.42, r * 1.85, h * 0.38);
    M.use(b, "woodDark");
    for (let s = 0; s < (b.lod >= 1 ? 0 : 4); s++) {
      b.with(() => {
        b.rotateY(s * HALF_PI);
        b.translate(0, h * 0.55, r * 0.93);
        boxC(b, -r * 0.45, 0, 0.02, 0.5, 0.7, 0.08);
        boxC(b, r * 0.45, 0, 0.02, 0.5, 0.7, 0.08);
      });
    }
    M.use(b, "roof");
    pagodaRoof(b, r * 1.45, r * 0.75, h * 0.8);
    M.use(b, "wall");
    block(b, r * 1.25, h * 0.18, r * 1.25, h * 0.8 + 0.15);
    M.use(b, "roof");
    pagodaRoof(b, r * 1.15, r * 0.95 * k, h * 0.98);
    if (theme === "winter") {
      M.use(b, "snow");
      lathe(b, [[r * 1.05 * Math.SQRT2, h * 0.98 + r * 0.3], [r * 0.4 * Math.SQRT2, h * 0.98 + r * 0.75], [0.01, h * 0.98 + r * 0.98]], 4, PI / 4);
    }
    return;
  }

  // Body: wide plinth, slight taper, corbelled top.
  M.use(b, "base");
  cylinder(b, rr * 1.12, rr * 1.0, 0.9, n, { phase });
  M.use(b, "wall");
  cylinder(b, rr, rr * 0.9, h, n, { phase, capBottom: false });
  M.use(b, "trim");
  cylinder(b, rr * 0.9, rr * 1.1, 0.5, n, { y0: h - 0.15, phase, capBottom: true });
  M.use(b, "wall");
  cylinder(b, rr * 1.1, rr * 1.1, 0.4, n, { y0: h + 0.35, phase });
  const top = h + 0.75;

  // Windows: tall arches on spread-out faces, glowing gold.
  const nw = o.windows ?? (h > 8 ? 3 : 2);
  for (let i = 0; i < nw; i++) {
    const faceIndex = (i * Math.max(1, Math.floor(n / nw)) + (n > 4 ? 1 : 0)) % n;
    const a = phase + ((faceIndex + 0.5) * TAU) / n;
    const wy = h * (0.35 + 0.3 * (i / Math.max(1, nw - 1)));
    const surf = (rr - rr * 0.1 * (wy / h)) * cos(PI / n) - 0.01;
    b.with(() => {
      b.translate(surf * cos(a), wy, surf * sin(a));
      b.rotateY(yawOf(cos(a), sin(a)));
      archWindow(b, Math.min(0.9, r * 0.35), Math.min(2.0, h * 0.16), "window", null, use, style === "gothic");
    });
  }

  if (theme === "scifi") {
    // Metal drum with glowing bands and an antenna spire.
    M.use(b, "glow");
    glowRing(b, rr * 1.005, h * 0.3, 0.25, n);
    glowRing(b, rr * 0.97, h * 0.62, 0.25, n);
    M.use(b, "metal");
    cylinder(b, rr * 0.75, rr * 0.35, r * 0.9, n, { y0: top, phase });
    cylinder(b, 0.12, 0.05, r * 2.2 * k, 5, { y0: top + r * 0.9 });
    M.use(b, "glow");
    sphere(b, 0.35, 6, 4);
    b.with(() => {
      b.translate(0, top + r * 3.1 * k, 0);
      sphere(b, 0.32, 6, 4);
    });
    return;
  }

  if (o.battlements) {
    M.use(b, "wall");
    merlonRing(b, rr * 1.0, top, Math.max(6, Math.round(n * 0.8)), 0.9, 0.9, 0.5);
  }

  M.use(b, "roof");
  switch (style) {
    case "gothic": {
      spire(b, rr * 1.12, r * 4.2 * k, n, top);
      // four pinnacles on the corbel
      M.use(b, "trim");
      for (let i = 0; i < (b.lod >= 2 ? 0 : 4); i++) {
        const a = phase + (i * TAU) / 4 + PI / 4;
        b.with(() => {
          b.translate(rr * 1.02 * cos(a), top - 0.1, rr * 1.02 * sin(a));
          cylinder(b, 0.28, 0.28, 0.5, 4, { phase: PI / 4 });
          cone(b, 0.3, 1.4, 4, { y0: 0.5, phase: PI / 4 });
        });
      }
      break;
    }
    case "floating-fantasy": {
      onionDome(b, rr * 1.15, r * 2.6 * k, n, top);
      M.use(b, "crystal");
      b.with(() => {
        b.translate(0, top + r * 2.6 * k - 0.1, 0);
        lathe(b, [[0, 0], [0.28, 0.3], [0, 1.1]], 4);
      });
      break;
    }
    default: {
      coneRoof(b, rr * 1.3, r * 2.3 * k, n, top, phase);
    }
  }
  if (theme === "winter") {
    M.use(b, "snow");
    if (style === "gothic") snowCapCone(b, rr * 0.7, r * 4.2 * k, n, top + 0.2, phase);
    else snowCapCone(b, rr * 1.3, r * 2.3 * k, n, top, phase);
    icicles(b, rr * 1.08, h - 0.15, Math.round(n * 1.2), 0.5);
  }
}

// ------------------------------------------------------------------------------------------------
// Wall segment (local: from x = 0 to x = len, outer side +Z, base y = 0)
// ------------------------------------------------------------------------------------------------

export function wallMesh(b: MeshBuilder, len: number, wh: number, t: number, look: CastleLook): void {
  const { M, style, theme } = look;
  if (style === "japanese") {
    M.use(b, "base");
    loft(b, [
      [[0, 0, -t / 2 - 0.9], [len, 0, -t / 2 - 0.9], [len, 0, t / 2 + 0.9], [0, 0, t / 2 + 0.9]],
      [[0, wh * 0.55, -t / 2], [len, wh * 0.55, -t / 2], [len, wh * 0.55, t / 2], [0, wh * 0.55, t / 2]],
    ], { capStart: true, capEnd: true });
    M.use(b, "wall");
    box(b, [0, wh * 0.55, -t / 2 + 0.15], [len, wh, t / 2 - 0.15]);
    M.use(b, "door");
    const holes = b.lod >= 1 ? 0 : Math.max(1, Math.round(len / 3));
    for (let i = 0; i < holes; i++) boxC(b, (len * (i + 0.5)) / holes, wh * 0.78, t / 2 - 0.13, 0.45, 0.45, 0.06);
    M.use(b, "roof");
    b.with(() => {
      b.translate(len / 2, 0, 0);
      b.rotateY(HALF_PI);
      gableRoof(b, t + 0.4, 0.7, len, wh, 0.3);
    });
    return;
  }
  // plinth + body
  M.use(b, "base");
  box(b, [0, 0, -t / 2 - 0.25], [len, 0.7, t / 2 + 0.25]);
  M.use(b, "wall");
  box(b, [0, 0.7, -t / 2], [len, wh, t / 2]);
  if (theme === "scifi") {
    M.use(b, "glow");
    box(b, [0, wh - 0.55, t / 2], [len, wh - 0.3, t / 2 + 0.06]);
    M.use(b, "metal");
    const fins = Math.max(1, Math.round(len / 3));
    for (let i = 0; i < fins; i++) {
      b.with(() => {
        b.translate((len * (i + 0.5)) / fins, wh, t / 2 - 0.3);
        taperedBox(b, 0.5, 0.5, 1.2, 0.15, 0.3);
      });
    }
    return;
  }
  // battlements: outer merlons, low inner parapet
  M.use(b, "wall");
  merlonRow(b, 0, len, wh, t / 2 - 0.3, 0.6, 1.0);
  M.use(b, "trim");
  box(b, [0, wh, -t / 2], [len, wh + 0.35, -t / 2 + 0.35]);
  box(b, [0, wh - 0.35, t / 2], [len, wh - 0.1, t / 2 + 0.15]);
  if (style === "gothic") {
    M.use(b, "trim");
    const n = Math.max(1, Math.round(len / 4.5));
    for (let i = 0; i < n; i++) {
      b.with(() => {
        b.translate((len * (i + 0.5)) / n, 0, t / 2);
        loft(b, [
          [[-0.45, 0, 0], [0.45, 0, 0], [0.45, 0, 1.5], [-0.45, 0, 1.5]],
          [[-0.4, wh * 0.85, 0], [0.4, wh * 0.85, 0], [0.4, wh * 0.85, 0.3], [-0.4, wh * 0.85, 0.3]],
        ], { capStart: true, capEnd: true });
        if (b.lod < 2) cone(b, 0.35, 0.9, 4, { y0: wh * 0.85, phase: PI / 4 });
      });
    }
  }
  if (style === "floating-fantasy") {
    M.use(b, "crystal");
    const n = b.lod >= 2 ? 0 : Math.max(1, Math.round(len / 5));
    for (let i = 0; i < n; i++) {
      b.with(() => {
        b.translate((len * (i + 0.5)) / n, wh * 0.45, t / 2 + 0.02);
        b.rotateX(HALF_PI);
        lathe(b, [[0, 0], [0.25, 0.1], [0, 0.45]], 4);
      });
    }
  }
  if (theme === "winter") {
    M.use(b, "snow");
    box(b, [0, wh + 0.35, -t / 2], [len, wh + 0.5, -t / 2 + 0.35]);
  }
}

// ------------------------------------------------------------------------------------------------
// Gatehouse (local: centred at x = 0, through the wall along Z, outer face at z = +d/2)
// ------------------------------------------------------------------------------------------------

export interface GateDims {
  w: number;
  d: number;
  h: number;
  archW: number;
  archH: number;
}

export function gateDims(wh: number, s: number, t: number): GateDims {
  const h = wh * 1.4;
  const archH = Math.max(wh * 0.55, 3.4 * s);
  return { w: Math.max(6.5 * s, 3.2 * s + 3), d: t + 2.4 * s, h: Math.max(h, archH + 1.5 * s), archW: 3.2 * s, archH };
}

/**
 * Clear height of the gate passage (m): the arch collision starts here. Round / pointed arches
 * keep 88 % of the apex (the curved haunches are left to the visual mesh), the Japanese flat
 * timber lintel the full opening. >= 2.99 m at scale 1: avatars (1.8 m) and horses (2.0 m) pass.
 */
export function gateClearance(g: GateDims, style: CastleStyle): number {
  return style === "japanese" ? g.archH : g.archH * 0.88;
}

/** Outer XZ half extents of the gate's solid masonry (piers), gate-local. */
export function gateHalfExtents(g: GateDims, style: CastleStyle): [number, number] {
  return style === "japanese" ? [(g.w + 1.6) / 2, (g.d + 1.2) / 2] : [g.w / 2, g.d / 2];
}

function dedupeRing(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.abs(q[0] - p[0]) > 1e-6 || Math.abs(q[1] - p[1]) > 1e-6) out.push(p);
  }
  const a = out[0]!, z = out[out.length - 1]!;
  if (out.length > 1 && Math.abs(a[0] - z[0]) < 1e-6 && Math.abs(a[1] - z[1]) < 1e-6) out.pop();
  return out;
}

/** Arch outline from left springing over the top to right springing (without the base line). */
function archCrown(outline: [number, number][]): [number, number][] {
  return outline.slice(2).reverse();
}

/** Wall face (w x h, base y = 0) with an arch-shaped passage notched out of its bottom edge. */
function archNotch(w: number, h: number, outline: [number, number][]): [number, number][] {
  const r = Math.abs(outline[0]![0]);
  return dedupeRing([[-w / 2, 0], [-r, 0], ...archCrown(outline), [r, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]]);
}

/** Horseshoe band between an inner and an outer arch outline (the voussoir surround). */
function archBand(inner: [number, number][], outer: [number, number][]): [number, number][] {
  const r = Math.abs(inner[0]![0]), R = Math.abs(outer[0]![0]);
  return dedupeRing([[-R, 0], [-r, 0], ...archCrown(inner), [r, 0], [R, 0], ...archCrown(outer).reverse()]);
}

export function gateMesh(b: MeshBuilder, g: GateDims, look: CastleLook, turrets = true): void {
  const { M, style, theme } = look;
  const r = g.archW / 2;
  if (style === "japanese") {
    // Battered stone piers either side of an open timber-framed passage.
    const [W0, D0] = gateHalfExtents(g, style);
    const W1 = (g.w + 0.6) / 2, D1 = (g.d + 0.3) / 2, hb = g.h * 0.35;
    M.use(b, "base");
    for (const sx of [-1, 1]) {
      const x0 = sx < 0 ? -W0 : r, x1 = sx < 0 ? -r : W0;
      const t0 = sx < 0 ? -W1 : r, t1 = sx < 0 ? -r : W1;
      loft(b, [
        [[x0, 0, -D0], [x1, 0, -D0], [x1, 0, D0], [x0, 0, D0]],
        [[t0, hb, -D1], [t1, hb, -D1], [t1, hb, D1], [t0, hb, D1]],
      ], { capStart: true, capEnd: true });
    }
    M.use(b, "wall");
    const top = g.h * 0.85;
    const lintel = Math.min(top, Math.max(hb, g.archH + 0.45));
    if (lintel > hb) for (const sx of [-1, 1]) box(b, sx < 0 ? [-g.w / 2, hb, -g.d / 2] : [r, hb, -g.d / 2], sx < 0 ? [-r, lintel, g.d / 2] : [g.w / 2, lintel, g.d / 2]);
    box(b, [-g.w / 2, lintel, -g.d / 2], [g.w / 2, top, g.d / 2]);
    M.use(b, "woodDark");
    // heavy timber gate opening (the frame is a close-up detail)
    if (b.lod < 2) box(b, [-r - 0.35, 0, g.d / 2 + 0.25], [-r, g.archH + 0.35, g.d / 2 + 0.65]);
    if (b.lod < 2) box(b, [r, 0, g.d / 2 + 0.25], [r + 0.35, g.archH + 0.35, g.d / 2 + 0.65]);
    box(b, [-r - 0.6, g.archH, g.d / 2 + 0.2], [r + 0.6, g.archH + 0.45, g.d / 2 + 0.7]);
    // the two door leaves stand open against the passage walls
    M.use(b, "door");
    if (b.lod < 2) {
      box(b, [-r, 0, g.d / 2 + 0.6 - r], [-r + 0.08, g.archH - 0.05, g.d / 2 + 0.6]);
      box(b, [r - 0.08, 0, g.d / 2 + 0.6 - r], [r, g.archH - 0.05, g.d / 2 + 0.6]);
    }
    M.use(b, "roof");
    pagodaRoof(b, Math.max(g.w, g.d) * 0.68, g.h * 0.35, g.h * 0.85);
    return;
  }
  const outline = (style === "gothic" ? pointedArchOutline(g.archW, g.archH) : archOutline(g.archW, g.archH, b.seg(6, 3))) as [number, number][];
  // plinth either side of the passage (the passage floor is the ground: no step)
  M.use(b, "base");
  box(b, [-g.w / 2 - 0.3, 0, -g.d / 2 - 0.3], [-r, 0.8, g.d / 2 + 0.3]);
  box(b, [r, 0, -g.d / 2 - 0.3], [g.w / 2 + 0.3, 0.8, g.d / 2 + 0.3]);
  // body: the front face with the arch notched out, extruded through the gatehouse (a real vaulted passage)
  M.use(b, "wall");
  b.with(() => {
    b.translate(0, 0, -g.d / 2);
    extrude(b, archNotch(g.w, g.h, outline), g.d);
  });
  M.use(b, "trim");
  box(b, [-g.w / 2 - 0.2, g.h - 0.4, -g.d / 2 - 0.2], [g.w / 2 + 0.2, g.h, g.d / 2 + 0.2]);
  // voussoir trim around the arch on both faces (an open horseshoe band)
  const outer = (style === "gothic" ? pointedArchOutline(g.archW + 0.9, g.archH + 0.55) : archOutline(g.archW + 0.9, g.archH + 0.45, b.seg(6, 3))) as [number, number][];
  b.with(() => {
    b.translate(0, 0, g.d / 2);
    plate(b, archBand(outline, outer), 0.06);
  });
  b.with(() => {
    b.translate(0, 0, -g.d / 2 - 0.06);
    plate(b, archBand(outline, outer), 0.06);
  });
  // battlements all around
  if (theme !== "scifi") {
    M.use(b, "wall");
    merlonRow(b, -g.w / 2, g.w / 2, g.h, g.d / 2 - 0.3, 0.6, 1.0);
    merlonRow(b, -g.w / 2, g.w / 2, g.h, -g.d / 2 + 0.3, 0.6, 1.0);
  } else {
    M.use(b, "glow");
    box(b, [-g.w / 2, g.h - 0.7, g.d / 2], [g.w / 2, g.h - 0.5, g.d / 2 + 0.06]);
  }
  // heraldic banner above the arch
  if (b.lod < 2) {
    M.use(b, "banner");
    b.with(() => {
      b.translate(0, g.archH + 0.5, g.d / 2 + 0.02);
      extrude(b, [[-0.6, 1.6], [0.6, 1.6], [0.6, 0.35], [0, 0], [-0.6, 0.35]], 0.06);
    });
  }
  if (style === "gothic") {
    M.use(b, "roof");
    b.with(() => {
      b.translate(0, 0, g.d / 2 - 0.4);
      extrude(b, [[-g.w * 0.3, g.h], [g.w * 0.3, g.h], [0, g.h + g.w * 0.45]], 0.5);
    });
  }
  if (turrets) {
    for (const sx of [-1, 1]) {
      b.with(() => {
        b.translate(sx * (g.w / 2), 0, g.d / 2 - 0.2);
        M.use(b, "wall");
        const tr = 1.15;
        cylinder(b, tr * 1.1, tr, 0.8, b.seg(8, 6));
        cylinder(b, tr, tr * 0.95, g.h + 1.4, b.seg(8, 6), { y0: 0.8, capBottom: false });
        M.use(b, "trim");
        cylinder(b, tr * 0.95, tr * 1.15, 0.35, b.seg(8, 6), { y0: g.h + 2.1 });
        if (theme === "scifi") {
          M.use(b, "metal");
          cylinder(b, 0.1, 0.05, 2.2, 5, { y0: g.h + 2.45 });
        } else {
          M.use(b, "roof");
          if (style === "gothic") spire(b, tr * 1.15, 3.6, b.seg(8, 6), g.h + 2.45);
          else if (style === "floating-fantasy") onionDome(b, tr * 1.1, 2.4, b.seg(8, 6), g.h + 2.45);
          else coneRoof(b, tr * 1.35, 2.6, b.seg(8, 6), g.h + 2.45);
          if (theme === "winter") {
            M.use(b, "snow");
            snowCapCone(b, tr * 1.35, 2.6, b.seg(8, 6), g.h + 2.45);
          }
        }
      });
    }
  }
}

/** Portcullis grille (local: bottom centre at the origin, w wide, h tall, in the XY plane). */
export function portcullisMesh(b: MeshBuilder, w: number, h: number, look: CastleLook): void {
  const { M, style, theme } = look;
  M.use(b, style === "japanese" ? "woodDark" : theme === "scifi" ? "glow" : "metal");
  const bars = b.lod >= 2 ? 3 : 5;
  for (let i = 0; i < bars; i++) boxC(b, -w / 2 + (w * (i + 0.5)) / bars, h / 2 + 0.1, 0, 0.14, h - 0.2, 0.1);
  for (const f of b.lod >= 2 ? [0.5] : [0.22, 0.5, 0.78]) boxC(b, 0, h * f, 0, w, 0.14, 0.12);
  // pointed bar ends
  if (b.lod < 1) for (let i = 0; i < bars; i++) b.with(() => {
    b.translate(-w / 2 + (w * (i + 0.5)) / bars, 0.22, 0);
    b.rotateX(PI);
    cone(b, 0.1, 0.22, 4, { phase: PI / 4 });
  });
}

/** Height of a lowered drawbridge deck above the ground it rests on: <= 0.3 m (one step). */
export function drawbridgeLip(s: number): number {
  return Math.min(0.3, 0.1 * s);
}

// ------------------------------------------------------------------------------------------------
// Drawbridge / bridge (local: hinge at origin, deck along +Z, deck top at y = 0)
// ------------------------------------------------------------------------------------------------

export function bridgeMesh(b: MeshBuilder, w: number, len: number, look: CastleLook, chains: boolean, chainTopY: number, rails = false): void {
  const { M, theme } = look;
  M.use(b, theme === "scifi" ? "metal" : "wood");
  planks(b, w, len, 0.3, 0.55, 0.06);
  M.use(b, theme === "scifi" ? "glow" : "woodDark");
  // under-beams (hidden from afar)
  if (b.lod < 2) {
    box(b, [-w / 2 + 0.1, -0.55, 0.1], [-w / 2 + 0.45, -0.3, len - 0.1]);
    box(b, [w / 2 - 0.45, -0.55, 0.1], [w / 2 - 0.1, -0.3, len - 0.1]);
  }
  M.use(b, "metal");
  box(b, [-w / 2 - 0.05, -0.32, len - 0.45], [w / 2 + 0.05, 0.08, len - 0.15]);
  if (rails) {
    M.use(b, "woodDark");
    for (const sx of [-1, 1]) {
      box(b, [sx * w / 2 - 0.12, 0, 0], [sx * w / 2 + 0.12, 0.55, len]);
    }
  }
  if (chains) {
    M.use(b, "metal");
    chain(b, [-w / 2 + 0.2, 0.1, len - 0.3], [-w / 2 + 0.2, chainTopY, -0.2], 5, 0.13);
    chain(b, [w / 2 - 0.2, 0.1, len - 0.3], [w / 2 - 0.2, chainTopY, -0.2], 5, 0.13);
  }
}

export const DRAWBRIDGE_CLOSED_DEG = -82;
export const DRAWBRIDGE_SECONDS = 2.5;

export function drawbridgeClips(part: string): AnimationClip[] {
  return [
    {
      name: "bridge-raise",
      description: "Raise (close) the drawbridge about its hinge (local X).",
      duration: DRAWBRIDGE_SECONDS,
      loop: false,
      tracks: [{ part, type: "rotate", axis: [1, 0, 0], times: [0, DRAWBRIDGE_SECONDS * 0.15, DRAWBRIDGE_SECONDS], anglesDeg: [0, -6, DRAWBRIDGE_CLOSED_DEG] }],
    },
    {
      name: "bridge-lower",
      description: "Lower (open) the drawbridge.",
      duration: DRAWBRIDGE_SECONDS,
      loop: false,
      tracks: [{ part, type: "rotate", axis: [1, 0, 0], times: [0, DRAWBRIDGE_SECONDS * 0.85, DRAWBRIDGE_SECONDS], anglesDeg: [DRAWBRIDGE_CLOSED_DEG, -3, 0] }],
    },
  ];
}

export function drawbridgePart(key: string, parent: string | undefined, position: V3, rotation: Q, w: number, len: number, look: CastleLook, chainTopY: number): PartSpec {
  const closed = qClean(qAxisAngle([1, 0, 0], DRAWBRIDGE_CLOSED_DEG * DEG));
  return {
    key,
    ...(parent ? { parent } : {}),
    name: "Drawbridge",
    type: "structure",
    position,
    rotation,
    mesh: (b) => bridgeMesh(b, w, len, look, true, chainTopY),
    gradient: false,
    collision: boxCollision([w / 2, 0.15, len / 2], [0, -0.15, len / 2]),
    tags: ["drawbridge", "bridge", "hinged", "kinematic", "openable"],
    anchors: { hinge: { position: [0, 0, 0] }, outerEnd: { position: [0, 0, len] } },
    behaviours: [
      behaviour("drawbridge", { axis: [1, 0, 0], openDeg: 0, closedDeg: DRAWBRIDGE_CLOSED_DEG, durationS: DRAWBRIDGE_SECONDS, state: "open", kinematic: true }),
    ],
    extras: { hinge: { axis: [1, 0, 0], pivot: [0, 0, 0] }, poses: { open: { rotation: [0, 0, 0, 1] }, closed: { rotation: closed } }, kinematic: true },
  };
}

// ------------------------------------------------------------------------------------------------
// Keep
// ------------------------------------------------------------------------------------------------

interface KeepGeom {
  w: number;
  d: number;
  h: number;
  /** Turret centre and top (for the pennant), keep-local. */
  turret: V3;
  turretTop: number;
}

function keepMesh(b: MeshBuilder, k: KeepGeom, look: CastleLook, towerH: number, s: number): void {
  const { M, style, theme } = look;
  const use = (bb: MeshBuilder, key: string) => void M.use(bb, key);
  if (style === "japanese") {
    // Tenshu: battered stone base + 3 shrinking plaster tiers, each with a curved roof.
    M.use(b, "base");
    taperedBox(b, k.w + 2.2, k.d + 2.2, k.h * 0.3, k.w, k.d);
    let y = k.h * 0.3;
    let w = k.w * 0.9;
    let d = k.d * 0.9;
    const tierH = Math.max(3.4 * s, (towerH * 1.45 - y) / 3.2);
    for (let i = 0; i < 3; i++) {
      M.use(b, "wall");
      block(b, w, tierH * 0.75, d, y);
      M.use(b, "woodDark");
      if (b.lod < 1) for (let j = -1; j <= 1; j++) boxC(b, j * w * 0.3, y + tierH * 0.45, d / 2 + 0.02, 0.5, 0.6, 0.06);
      M.use(b, "roof");
      pagodaRoof(b, Math.max(w, d) * 0.72, tierH * (i === 2 ? 1.1 : 0.5), y + tierH * 0.7);
      y += tierH;
      w *= 0.78;
      d *= 0.78;
    }
    return;
  }
  if (theme === "scifi") {
    M.use(b, "wall");
    block(b, k.w, k.h, k.d);
    M.use(b, "glow");
    box(b, [-k.w / 2 - 0.04, k.h * 0.45, -k.d / 2 - 0.04], [k.w / 2 + 0.04, k.h * 0.45 + 0.3, k.d / 2 + 0.04]);
    M.use(b, "metal");
    b.with(() => {
      b.translate(0, k.h, 0);
      lathe(b, [[k.w * 0.42, 0], [k.w * 0.4, k.w * 0.15], [k.w * 0.28, k.w * 0.3], [0, k.w * 0.36]], b.seg(10, 6));
    });
    b.with(() => {
      b.translate(k.turret[0], 0, k.turret[2]);
      cylinder(b, 1.2 * s, 0.9 * s, k.turretTop - 3, b.seg(8, 6));
      cylinder(b, 0.15, 0.06, 3, 5, { y0: k.turretTop - 3 });
      M.use(b, "glow");
      b.translate(0, k.turretTop, 0);
      sphere(b, 0.45, 6, 4);
    });
    return;
  }
  // Main block with corbel band, battlements and big windows.
  M.use(b, "base");
  box(b, [-k.w / 2 - 0.35, 0, -k.d / 2 - 0.35], [k.w / 2 + 0.35, 1.0, k.d / 2 + 0.35]);
  M.use(b, "wall");
  box(b, [-k.w / 2, 1.0, -k.d / 2], [k.w / 2, k.h, k.d / 2]);
  M.use(b, "trim");
  box(b, [-k.w / 2 - 0.25, k.h - 0.45, -k.d / 2 - 0.25], [k.w / 2 + 0.25, k.h, k.d / 2 + 0.25]);
  M.use(b, "wall");
  merlonRow(b, -k.w / 2 - 0.25, k.w / 2 + 0.25, k.h, k.d / 2, 0.6, 1.0);
  merlonRow(b, -k.w / 2 - 0.25, k.w / 2 + 0.25, k.h, -k.d / 2, 0.6, 1.0);
  b.with(() => {
    b.rotateY(HALF_PI);
    merlonRow(b, -k.d / 2 + 0.3, k.d / 2 - 0.3, k.h, k.w / 2, 0.6, 1.0);
    merlonRow(b, -k.d / 2 + 0.3, k.d / 2 - 0.3, k.h, -k.w / 2, 0.6, 1.0);
  });
  // windows on front (+Z) and sides
  for (const [yaw, span] of [[0, k.w], [HALF_PI, k.d], [-HALF_PI, k.d]] as [number, number][]) {
    b.with(() => {
      b.rotateY(yaw);
      const off = yaw === 0 ? k.d / 2 : k.w / 2;
      const n = span > 7 ? 2 : 1;
      for (let i = 0; i < n; i++) {
        const x = n === 1 ? 0 : (i - 0.5) * span * 0.45;
        b.with(() => {
          b.translate(x, k.h * 0.55, off);
          archWindow(b, 1.0, 2.1, "window", "trim", use, style === "gothic");
        });
      }
    });
  }
  // door
  M.use(b, "door");
  b.with(() => {
    b.translate(0, 1.0, k.d / 2);
    plate(b, style === "gothic" ? pointedArchOutline(1.8, 2.8) : archOutline(1.8, 2.6, 4), 0.06);
  });
  // gothic: steep roof + rose window
  if (style === "gothic") {
    M.use(b, "roof");
    b.with(() => {
      b.translate(0, 0, 0);
      gableRoof(b, k.w * 0.85, k.w * 0.9, k.d * 0.85, k.h + 0.2, 0.05);
    });
    M.use(b, "window");
    b.with(() => {
      b.translate(0, k.h + k.w * 0.32, k.d * 0.425 + 0.36);
      b.rotateX(HALF_PI);
      cylinder(b, 0.9, 0.9, 0.08, b.seg(8, 6));
    });
  }
  // the tallest turret on a back corner
  b.with(() => {
    b.translate(k.turret[0], 0, k.turret[2]);
    const tr = 1.6 * s;
    const towerLook = look;
    const h = k.turretTop - tr * (style === "gothic" ? 4.2 : style === "floating-fantasy" ? 2.6 : 2.3) * 1.15 - 0.75;
    towerMesh(b, { r: tr, h, shape: "round", look: towerLook, windows: 2, roofScale: 1.15 });
  });
  if (style === "floating-fantasy") {
    M.use(b, "crystal");
    b.with(() => {
      b.translate(-k.w / 2 - 0.4, 0.6, k.d / 2 + 0.4);
      crystalCluster(b, 2.2 * s, 4);
    });
  }
  if (theme === "winter") {
    M.use(b, "snow");
    box(b, [-k.w / 2 - 0.25, k.h, -k.d / 2 - 0.25], [k.w / 2 + 0.25, k.h + 0.15, k.d / 2 + 0.25]);
  }
}

function keepGeom(size: number, wh: number, towerH: number, s: number, style: CastleStyle): KeepGeom {
  const w = size * 0.36;
  const d = size * 0.3;
  const h = style === "gothic" ? wh * 1.6 : wh * 1.9;
  const tr = 1.6 * s;
  const turretTop = Math.max(towerH * 1.3, h + 6 * s) + tr * 2.3;
  return { w, d, h, turret: [w / 2 - 0.2 * s, 0, -d / 2 + 0.2 * s], turretTop };
}

// ------------------------------------------------------------------------------------------------
// Floating rock
// ------------------------------------------------------------------------------------------------

export function floatingRockMesh(b: MeshBuilder, R: number, depth: number, look: CastleLook, grassTop = true): void {
  const { M } = look;
  const n = b.seg(14, 7);
  const levels = [0, 0.18, 0.42, 0.7, 1];
  const radii = [1, 0.93, 0.68, 0.36, 0.02];
  const rings: V3[][] = levels.map((l, i) => {
    const r = R * radii[i]!;
    return ringXZ(n, r, -depth * l, 0).map((p, j) => {
      const k = i === 0 ? 1 : 0.85 + b.rng.float() * 0.3;
      const dy = i === 0 ? 0 : (b.rng.float() - 0.5) * depth * 0.08;
      void j;
      return [p[0] * k, p[1] + dy, p[2] * k] as V3;
    });
  });
  M.use(b, "cliff");
  loft(b, rings, { capStart: false, capEnd: false });
  M.use(b, grassTop ? "grass" : "rock");
  const top = rings[0]!.map((p) => [p[0], 0.01, p[2]] as V3);
  cap(b, top, newell(top)[1] < 0);
  // grass skirt lip
  if (grassTop) {
    loft(b, [top.map((p) => [p[0] * 1.03, 0.01, p[2] * 1.03] as V3), top.map((p) => [p[0] * 1.01, -0.6, p[2] * 1.01] as V3)], {});
  }
  // small orbiting rocks hang below
  M.use(b, "rock");
  for (let i = 0; i < (b.lod >= 2 ? 0 : 3); i++) {
    const a = (TAU * i) / 3 + 0.7;
    b.with(() => {
      b.translate(R * 0.85 * cos(a), -depth * (0.55 + 0.2 * i), R * 0.85 * sin(a));
      blob(b, R * 0.09, b.rng, { subdiv: 0, roughness: 0.4 });
    });
  }
  M.use(b, "crystal");
  b.with(() => {
    b.translate(0, -depth * 0.82, 0);
    b.scale(1, -1, 1);
    crystalCluster(b, R * 0.22, 3);
  });
}

// ------------------------------------------------------------------------------------------------
// Castle recipe
// ------------------------------------------------------------------------------------------------

export const CastleParams = z.strictObject({
  /** Footprint side length in metres (before `scale`). */
  size: z.number().min(14).max(80).default(26),
  towers: z.number().int().min(2).max(8).default(4),
  towerHeight: z.number().min(5).max(40).default(12),
  towerShape: z.enum(["round", "square"]).default("round"),
  wallHeight: z.number().min(3).max(16).default(6),
  style: CastleStyle.default("classic"),
  /** Direction the gate faces (protocol yaw: 0 = +Z, 90 = +X). */
  gateYaw: Yaw.default(0),
  moat: z.boolean().default(true),
  drawbridge: z.boolean().default(true),
  keep: z.boolean().default(true),
  /** Portcullis in the gate passage: raised (open, avatars and horses pass under) or lowered. */
  portcullis: z.enum(["open", "closed"]).default("open"),
  /**
   * Length (m) of a path drawn from the end of the drawbridge outward, draped on the terrain
   * (the worker's placement sets it to the proposed approach ramp). 0 = no path.
   */
  approachLength: z.number().min(0).max(300).default(0),
  /** Uniform size multiplier about the base centre on the ground ("twice as big" = 2). */
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
  wallColour: HexColour.optional(),
  roofColour: HexColour.optional(),
  bannerColour: HexColour.optional(),
});
export type CastleParams = z.output<typeof CastleParams>;

const SLOT_NAMES: Record<string, string> = {
  fl: "Front-left tower",
  fr: "Front-right tower",
  bl: "Back-left tower",
  br: "Back-right tower",
  mb: "Back tower",
  ml: "Left tower",
  mr: "Right tower",
  mf: "Front tower",
};

function rotXZ(p: V3, yawDeg: number): V3 {
  const a = yawDeg * DEG;
  const c = cos(a), s = sin(a);
  // protocol yaw rotation about +Y: (x, z) -> (x cos + z sin, -x sin + z cos)
  return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
}

export function buildCastle(p: CastleParams, _seed: number, ctx: BuildContext = {}): AssetSpec {
  const s = p.scale;
  const pal = palette(p.theme);
  const look: CastleLook = { style: p.style, theme: p.theme, pal, M: castleMats(pal, p.style, p.theme, { wall: p.wallColour, roof: p.roofColour, banner: p.bannerColour }) };
  const size = p.size * s;
  const half = size / 2;
  const wh = p.wallHeight * s;
  const t = 1.8 * s;
  const floating = p.style === "floating-fantasy";
  const lift = floating ? 9 * s : 0;
  const tr = Math.min(Math.max(size * 0.085, 2.1 * s), 4.5 * s) * (p.style === "gothic" ? 0.85 : 1);
  // thick towers: height at most 3.5 x width (spec), roof excluded
  const th = Math.min(p.towerHeight * s, tr * 2 * 3.5, Math.max(wh + 3 * s, p.towerHeight * s));
  const g = gateDims(wh, s, t);
  const parts: PartSpec[] = [];
  const yaw = p.gateYaw;
  const place = (pos: V3): V3 => {
    const r = rotXZ(pos, yaw);
    return [r[0], r[1] + lift, r[2]];
  };
  const turn = (localYaw: number): Q => qClean(qYaw(localYaw + yaw * DEG));

  // Tower slots: corners first, then mids; n = 2/3 favour the gate side, asymmetric.
  const slots: { id: string; x: number; z: number }[] = [
    { id: "fl", x: -half, z: half },
    { id: "fr", x: half, z: half },
    { id: "bl", x: -half, z: -half },
    { id: "br", x: half, z: -half },
    { id: "mb", x: 0, z: -half },
    { id: "ml", x: -half, z: 0 },
    { id: "mr", x: half, z: 0 },
    { id: "mf", x: 0, z: half },
  ];
  const chosen = slots.slice(0, Math.min(p.towers, 7)).map((sl) => sl.id);
  const towerAt = new Set(chosen);
  chosen.forEach((id, i) => {
    const sl = slots.find((x) => x.id === id)!;
    // one tower (the back-right) is a little taller and thicker: never symmetric in all axes
    const big = id === "br" || (chosen.length < 4 && i === chosen.length - 1);
    const r = tr * (big ? 1.12 : 1);
    const h = th * (big ? 1.12 : 1) * (p.style === "japanese" ? 0.75 : 1);
    const o: TowerOpts = { r, h, shape: p.towerShape, look };
    parts.push({
      key: `tower-${id}`,
      name: SLOT_NAMES[id]!,
      type: "structure",
      position: place([sl.x, 0, sl.z]),
      rotation: turn(0),
      mesh: (b) => towerMesh(b, o),
      collision: p.towerShape === "round" && p.style !== "japanese" ? cylinderCollision(r * 1.05, h + 0.75, [0, (h + 0.75) / 2, 0]) : boxCollision([r * 1.1, (h + 0.75) / 2, r * 1.1], [0, (h + 0.75) / 2, 0]),
      tags: ["tower", "castle-part", p.style],
      anchors: { top: { position: [0, towerTopY(o), 0] }, base: { position: [0, 0, 0] } },
    });
  });

  // Walls along the square perimeter, split at mid slots and the gate.
  const perim: { x: number; z: number; id: string }[] = [
    { id: "fl", x: -half, z: half },
    { id: "mf", x: 0, z: half },
    { id: "fr", x: half, z: half },
    { id: "mr", x: half, z: 0 },
    { id: "br", x: half, z: -half },
    { id: "mb", x: 0, z: -half },
    { id: "bl", x: -half, z: -half },
    { id: "ml", x: -half, z: 0 },
  ];
  const gateHalf = g.w / 2;
  let wi = 0;
  const wallNames = ["Front wall (left)", "Front wall (right)", "Right wall", "Right wall (back)", "Back wall (right)", "Back wall (left)", "Left wall (back)", "Left wall"];
  for (let i = 0; i < perim.length; i++) {
    const a = perim[i]!;
    const c = perim[(i + 1) % perim.length]!;
    const segs: [number, number, number, number][] = [];
    if (a.id === "fl") segs.push([a.x, a.z, -gateHalf, a.z]);
    else if (a.id === "mf") segs.push([gateHalf, a.z, c.x, c.z]);
    else segs.push([a.x, a.z, c.x, c.z]);
    for (const [x0, z0, x1, z1] of segs) {
      // trim the ends where towers stand so walls meet tower surfaces
      const dx = x1 - x0, dz = z1 - z0;
      const L0 = Math.sqrt(dx * dx + dz * dz);
      const ux = dx / L0, uz = dz / L0;
      const startTower = towerAt.has(a.id) && !(a.id === "mf");
      const endId = a.id === "fl" ? "gate" : c.id;
      const endTower = endId !== "gate" && towerAt.has(endId);
      const trimA = startTower ? tr * 0.6 : 0;
      const trimB = endTower ? tr * 0.6 : 0;
      const sx = x0 + ux * trimA, sz = z0 + uz * trimA;
      const len = L0 - trimA - trimB;
      if (len < 0.5) continue;
      // local +X along the wall, local +Z outward
      // Yaw theta maps local +X to (cos theta, -sin theta) and local +Z to (-uz, ux) for
      // theta = atan2(-uz, ux). Flip the run direction when +Z would face the courtyard.
      const midx = sx + (ux * len) / 2, midz = sz + (uz * len) / 2;
      let dirx = ux, dirz = uz;
      let start: V3 = [sx, 0, sz];
      if (-uz * midx + ux * midz < 0) {
        dirx = -ux;
        dirz = -uz;
        start = [sx + ux * len, 0, sz + uz * len];
      }
      const yawRad = yawOf(-dirz, dirx);
      const k = `wall-${wi}`;
      const nm = wallNames[i] ?? `Wall ${wi + 1}`;
      wi++;
      parts.push({
        key: k,
        name: nm,
        type: "structure",
        position: place(start),
        rotation: turn(yawRad),
        mesh: (b) => wallMesh(b, len, wh, t, look),
        collision: boxCollision([len / 2, wh / 2, t / 2 + 0.25], [len / 2, wh / 2, 0]),
        tags: ["wall", "castle-part", p.style],
        anchors: { walkway: { position: [len / 2, wh, -0.2] } },
      });
    }
  }

  // Gatehouse + drawbridge
  const gateZ = half;
  const hingeZ = g.d / 2 + 0.02;
  const moatInner = half + tr * 1.3 + 1.2 * s;
  const moatW = 4.5 * s;
  const moatOuter = moatInner + moatW;
  const hasMoat = p.moat && !floating;
  const R = half + tr * 1.6 + 2 * s; // floating rock radius
  const bridgeLen = floating ? R - (gateZ + hingeZ) + 3 * s : hasMoat ? moatOuter - (gateZ + hingeZ) + 1.2 * s : 4 * s;
  const bridgeW = g.archW * 0.95;
  // The gatehouse is an arch: its own collider is the masonry above the clear passage height and
  // two pier colliders flank the passage, so avatars and horses walk through (see gateClearance).
  const clear = gateClearance(g, p.style);
  const [gx, gz] = gateHalfExtents(g, p.style);
  const pr = g.archW / 2;
  parts.push({
    key: "gate",
    name: "Gatehouse",
    type: "structure",
    position: place([0, 0, gateZ]),
    rotation: turn(0),
    mesh: (b) => gateMesh(b, g, look),
    collision: boxCollision([gx, (g.h - clear) / 2, gz], [0, (g.h + clear) / 2, 0]),
    tags: ["gate", "castle-part", "entrance", "arch", p.style],
    anchors: { inside: { position: [0, 0, -g.d / 2 - 1] }, outside: { position: [0, 0, g.d / 2 + 1] } },
  });
  for (const sx of [-1, 1]) {
    const cx = sx * (pr + (gx - pr) / 2);
    parts.push({
      key: sx < 0 ? "gate-pier-l" : "gate-pier-r",
      parent: "gate",
      name: sx < 0 ? "Gate pier (left)" : "Gate pier (right)",
      type: "structure",
      position: [0, 0, 0],
      collision: boxCollision([(gx - pr) / 2, clear / 2, gz], [cx, clear / 2, 0]),
      bounds: { min: [cx - (gx - pr) / 2, 0, -gz], max: [cx + (gx - pr) / 2, clear, gz] },
      tags: ["gate", "castle-part", "collider"],
    });
  }
  // Portcullis in the passage just behind the drawbridge hinge; raised (open) it hangs above the
  // clear height, lowered (closed) it fills the passage.
  const pcW = g.archW * 0.92;
  const pcZ = g.d / 2 - 0.45;
  const pcOpen: V3 = [0, clear, pcZ];
  const pcClosed: V3 = [0, 0, pcZ];
  parts.push({
    key: "portcullis",
    parent: "gate",
    name: p.style === "japanese" ? "Gate grille" : "Portcullis",
    type: "structure",
    position: p.portcullis === "open" ? pcOpen : pcClosed,
    mesh: (b) => portcullisMesh(b, pcW, g.archH, look),
    gradient: false,
    collision: boxCollision([pcW / 2, g.archH / 2, 0.08], [0, g.archH / 2, 0]),
    tags: ["portcullis", "castle-part", "gate", "kinematic", p.portcullis],
  });
  const anchors: Anchors = {};
  const lip = drawbridgeLip(s);
  if (p.drawbridge) {
    // Lowered, the deck rests flat on the ground with its top `lip` (<= 0.3 m) above it at both ends.
    parts.push(drawbridgePart("drawbridge", "gate", [0, lip, hingeZ], [0, 0, 0, 1], bridgeW, bridgeLen, look, g.archH + 0.8));
  }
  const bridgeEnd = gateZ + hingeZ + (p.drawbridge ? bridgeLen : 0);
  const approach = bridgeEnd + 1.5 * s;
  const entrance = place([0, 0, approach]);
  anchors["entrance"] = { position: entrance, rotation: turn(0) };
  anchors["courtyard"] = { position: place([half * 0.35, 0, half * 0.25]) };
  anchors["gateInside"] = { position: place([0, 0, gateZ - g.d / 2 - 1.5]) };
  const pathW = Math.max(2.5, bridgeW + 0.8 * s);
  if (p.approachLength > 0) {
    const ground = groundSampler(ctx);
    const start = bridgeEnd - 0.3 * s;
    const n = Math.max(2, Math.ceil((p.approachLength + 0.3 * s) / 1.0));
    const path: V3[] = [];
    for (let i = 0; i <= n; i++) path.push(place([0, 0.03, start + ((p.approachLength + 0.3 * s) * i) / n]));
    parts.push({
      key: "approach",
      name: "Approach path",
      type: "terrainFeature",
      position: [0, 0, 0],
      mesh: (b) => {
        look.M.use(b, "base");
        ribbonMesh(b, path, pathW, { drape: ground, lift: 0.06, skirt: 0.3, tone: (i) => (i % 2 === 0 ? 1 : 0.93) });
      },
      gradient: false,
      collision: "none",
      tags: ["path", "approach", "castle-part"],
    });
  }

  if (hasMoat) {
    const yW = 0.08;
    parts.push({
      key: "moat",
      name: "Moat",
      type: "water",
      position: place([0, 0, 0]),
      rotation: turn(0),
      mesh: (b) => {
        const { M } = look;
        const ring = (r: number, y: number): V3[] => [[-r, y, -r], [r, y, -r], [r, y, r], [-r, y, r]];
        M.use(b, "water");
        const ri = ring(moatInner, yW), ro = ring(moatOuter, yW);
        for (let i = 0; i < 4; i++) {
          const j = (i + 1) % 4;
          b.quad(ri[i]!, ri[j]!, ro[j]!, ro[i]!);
        }
        M.use(b, "base");
        // curbs leave a gap where the lowered drawbridge crosses (it rests on the ground)
        for (const [r0, r1] of [[moatInner - 0.7 * s, moatInner], [moatOuter, moatOuter + 0.7 * s]] as [number, number][]) {
          squareCurb(b, r0, r1, 0.4 * s, p.drawbridge ? bridgeW / 2 + 0.3 * s : 0);
        }
      },
      gradient: false,
      collision: { shape: { kind: "box", halfExtents: [moatOuter, 0.5, moatOuter], centre: [0, -0.2, 0] }, mode: "trigger", friction: 0.2 },
      tags: ["moat", "water", "castle-part"],
    });
  }

  if (p.keep) {
    const k = keepGeom(size, wh, th, s, p.style);
    const kx = -half * 0.22, kz = -half * 0.3;
    parts.push({
      key: "keep",
      name: p.style === "japanese" ? "Tenshu (keep)" : "Keep",
      type: "structure",
      position: place([kx, 0, kz]),
      rotation: turn(0),
      mesh: (b) => keepMesh(b, k, look, th, s),
      collision: boxCollision([k.w / 2, k.h / 2, k.d / 2], [0, k.h / 2, 0]),
      tags: ["keep", "castle-part", "landmark", p.style],
      anchors: { door: { position: [0, 0, k.d / 2 + 0.5] }, top: { position: [0, k.h, 0] } },
    });
    const flagTop = p.style === "japanese" ? th * 1.25 + 1.0 * s : k.turretTop + 0.3;
    const flagPos: V3 = p.style === "japanese" ? [0, flagTop, 0] : [k.turret[0], flagTop, k.turret[2]];
    parts.push({
      key: "pennant",
      parent: "keep",
      name: "Pennant",
      type: "prop",
      position: flagPos,
      mesh: (b) => pennantPole(b, 3.2 * s, 2.6 * s, 1.1 * s, "metal", "banner", (bb, kk) => void look.M.use(bb, kk)),
      gradient: false,
      collision: "none",
      tags: ["flag", "pennant", "decor"],
    });
    anchors["keepDoor"] = { position: place([kx, 0, kz + k.d / 2 + 0.6]) };
  }

  if (floating) {
    parts.push({
      key: "island",
      name: "Floating rock",
      type: "terrainFeature",
      position: [0, lift, 0],
      mesh: (b) => floatingRockMesh(b, R, lift * 0.95, look),
      gradient: false,
      collision: cylinderCollision(R, 1.2, [0, -0.6, 0]),
      tags: ["island", "floating", "rock", "castle-part"],
      anchors: { surface: { position: [0, 0, 0] } },
    });
  }

  return {
    root: {
      name: p.style === "japanese" ? "Japanese-style castle" : p.style === "gothic" ? "Gothic castle" : floating ? "Floating castle" : "Castle",
      type: "structure",
      tags: ["castle", "landmark", p.style, p.theme],
      anchors,
      collision: "none",
    },
    parts,
    animations: p.drawbridge ? drawbridgeClips("drawbridge") : [],
    extras: {
      gateYaw: yaw,
      footprint: size,
      lift,
      /** Walkable width an approach ramp to the entrance should have (m). */
      approachWidth: Math.round((pathW + 1.5) * 1000) / 1000,
      /** Translation poses of sliding parts (parent-local), for tools that pose open / closed. */
      partPoses: { portcullis: { open: { position: pcOpen }, closed: { position: pcClosed } } },
    },
  };
}

export const castleRecipe = defineRecipe({
  kind: "castle",
  version: 1,
  title: "Castle",
  description: "Walled castle with towers, gatehouse, keep, optional moat and hinged drawbridge. Every part is its own entity.",
  tags: ["castle", "fortress", "landmark", "medieval", "towers", "walls", "drawbridge", "moat", "keep"],
  budgetClass: "landmark",
  params: CastleParams,
  build: (p, seed, ctx) => buildCastle(p, seed, ctx),
  examples: {
    classic: {},
    gothic: { style: "gothic", towerShape: "round", towers: 5 },
    japanese: { style: "japanese", towers: 4, moat: true },
    floating: { style: "floating-fantasy", towers: 4 },
    square: { towerShape: "square", towers: 6, size: 32, gateYaw: 90 },
    scifi: { theme: "scifi" },
    winter: { theme: "winter", style: "gothic" },
  },
});

// ------------------------------------------------------------------------------------------------
// Standalone tower, gate, wall, bridge
// ------------------------------------------------------------------------------------------------

export const TowerParams = z.strictObject({
  radius: z.number().min(0.8).max(8).default(2.4),
  height: z.number().min(3).max(40).default(10),
  shape: z.enum(["round", "square"]).default("round"),
  style: CastleStyle.default("classic"),
  battlements: z.boolean().default(false),
  pennant: z.boolean().default(false),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
  roofColour: HexColour.optional(),
  wallColour: HexColour.optional(),
});

export const towerRecipe = defineRecipe({
  kind: "tower",
  version: 1,
  title: "Tower",
  description: "Standalone castle tower (round or square) with roof, windows and optional pennant.",
  tags: ["tower", "castle", "structure", "turret", "lookout"],
  budgetClass: "building",
  params: TowerParams,
  build: (p) => {
    const s = p.scale;
    const pal = palette(p.theme);
    const look: CastleLook = { style: p.style, theme: p.theme, pal, M: castleMats(pal, p.style, p.theme, { roof: p.roofColour, wall: p.wallColour }) };
    const r = p.radius * s;
    const h = Math.min(p.height * s, r * 2 * 3.5);
    const o: TowerOpts = { r, h, shape: p.shape, look, battlements: p.battlements };
    const parts: PartSpec[] = [];
    if (p.pennant) {
      parts.push({
        key: "pennant",
        name: "Pennant",
        type: "prop",
        position: [0, towerRoofApex(o) - 0.2, 0],
        mesh: (b) => pennantPole(b, 2.2 * s, 1.8 * s, 0.8 * s, "metal", "banner", (bb, kk) => void look.M.use(bb, kk)),
        gradient: false,
        collision: "none",
        tags: ["flag", "pennant"],
      });
    }
    return {
      root: {
        name: "Tower",
        type: "structure",
        mesh: (b) => towerMesh(b, o),
        collision: cylinderCollision(r * 1.05, h + 0.75, [0, (h + 0.75) / 2, 0]),
        tags: ["tower", p.style],
        anchors: { top: { position: [0, towerTopY(o), 0] }, door: { position: [0, 0, r + 0.5] } },
      },
      parts,
      animations: p.pennant ? [{ name: "flag-wave", duration: 2, loop: true, tracks: [{ part: "pennant", type: "swing", axis: [0, 1, 0], amplitudeDeg: 12, period: 2 }] }] : [],
    };
  },
  examples: { round: {}, square: { shape: "square", battlements: true }, little: { radius: 1.4, height: 6, pennant: true }, gothic: { style: "gothic" } },
});

export const GateParams = z.strictObject({
  wallHeight: z.number().min(3).max(16).default(6),
  style: CastleStyle.default("classic"),
  turrets: z.boolean().default(true),
  drawbridge: z.boolean().default(false),
  bridgeLength: z.number().min(2).max(30).default(6),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const gateRecipe = defineRecipe({
  kind: "gate",
  version: 1,
  title: "Gatehouse",
  description: "Castle gatehouse with dark arch, portcullis, banner and two flanking turrets; optional drawbridge.",
  tags: ["gate", "gatehouse", "entrance", "castle", "arch", "portcullis"],
  budgetClass: "building",
  params: GateParams,
  build: (p) => {
    const s = p.scale;
    const pal = palette(p.theme);
    const look: CastleLook = { style: p.style, theme: p.theme, pal, M: castleMats(pal, p.style, p.theme) };
    const g = gateDims(p.wallHeight * s, s, 1.8 * s);
    const parts: PartSpec[] = [];
    const len = p.bridgeLength * s;
    const clear = gateClearance(g, p.style);
    const [gx, gz] = gateHalfExtents(g, p.style);
    const pr = g.archW / 2;
    for (const sx of [-1, 1]) {
      const cx = sx * (pr + (gx - pr) / 2);
      parts.push({
        key: sx < 0 ? "pier-l" : "pier-r",
        name: sx < 0 ? "Gate pier (left)" : "Gate pier (right)",
        type: "structure",
        collision: boxCollision([(gx - pr) / 2, clear / 2, gz], [cx, clear / 2, 0]),
        bounds: { min: [cx - (gx - pr) / 2, 0, -gz], max: [cx + (gx - pr) / 2, clear, gz] },
        tags: ["gate", "collider"],
      });
    }
    parts.push({
      key: "portcullis",
      name: p.style === "japanese" ? "Gate grille" : "Portcullis",
      type: "structure",
      position: [0, clear, g.d / 2 - 0.45],
      mesh: (b) => portcullisMesh(b, g.archW * 0.92, g.archH, look),
      gradient: false,
      collision: boxCollision([(g.archW * 0.92) / 2, g.archH / 2, 0.08], [0, g.archH / 2, 0]),
      tags: ["portcullis", "gate", "open"],
    });
    if (p.drawbridge) parts.push(drawbridgePart("drawbridge", undefined, [0, drawbridgeLip(s), g.d / 2 + 0.02], [0, 0, 0, 1], g.archW * 0.95, len, look, g.archH + 0.8));
    const approach = g.d / 2 + (p.drawbridge ? len : 0) + 1.5 * s;
    return {
      root: {
        name: "Gatehouse",
        type: "structure",
        mesh: (b) => gateMesh(b, g, look, p.turrets),
        collision: boxCollision([gx, (g.h - clear) / 2, gz], [0, (g.h + clear) / 2, 0]),
        tags: ["gate", p.style],
        anchors: { entrance: { position: [0, 0, approach], rotation: [0, 0, 0, 1] }, inside: { position: [0, 0, -g.d / 2 - 1] } },
      },
      parts,
      animations: p.drawbridge ? drawbridgeClips("drawbridge") : [],
    };
  },
  examples: { classic: {}, drawbridge: { drawbridge: true }, japanese: { style: "japanese" } },
});

export const WallParams = z.strictObject({
  length: z.number().min(1).max(60).default(12),
  height: z.number().min(1.5).max(16).default(5),
  thickness: z.number().min(0.4).max(5).default(1.8),
  style: CastleStyle.default("classic"),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const wallRecipe = defineRecipe({
  kind: "wall",
  version: 1,
  title: "Wall segment",
  description: "Straight castle wall segment with battlements (local +X along the wall, outer face +Z).",
  tags: ["wall", "castle", "battlements", "barrier", "fortification"],
  budgetClass: "building",
  params: WallParams,
  build: (p) => {
    const s = p.scale;
    const pal = palette(p.theme);
    const look: CastleLook = { style: p.style, theme: p.theme, pal, M: castleMats(pal, p.style, p.theme) };
    const len = p.length * s, h = p.height * s, t = p.thickness * s;
    return {
      root: {
        name: "Wall",
        type: "structure",
        mesh: (b) => b.with(() => (b.translate(-len / 2, 0, 0), wallMesh(b, len, h, t, look))),
        collision: boxCollision([len / 2, h / 2, t / 2 + 0.25], [0, h / 2, 0]),
        tags: ["wall", p.style],
        anchors: { left: { position: [-len / 2, 0, 0] }, right: { position: [len / 2, 0, 0] }, walkway: { position: [0, h, -0.2] } },
      },
      parts: [],
    };
  },
  examples: { classic: {}, gothic: { style: "gothic" }, japanese: { style: "japanese" } },
});

export const BridgeParams = z.strictObject({
  variant: z.enum(["drawbridge", "plank", "stone"]).default("drawbridge"),
  length: z.number().min(2).max(40).default(7),
  width: z.number().min(1).max(10).default(3.2),
  scale: Scale.default(1),
  theme: ThemeSchema.default("medieval"),
});

export const bridgeRecipe = defineRecipe({
  kind: "bridge",
  version: 1,
  title: "Bridge / drawbridge",
  description: "Standalone bridge: hinged drawbridge (open/closed poses, kinematic collider), plank footbridge or stone arch bridge.",
  tags: ["bridge", "drawbridge", "crossing", "river", "moat", "hinged"],
  budgetClass: "building",
  params: BridgeParams,
  build: (p): AssetSpec => {
    const s = p.scale;
    const pal = palette(p.theme);
    const look: CastleLook = { style: "classic", theme: p.theme, pal, M: castleMats(pal, "classic", p.theme) };
    const len = p.length * s, w = p.width * s;
    if (p.variant === "drawbridge") {
      return {
        root: {
          name: "Drawbridge frame",
          type: "structure",
          mesh: (b) => {
            look.M.use(b, "woodDark");
            for (const sx of [-1, 1]) {
              box(b, [sx * (w / 2 + 0.15) - 0.2, 0, -0.5], [sx * (w / 2 + 0.15) + 0.2, 3.6 * s, -0.1]);
            }
            box(b, [-w / 2 - 0.4, 3.4 * s, -0.5], [w / 2 + 0.4, 3.8 * s, -0.1]);
          },
          collision: "none",
          tags: ["drawbridge"],
          anchors: { entrance: { position: [0, 0, len + 1.5 * s], rotation: [0, 0, 0, 1] }, back: { position: [0, 0, -1] } },
        },
        parts: [drawbridgePart("drawbridge", undefined, [0, 0.02, 0], [0, 0, 0, 1], w, len, look, 3.4 * s)],
        animations: drawbridgeClips("drawbridge"),
      };
    }
    if (p.variant === "plank") {
      return {
        root: {
          name: "Plank bridge",
          type: "structure",
          mesh: (b) => {
            b.with(() => {
              b.translate(0, 0.35, -len / 2);
              bridgeMesh(b, w, len, look, false, 0, true);
            });
            look.M.use(b, "woodDark");
            for (const z of [-len / 2 + 0.3, len / 2 - 0.3]) for (const sx of [-1, 1]) boxC(b, sx * (w / 2 + 0.1), 0.1, z, 0.3, 1.4, 0.3);
          },
          collision: boxCollision([w / 2, 0.3, len / 2], [0, 0.2, 0]),
          tags: ["bridge", "wood"],
          anchors: { endA: { position: [0, 0.35, -len / 2] }, endB: { position: [0, 0.35, len / 2] } },
        },
        parts: [],
      };
    }
    return {
      root: {
        name: "Stone bridge",
        type: "structure",
        mesh: (b) => {
          const rise = Math.min(1.6 * s, len * 0.15);
          const n = b.seg(8, 4);
          look.M.use(b, "wall");
          // arched deck: profile in YZ extruded along X
          const top: [number, number][] = [];
          for (let i = 0; i <= n; i++) {
            const z = -len / 2 + (len * i) / n;
            const u = (2 * z) / len;
            top.push([z, rise * (1 - u * u) + 0.6]);
          }
          const under: [number, number][] = [];
          for (let i = n; i >= 0; i--) {
            const z = -len / 2 + 0.8 + ((len - 1.6) * i) / n;
            const u = (2 * z) / (len - 1.6);
            under.push([z, Math.max(0, rise * 0.85 * (1 - u * u) - 0.3)]);
          }
          const outline = [[-len / 2, 0] as [number, number], ...top.map(([z, y]) => [z, y] as [number, number]), [len / 2, 0] as [number, number], ...under];
          b.with(() => {
            b.rotateY(-HALF_PI);
            b.translate(0, 0, -w / 2);
            extrude(b, outline.map(([z, y]) => [z, y]), w);
          });
          look.M.use(b, "trim");
          for (const sx of [-1, 1]) {
            b.with(() => {
              b.rotateY(-HALF_PI);
              b.translate(0, 0, sx > 0 ? w / 2 - 0.35 : -w / 2);
              extrude(b, [...top.map(([z, y]) => [z, y + 0.55] as [number, number]), ...[...top].reverse().map(([z, y]) => [z, y] as [number, number])], 0.35);
            });
          }
        },
        collision: boxCollision([w / 2, 0.6, len / 2], [0, 0.6, 0]),
        tags: ["bridge", "stone"],
        anchors: { endA: { position: [0, 0.6, -len / 2] }, endB: { position: [0, 0.6, len / 2] } },
      },
      parts: [],
    };
  },
  examples: { drawbridge: {}, plank: { variant: "plank", length: 8 }, stone: { variant: "stone", length: 12, width: 4 } },
});

/** Square ring of four boxes between half-sizes r0 and r1 (moat curbs); `gap` opens the +Z side around x = 0. */
function squareCurb(b: MeshBuilder, r0: number, r1: number, h: number, gap = 0): void {
  if (gap > 0) {
    box(b, [-r1, 0, r0], [-gap, h, r1]);
    box(b, [gap, 0, r0], [r1, h, r1]);
  } else box(b, [-r1, 0, r0], [r1, h, r1]);
  box(b, [-r1, 0, -r1], [r1, h, -r0]);
  box(b, [r0, 0, -r0], [r1, h, r0]);
  box(b, [-r1, 0, -r0], [-r0, h, r0]);
}
