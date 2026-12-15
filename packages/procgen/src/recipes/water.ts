/**
 * Water features: a real waterfall (curved falling sheet / curtain / strands with volume, foam at
 * the lip and the impact, a splash pool with ripples and rim rocks, mist) and the reusable
 * `drawFall` used by the floating island to pour water off its edge into the air.
 *
 * Material keys are part of the client contract: `waterFlow` (falling water) and `foam` scroll on
 * the client by material name; `pool` is still water, `mist` (and the fainter `mistFade`,
 * `mistFaint`) are translucent puffs.
 */
import { z } from "zod";
import { createRng, derive, type Rng } from "@buildparty/simulation";
import { MeshBuilder } from "../mesh/builder.js";
import { annulus, blob, cap, cylinder, loft, newell, triOut, tube } from "../mesh/primitives.js";
import type { V3 } from "../mesh/types.js";
import { cos, sin, PI, TAU } from "../util/dmath.js";
import { defineRecipe } from "./define.js";
import { Mats } from "./kit.js";
import { type Theme, Theme as ThemeSchema, matte, palette, translucent } from "./palette.js";
import { decorMesh } from "./decor.js";
import type { AssetSpec, PartSpec } from "./types.js";

export const WATERFALL_FLOWS = ["sheet", "curtain", "strands"] as const;
export const WATERFALL_BASES = ["pool", "mist", "none"] as const;
export type WaterfallFlow = (typeof WATERFALL_FLOWS)[number];
export type WaterfallBase = (typeof WATERFALL_BASES)[number];

/** Water materials (fixed colours: water does not take entity colour slots). */
export function waterMats(theme: Theme): Mats {
  const pal = palette(theme);
  return new Mats({
    waterFlow: translucent(null, theme === "winter" ? "#B8E8F8" : "#8ED8F2", 0.8),
    foam: matte(null, "#F4FBFF"),
    pool: translucent(null, theme === "underwater" ? "#4FC8C0" : "#3FAFCB", 0.78),
    ripple: translucent(null, "#E6FAFF", 0.55),
    mist: translucent(null, "#F4F8FF", 0.35),
    mistFade: translucent(null, "#F4F8FF", 0.2),
    mistFaint: translucent(null, "#F4F8FF", 0.1),
    rock: matte("detailColour", pal.rock),
    rockShade: matte("detailColour", pal.rockShade),
    cliff: matte("wallColour", pal.cliff),
    cliffShade: matte("wallColour", mix(pal.cliff, pal.rockShade, 0.45)),
    grass: matte("foliageColour", theme === "winter" ? pal.snow : pal.grass),
    moss: matte("foliageColour", "#78B04A"),
  });
}

function mix(a: string, c: string, t: number): string {
  const p = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  let out = "#";
  for (let i = 0; i < 3; i++) out += Math.round(p(a, i) + (p(c, i) - p(a, i)) * t).toString(16).padStart(2, "0").toUpperCase();
  return out;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const smooth = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const L = (b: MeshBuilder, l0: number, l1: number, l2: number): number => (b.lod <= 0 ? l0 : b.lod === 1 ? l1 : l2);

export interface FallOptions {
  height: number;
  width: number;
  flow: WaterfallFlow;
  base: WaterfallBase;
  /** Draw the white roll of water at the lip (default true). */
  lipFoam?: boolean;
}

/** Horizontal distance the water travels from the lip to the impact (m). */
export function fallReach(height: number): number {
  return clamp(0.14 * height + 0.5, 0.8, 4.0);
}

/**
 * The falling water with the lip at the local origin, falling to y = -height and arcing out towards
 * +Z (impact at z = `fallReach(height)`). Volume: front, back and side faces per strand, rounded
 * strand cross-sections, light/dark vertical banding, white water at the lip (and at the bottom
 * over a pool). base = "pool": foam ring, churn and mist at the impact; base = "mist": the strands
 * thin out and end in fading translucent puffs.
 */
export function drawFall(b: MeshBuilder, M: Mats, o: FallOptions): void {
  const H = o.height, W = o.width;
  const reach = fallReach(H);
  const mist = o.base === "mist";
  const pool = o.base === "pool";
  const ny = L(b, 11, 7, 5);
  const strands = o.flow === "sheet" ? 1 : o.flow === "curtain" ? clamp(Math.round(W / 1.1), 3, 5) : clamp(Math.round(W / 1.4), 3, 5);
  const sub = o.flow === "sheet" ? L(b, 8, 5, 3) : L(b, 2, 2, 1);
  const rows: number[] = [];
  for (let k = 0; k <= ny; k++) {
    const t = k / ny;
    rows.push(t * (0.3 + 0.7 * t));
  }
  const zc = (s: number): number => reach * Math.sqrt(s) + 0.25 * sin(PI * s) * (o.flow === "sheet" ? 1 : 0.5);
  const th = (s: number): number => (o.flow === "sheet" ? 0.16 + 0.32 * s : 0.22 + 0.24 * s) * (mist ? 1 - 0.55 * smooth(0.55, 1, s) : 1);
  const widen = (s: number): number => 1 + 0.12 * s;
  for (let j = 0; j < strands; j++) {
    const c0 = strands === 1 ? 0 : -W / 2 + (W * (j + 0.5)) / strands;
    const ph = b.rng.float() * TAU;
    // over a pool every strand reaches the water; falling into the air they break up early
    const len = mist ? 0.74 + b.rng.float() * 0.1 : 1;
    const rowNoise = rows.map(() => b.rng.float() - 0.5);
    const hw0 = W / (2 * strands);
    const hwAt = (s: number): number => {
      let f = 1;
      if (o.flow === "curtain") f = 1.04 - 0.5 * smooth(0.3, 1, s);
      if (o.flow === "strands") f = 0.8 - 0.35 * s;
      if (mist) f *= 1 - 0.55 * smooth(0.45, 0.85, s);
      return hw0 * widen(s) * f;
    };
    const xcAt = (s: number): number => c0 * widen(s) + (o.flow === "sheet" ? 0 : 0.14 * sin(5 * s + ph) * s);
    const front: V3[][] = [], back: V3[][] = [];
    rows.forEach((s0, k) => {
      const s = s0 * len;
      const wob = k === 0 ? 0 : rowNoise[k]!;
      const y = -H * s, z = zc(s) + wob * 0.08, t = th(s), hw = hwAt(s) * (1 + wob * 0.1), xc = xcAt(s);
      const fr: V3[] = [], bk: V3[] = [];
      for (let i = 0; i <= sub; i++) {
        const u = -1 + (2 * i) / sub;
        const round = o.flow === "sheet" ? 0.3 : o.flow === "curtain" ? 0.2 + 0.45 * smooth(0.2, 0.7, s) : 0.6;
        const bulge = 1 - round * u * u;
        const x = xc + u * hw;
        fr.push([x, y, z + (t / 2) * bulge]);
        bk.push([x, y, z - (t / 2) * bulge]);
      }
      front.push(fr);
      back.push(bk);
    });
    for (let k = 0; k < ny; k++) {
      const sm = ((rows[k]! + rows[k + 1]!) / 2) * len;
      const white = k === 0 || (pool && sm > 0.9);
      const c: V3 = [xcAt(sm), -H * sm, zc(sm)];
      for (let i = 0; i < sub; i++) {
        M.use(b, white ? "foam" : "waterFlow");
        if (!white) b.grey((i + j * sub) % 2 ? 0.8 : k % 3 === 1 ? 0.95 : 1);
        const f0 = front[k]![i]!, f1 = front[k]![i + 1]!, f2 = front[k + 1]![i + 1]!, f3 = front[k + 1]![i]!;
        const jj = b.nextJitter();
        triOut(b, f0, f1, f2, c, jj);
        triOut(b, f0, f2, f3, c, jj);
        if (b.lod < 2 || strands > 1) {
          const b0 = back[k]![i]!, b1 = back[k]![i + 1]!, b2 = back[k + 1]![i + 1]!, b3 = back[k + 1]![i]!;
          triOut(b, b0, b1, b2, c, jj);
          triOut(b, b0, b2, b3, c, jj);
        }
      }
      // closing side faces at the strand edges
      for (const i of [0, sub]) {
        const a = front[k]![i]!, d = front[k + 1]![i]!, e = back[k + 1]![i]!, g = back[k]![i]!;
        const jj = b.nextJitter();
        triOut(b, a, d, e, c, jj);
        triOut(b, a, e, g, c, jj);
      }
    }
    // strand ends breaking into drops
    if (mist && b.lod < 2) {
      M.use(b, "waterFlow");
      const drops = L(b, 3, 2, 0);
      for (let d = 0; d < drops; d++) {
        const s = len + 0.04 + d * 0.035;
        const r = hwAt(len) * (0.55 - d * 0.12) + 0.05;
        b.with(() => (b.translate(xcAt(s) + (b.rng.float() - 0.5) * hw0, -H * s, zc(s)), b.scale(1, 1.6, 1), blob(b, r, b.rng, { subdiv: 0, roughness: 0.2 })));
      }
    }
  }
  b.grey(1);
  if (o.lipFoam !== false) {
    // white roll of water spilling over the lip
    M.use(b, "foam");
    tube(b, [[-W / 2 - 0.05, 0.02, 0.0], [W / 2 + 0.05, 0.02, 0.0]], [0.17, 0.17], L(b, 6, 5, 4), true);
    if (b.lod < 2) {
      const n = L(b, clamp(Math.round(W / 0.8), 4, 8), 3, 0);
      for (let i = 0; i < n; i++) {
        const x = -W / 2 + (W * (i + 0.5)) / n + (b.rng.float() - 0.5) * 0.3;
        b.with(() => (b.translate(x, 0.08 + b.rng.float() * 0.06, 0.1 + b.rng.float() * 0.12), blob(b, 0.24 + b.rng.float() * 0.12, b.rng, { subdiv: 0, roughness: 0.35, stretch: [1.4, 0.75, 1.1] })));
      }
    }
  }
  const zi = zc(1);
  if (pool) {
    // churning white water where the fall hits the pool
    b.with(() => {
      b.translate(0, -H, zi);
      M.use(b, "foam");
      b.with(() => (b.scale((W * 0.62 + 0.5) / 1.0, 1, 1.0), annulus(b, 0.55, 1.0, L(b, 12, 9, 6), 0.075)));
      const n = L(b, clamp(Math.round(W / 0.8), 4, 8), 4, 2);
      for (let i = 0; i < n; i++) {
        const x = -W * 0.55 + (W * 1.1 * (i + 0.5)) / n;
        b.with(() => (b.translate(x, 0.12, (b.rng.float() - 0.5) * 0.6), blob(b, 0.35 + b.rng.float() * 0.25, b.rng, { subdiv: 0, roughness: 0.35, stretch: [1.2, 0.55, 1] })));
      }
      M.use(b, "mist");
      const m = L(b, 5, 3, 2);
      for (let i = 0; i < m; i++) {
        const x = (i - (m - 1) / 2) * (W / Math.max(1, m - 1)) * 0.9;
        const r = 0.7 + b.rng.float() * 0.5 + W * 0.06;
        b.with(() => (b.translate(x, 0.7 + (i % 2) * 0.6, 0.3 + (b.rng.float() - 0.5) * 0.6), blob(b, r, b.rng, { subdiv: b.lod === 0 && i % 2 === 1 ? 1 : 0, roughness: 0.25, stretch: [1.1, 0.8, 1] })));
      }
    });
  } else if (mist) {
    // the water breaks up into spray that fades out: three layers of thinning puffs
    const layers: [string, number, number, number][] = [["mist", 0.79, 0.2, 0.8], ["mistFade", 0.87, 0.5, 1.1], ["mistFaint", 0.95, 0.85, 1.45]];
    const per = L(b, 4, 3, 2);
    for (const [mat, ys, spread, rs] of layers) {
      if (b.lod >= 2 && mat === "mistFaint") continue;
      M.use(b, mat);
      for (let i = 0; i < per; i++) {
        const x = (i - (per - 1) / 2) * ((W * (1 + spread)) / Math.max(1, per - 1)) * 0.8;
        const r = (0.4 + W * 0.12 + H * 0.025) * rs * (0.85 + b.rng.float() * 0.3);
        b.with(() => (b.translate(x, -H * ys, zc(ys) + 0.3 * spread + (b.rng.float() - 0.5) * 0.5), blob(b, r, b.rng, { subdiv: b.lod === 0 ? 1 : 0, roughness: 0.3, stretch: [1.15, 0.85, 1] })));
      }
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Waterfall recipe
// ------------------------------------------------------------------------------------------------

export const WaterfallParams = z.strictObject({
  height: z.number().min(3).max(40).default(10),
  width: z.number().min(1.5).max(16).default(4),
  flow: z.enum(WATERFALL_FLOWS).default("sheet"),
  base: z.enum(WATERFALL_BASES).default("pool"),
  lip: z.enum(["cliff", "none"]).default("cliff"),
  theme: ThemeSchema.default("medieval"),
});

interface RockSpot {
  x: number;
  z: number;
  r: number;
  sy: number;
}

function noiseRing(rng: Rng, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(rng.float());
  return out;
}

export const waterfallRecipe = defineRecipe({
  kind: "waterfall",
  version: 1,
  title: "Waterfall",
  description:
    "Waterfall: a curved falling sheet / curtain / strands with volume and foam, pouring from a stream channel over a stratified rock cliff into a splash pool with ripples, rim rocks and mist (base 'mist' for water falling into the air). Root at the pool centre on the ground; the lip is `height` m up behind it.",
  tags: ["waterfall", "water", "flowing-water", "cascade", "falls", "cliff", "pool", "river", "nature", "landmark"],
  budgetClass: "building",
  params: WaterfallParams,
  build: (p, seed): AssetSpec => {
    const M = waterMats(p.theme);
    const rng = createRng(derive(seed, "waterfall"));
    const H = p.height, W = p.width;
    const reach = fallReach(H);
    const pool = p.base === "pool";
    const Rp = pool ? Math.max(W * 0.75 + 1.4, 2.8) : Math.max(W * 0.6, 2);
    const zImpact = pool ? -Rp * 0.3 : 0;
    const lipZ = zImpact - (reach + 0.25 * 0);
    const cliff = p.lip === "cliff";
    const Wc = W + 5;
    const depthC = 3.6;
    const zFront = lipZ - 0.12;

    // pool outline and rim rocks (shared by mesh and collision)
    const pn = 14;
    const pNoise = noiseRing(rng, pn);
    const rocks: RockSpot[] = [];
    if (pool) {
      const n = 11;
      for (let i = 0; i < n; i++) {
        // all round the rim, except under the cliff
        const a = (TAU * i) / n + 0.3;
        const rr = Rp * (1.02 + rng.float() * 0.08);
        const x = rr * cos(a), zz = rr * sin(a) * 0.9;
        if (cliff && zz < zFront + 1.6 && Math.abs(x) > W / 2 - 0.5) continue;
        if (cliff && zz < zFront + 0.6) continue;
        rocks.push({ x, z: zz, r: 0.38 + rng.float() * 0.45, sy: 0.65 + rng.float() * 0.3 });
      }
      // two boulders breaking the surface near the impact
      rocks.push({ x: W * 0.62 + 0.4, z: zImpact + 0.9, r: 0.55, sy: 0.7 });
      rocks.push({ x: -W * 0.55 - 0.5, z: zImpact + 1.4, r: 0.45, sy: 0.6 });
    }

    const parts: PartSpec[] = [];
    const collisionMeshes: Record<string, { positions: number[]; indices: number[] }> = {};

    if (cliff) {
      const layers = clamp(Math.ceil((H + 0.2) / 2.1), 2, 9);
      const lNoise = Array.from({ length: layers + 1 }, () => noiseRing(rng, 12));
      const yAt = (k: number): number => (k === 0 ? -0.4 : k === layers ? H : (k * H) / layers + (lNoise[k]![0]! - 0.5) * 0.6);
      parts.push({
        key: "cliff",
        name: "Cliff",
        type: "terrainFeature",
        mesh: (b) => {
          const ringAt = (k: number, y: number, inset: number): V3[] => {
            // wraps round the pool like an amphitheatre: wider and deeper at the foot, the face
            // behind the water undercut so the fall arcs clear of the rock
            const f = 1 - Math.max(0, y) / H;
            const hw = (Wc / 2) * (1 + 0.3 * f);
            const zf = zFront - 0.55 * f - inset;
            const zb = zFront - depthC - 1.8 * f;
            const sh = zf + 0.7 + 0.8 * f;
            const pts: [number, number, number][] = [
              [-hw * 0.85, zb, 0.7], [-hw - 0.2, (zf + zb) / 2, 0.7], [-hw, sh - 0.4, 0.6], [-W / 2 - 1.3, sh, 0.5], [-W / 2 - 0.45, zf + 0.15, 0.2], [-W / 5, zf, 0.15],
              [W / 5, zf, 0.15], [W / 2 + 0.45, zf + 0.15, 0.2], [W / 2 + 1.3, sh, 0.5], [hw, sh - 0.4, 0.6], [hw + 0.2, (zf + zb) / 2, 0.7], [hw * 0.85, zb, 0.7],
            ];
            const nz = lNoise[k]!;
            return pts.map(([x, zz, a], i) => [x + (nz[i]! - 0.5) * a, y, zz + (nz[(i + 5) % 12]! - 0.5) * a] as V3);
          };
          for (let k = 0; k < layers; k++) {
            const y0 = yAt(k), y1 = yAt(k + 1);
            M.use(b, k % 2 ? "cliffShade" : "cliff");
            // each stratum: slightly flared lower edge, inset upper edge, flat ledge on top
            const lo = ringAt(k, y0, k % 2 ? -0.1 : 0.15);
            const hi = ringAt(k, y1, k % 2 ? 0.05 : 0.3);
            loft(b, [lo, hi], { capEnd: true, concaveCaps: true });
          }
          // boulders piled at the foot of the cliff on both sides of the pool
          if (b.lod < 2) {
            M.use(b, "rockShade");
            for (const s of [-1, 1]) {
              for (let i = 0; i < L(b, 2, 1, 0); i++) {
                const x = s * (W / 2 + 2.0 + i * 1.3), zz = zFront + 1.4 - i * 0.6;
                b.with(() => (b.translate(x, 0.3, zz), blob(b, 1.0 - i * 0.25, b.rng, { subdiv: b.lod === 0 ? 1 : 0, roughness: 0.3, stretch: [1.2, 0.85, 1], floor: 0.45 })));
              }
            }
          }
          // banks of the stream channel on top and the stream itself
          const chanLen = depthC - 0.4;
          M.use(b, "rockShade");
          for (const s of [-1, 1]) {
            const n = L(b, 3, 2, 1);
            for (let i = 0; i < n; i++) {
              const zz = zFront - 0.4 - (i * chanLen) / Math.max(1, n);
              b.with(() => (b.translate(s * (W / 2 + 0.55 + (i % 2) * 0.2), H + 0.1, zz - 0.4), blob(b, 0.75, b.rng, { subdiv: b.lod === 0 ? 1 : 0, roughness: 0.3, stretch: [0.9, 0.6, 1.25], floor: 0.3 })));
            }
          }
          M.use(b, "waterFlow");
          b.quad([-W / 2, H + 0.08, zFront - chanLen], [-W / 2, H + 0.08, lipZ], [W / 2, H + 0.08, lipZ], [W / 2, H + 0.08, zFront - chanLen]);
          if (b.lod < 2) {
            M.use(b, "foam");
            for (let i = 0; i < 3; i++) b.with(() => (b.translate(-W / 3 + (i * W) / 3, H + 0.1, zFront - 0.6 - i * 0.7), blob(b, 0.18, b.rng, { subdiv: 0, roughness: 0.3, stretch: [1.4, 0.4, 1] })));
          }
          // grass on the top, a bush and a pine on the banks, moss on the face
          M.use(b, "grass");
          for (const s of [-1, 1]) b.with(() => (b.translate(s * (Wc / 2 - 0.4), H + 0.02, zFront - depthC * 0.5), blob(b, 1.1, b.rng, { subdiv: 0, roughness: 0.3, stretch: [1.2, 0.3, 1.6], floor: 0.1 })));
          if (b.lod < 2) {
            // the bank plants use their own LOD1 geometry (they are small next to the cliff)
            const lv = b.lod;
            b.lod = 1;
            b.with(() => (b.translate(-(Wc / 2 - 0.5), H, zFront - depthC * 0.55), b.scale(0.8), decorMesh(b, p.theme === "winter" ? "snowy-pine" : p.theme === "tropical" ? "palm" : "pine", p.theme)));
            b.with(() => (b.translate(Wc / 2 - 0.7, H, zFront - 1.0), decorMesh(b, p.theme === "winter" ? "snowy-bush" : "bush", p.theme)));
            b.lod = lv;
          }
          if (b.lod === 0) {
            M.use(b, "moss");
            for (const s of [-1, 1]) b.with(() => (b.translate(s * (W / 2 + 0.9), H * 0.55, zFront - 0.05), blob(b, 0.45, b.rng, { subdiv: 0, roughness: 0.3, stretch: [1, 1.4, 0.5] })));
          }
        },
        collision: "auto",
        tags: ["cliff", "rock"],
      });
    }

    if (pool && rocks.length) {
      parts.push({
        key: "rocks",
        name: "Pool rocks",
        type: "terrainFeature",
        mesh: (b) => {
          rocks.forEach((r, i) => {
            M.use(b, i % 3 === 1 ? "rockShade" : "rock");
            const f = 0.6 * r.sy;
            b.with(() => (b.translate(r.x, f * r.r - 0.15, r.z), blob(b, r.r, b.rng, { subdiv: b.lod === 0 && r.r > 0.6 ? 1 : 0, roughness: 0.3, stretch: [1.2, r.sy, 1], floor: f })));
            if (b.lod === 0 && i % 3 === 0) {
              M.use(b, "moss");
              b.with(() => (b.translate(r.x, f * r.r - 0.15 + r.r * r.sy * 0.75, r.z), blob(b, r.r * 0.7, b.rng, { subdiv: 0, roughness: 0.2, stretch: [1.3, 0.3, 1.1] })));
            }
          });
        },
        collision: { shape: { kind: "meshProxy", mesh: "key:rocks" }, mode: "solid", friction: 0.6 },
        tags: ["rock"],
      });
      const probe = new MeshBuilder(1);
      probe.mat("c", matte(null, "#FFFFFF"));
      for (const r of rocks) probe.with(() => (probe.translate(r.x, -0.15, r.z), cylinder(probe, r.r * 1.05, r.r * 0.8, r.r * r.sy * 1.4 + 0.1, 6)));
      const m = probe.build({ gradient: false });
      collisionMeshes["rocks"] = weld(m.positions, m.indices);
    }

    return {
      root: {
        name: "Waterfall",
        type: "terrainFeature",
        mesh: (b) => {
          b.with(() => {
            b.translate(0, H, lipZ);
            drawFall(b, M, { height: H, width: W, flow: p.flow, base: p.base });
          });
          if (pool) {
            M.use(b, "pool");
            const n = L(b, pn, 10, 8);
            const ring: V3[] = [];
            for (let i = 0; i < n; i++) {
              const a = (TAU * i) / n;
              const k = 1 + (pNoise[Math.floor((i * pn) / n)]! - 0.5) * 0.18;
              let zz = Rp * k * sin(a) * 0.9;
              if (cliff) zz = Math.max(zz, zFront - 0.6);
              ring.push([Rp * k * cos(a), 0.05, zz]);
            }
            cap(b, ring, newell(ring)[1] < 0, true);
            if (b.lod < 2) {
              M.use(b, "ripple");
              const rr = L(b, 3, 2, 0);
              for (let i = 0; i < rr; i++) {
                const r0 = W * 0.45 + 0.9 + i * 0.75;
                b.with(() => (b.translate(0, 0.07 + i * 0.002, zImpact), b.scale(1.15, 1, 0.85), annulus(b, r0, r0 + 0.12, L(b, 14, 10, 8), 0)));
              }
            }
          }
        },
        gradient: false,
        collision: "none",
        tags: ["waterfall", "water", "flowing-water"],
        anchors: { top: { position: [0, H, lipZ] }, base: { position: [0, 0, 0] } },
        extras: { flowingWater: { materials: ["waterFlow", "foam"], speed: 1.2 } },
      },
      parts,
      collisionMeshes,
      extras: { flowingWater: { materials: ["waterFlow", "foam"], speed: 1.2 }, waterfall: { height: H, width: W, lip: [0, H, lipZ], impact: [0, 0, zImpact], poolRadius: pool ? Rp : 0 } },
    };
  },
  examples: {
    falls: {},
    strands: { flow: "strands", height: 14, width: 5 },
    curtain: { flow: "curtain", width: 6, height: 8 },
    "sky-drop": { base: "mist", lip: "none", height: 16, flow: "curtain" },
    tall: { height: 24, width: 6 },
  },
});

/** Weld identical positions of a triangle soup (collision proxies do not need per-face normals). */
export function weld(positions: Float32Array, indices: Uint32Array): { positions: number[]; indices: number[] } {
  const map = new Map<string, number>();
  const pos: number[] = [];
  const idx: number[] = [];
  for (const i of indices) {
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, zz = positions[i * 3 + 2]!;
    const k = `${x},${y},${zz}`;
    let j = map.get(k);
    if (j === undefined) {
      j = pos.length / 3;
      map.set(k, j);
      pos.push(x, y, zz);
    }
    idx.push(j);
  }
  return { positions: pos, indices: idx };
}

