/**
 * Hand-modelled decoration species meshes (see `decor.ts` for the species list and metadata).
 * Each builder authors one species around the local origin, base at y = 0 (trunks, rocks and posts
 * sink 0.1-0.4 m below it so nothing floats on slopes), +Z front, in the theme palette.
 *
 * Style: the library's chunky flat-shaded low poly (per-face jitter from the builder), a handful of
 * materials per species, glow parts `glowing(...)`, ice `translucent(...)`. LOD: `b.lod` 0/1/2 drops
 * small details and coarsens round parts (`L(b, lod0, lod1, lod2)` picks counts per level).
 */
import type { MeshBuilder } from "../mesh/builder.js";
import { annulus, bevelBox, blob, box, boxC, cone, cylinder, disc, extrude, gem, icosphereData, lathe, loft, sphere, triOut, tube } from "../mesh/primitives.js";
import type { V2, V3 } from "../mesh/types.js";
import { atan2, cos, sin, PI, TAU, HALF_PI } from "../util/dmath.js";
import { Mats, archOutline, crystalCluster } from "./kit.js";
import { type Theme, glowing, matte, palette, shiny, translucent } from "./palette.js";
import type { DecorSpecies } from "./decor.js";
import { vegMats } from "./vegetation.js";

type B = MeshBuilder;

// ------------------------------------------------------------------------------------------------
// Materials
// ------------------------------------------------------------------------------------------------

function mixHex(a: string, c: string, t: number): string {
  const p = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  let out = "#";
  for (let i = 0; i < 3; i++) out += Math.round(p(a, i) + (p(c, i) - p(a, i)) * t).toString(16).padStart(2, "0").toUpperCase();
  return out;
}

const MATS_CACHE = new Map<Theme, Mats>();

/** Decoration material table: the vegetation table plus decor-specific finishes, per theme. */
export function decorMats(theme: Theme): Mats {
  let m = MATS_CACHE.get(theme);
  if (m) return m;
  const pal = palette(theme);
  m = vegMats(pal).with({
    leafDark: matte("foliageColour", mixHex(pal.leaf, "#1E3A3A", 0.3)),
    grass: matte("foliageColour", pal.grass === "#E8EAF6" ? "#86C25A" : pal.grass),
    grassShade: matte("foliageColour", pal.grassShade === "#C8CCE4" ? "#4E9A4A" : pal.grassShade),
    moss: matte("foliageColour", "#78B04A"),
    blossomLight: matte("accentColour", mixHex(pal.blossom, "#FFFFFF", 0.45)),
    autumnRed: matte("foliageColour", "#E0553A"),
    straw: matte("detailColour", "#E8C86A"),
    twig: matte("trunkColour", "#B8925E"),
    deadwood: matte("trunkColour", "#9C8672"),
    drift: matte("trunkColour", "#DCCFBC"),
    char: matte("trunkColour", "#3A3242"),
    ember: glowing("glowColour", "#FF7A2E", 1.8),
    flame: glowing("glowColour", "#FF9A3C", 2.0),
    flameCore: glowing("glowColour", "#FFE27A", 2.2),
    lamp: glowing("glowColour", "#FFD27A", 1.8),
    bone: matte("detailColour", "#F2E8D4"),
    ink: matte("detailColour", "#2A1B3E"),
    paint: matte(null, "#FFFFFF"),
    canvas: matte("clothColour", "#EEDFC2"),
    sandstone: matte("detailColour", "#EDAE74"),
    basalt: matte("detailColour", "#575068"),
    lavaRock: matte("detailColour", "#40364A"),
    lava: glowing("glowColour", pal.lava, 2.0),
    spooky: matte("trunkColour", "#5A4470"),
    eyes: glowing("glowColour", "#FFE27A", 2.0),
    glowCap: glowing("glowColour", "#7FF2DA", 1.6),
    sciGlow: glowing("glowColour", "#5FF2E8", 1.7),
    metalDark: shiny("metalColour", "#4E4E66"),
    stone: matte("detailColour", pal.stone),
    stoneShade: matte("detailColour", pal.stoneShade),
    dirt: matte("floorColour", pal.dirt),
    roof: matte("roofColour", pal.roof),
    pumpkin: matte("accentColour", "#F08A24"),
    berry: matte("accentColour", "#D93A4A"),
    bamboo: matte("trunkColour", "#CDB46A"),
    candy: matte("accentColour", "#F7A8CF"),
    water: translucent("detailColour", "#3FA0C8", 0.8),
    smoke: translucent("detailColour", "#B8B0C8", 0.45),
  });
  MATS_CACHE.set(theme, m);
  return m;
}

// ------------------------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------------------------

/** Count by LOD level. */
const L = (b: B, l0: number, l1: number, l2: number): number => (b.lod <= 0 ? l0 : b.lod === 1 ? l1 : l2);
const sd = (b: B): number => (b.lod === 0 ? 1 : 0);

function at(b: B, x: number, y: number, z: number, fn: () => void): void {
  b.with(() => {
    b.translate(x, y, z);
    fn();
  });
}

/** Free-floating faceted lump (crowns, clouds). */
function lump(b: B, r: number, x: number, y: number, z: number, s: V3 = [1, 1, 1], rough = 0.25, subdiv = sd(b)): void {
  at(b, x, y, z, () => blob(b, r, b.rng, { subdiv, roughness: rough, stretch: s }));
}

/** Ground-sitting lump: flat bottom `sink` m below y = 0. */
function grounded(b: B, r: number, x: number, z: number, s: V3 = [1, 1, 1], sink = 0.12, rough = 0.3, subdiv = sd(b)): void {
  const f = 0.6 * s[1];
  at(b, x, f * r - sink, z, () => blob(b, r, b.rng, { subdiv, roughness: rough, stretch: s, floor: f }));
}

function dquad(b: B, a: V3, c: V3, d: V3, e: V3, j = b.nextJitter()): void {
  b.quad(a, c, d, e, j);
  b.quad(e, d, c, a, j);
}
function dtri(b: B, a: V3, c: V3, d: V3, j = b.nextJitter()): void {
  b.tri(a, c, d, j);
  b.tri(a, d, c, j);
}

/** Double-sided bent grass blade, base sunk slightly, leaning towards local +Z after `yaw`. */
function blade(b: B, x: number, z: number, h: number, w: number, yaw: number, lean: number): void {
  at(b, x, -0.04, z, () => {
    b.rotateY(yaw);
    const m = 0.55;
    const j = b.nextJitter();
    const L1: V3 = [-w * 0.32, h * m, lean * h * m * m], R1: V3 = [w * 0.32, h * m, lean * h * m * m];
    dquad(b, [-w / 2, 0, 0], [w / 2, 0, 0], R1, L1, j);
    dtri(b, L1, R1, [0, h, lean * h], j);
  });
}

/**
 * Leaf / frond along local +Z from the origin: arching spine (height = len * (rise t - droop t^2)),
 * V-creased, double-sided. `shape` picks the width profile; `serr` shifts the edge points forward
 * (saw-tooth leaflets).
 */
function frond(b: B, len: number, width: number, rise: number, droop: number, segs: number, shape: "lance" | "paddle" = "lance", serr = 0): void {
  const sp: V3[] = [];
  for (let k = 0; k <= segs; k++) {
    const t = k / segs;
    sp.push([0, len * (rise * t - droop * t * t), len * t]);
  }
  const wAt = (t: number): number => {
    if (shape === "paddle") return width * (t < 0.18 ? 0.25 + (t / 0.18) * 0.75 : t > 0.82 ? Math.max(0.05, (1 - t) / 0.18) : 1);
    return width * Math.max(0.04, sin(PI * Math.min(1, t * 0.92 + 0.08)));
  };
  const step = len / segs;
  for (let k = 0; k < segs; k++) {
    const a = sp[k]!, c = sp[k + 1]!;
    const w0 = k === 0 ? width * 0.12 : wAt(k / segs), w1 = wAt((k + 1) / segs);
    const j = b.nextJitter();
    for (const s of [-1, 1]) {
      const e0: V3 = [s * w0, a[1] - w0 * 0.28, a[2] + serr * step];
      const e1: V3 = [s * w1, c[1] - w1 * 0.28, Math.min(len, c[2] + serr * step)];
      dquad(b, a, c, e1, e0, j);
    }
  }
}

/** Ring of `n` points alternating radius r and r (1 - jag) (star ring: fir tiers, ribbed cacti). */
function starRing(n: number, r: number, y: number, jag: number, phase = 0): V3[] {
  const out: V3[] = [];
  for (let i = 0; i < n; i++) {
    const a = phase + (TAU * i) / n;
    const rr = i % 2 ? r * (1 - jag) : r;
    out.push([rr * cos(a), y, rr * sin(a)]);
  }
  return out;
}

/** Ribbed lathe: profile `[radius, y]`, star rings with ribs. */
function ribLathe(b: B, profile: readonly V2[], n: number, jag: number, phase = 0, capBottom = true): void {
  const rings = profile.map(([r, y]) => starRing(n, r, y, jag, phase));
  loft(b, rings, { capStart: capBottom && profile[0]![0] > 1e-6, capEnd: profile[profile.length - 1]![0] > 1e-6 });
}

/** Irregular closed ring (noise-perturbed polygon) in XZ. */
function noisyRing(n: number, rx: number, rz: number, y: number, noise: number[], amp: number, phase = 0): V3[] {
  const out: V3[] = [];
  for (let i = 0; i < n; i++) {
    const a = phase + (TAU * i) / n;
    const k = 1 + (noise[i % noise.length]! - 0.5) * amp;
    out.push([rx * k * cos(a), y, rz * k * sin(a)]);
  }
  return out;
}

function noiseArr(b: B, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(b.rng.float());
  return out;
}

/** Tree roots flaring into the ground from a trunk of radius r. */
function roots(b: B, n: number, r: number, len: number, y = 0.4, phase = 0): void {
  for (let i = 0; i < n; i++) {
    const a = phase + (TAU * i) / n + b.rng.float() * 0.5;
    const ca = cos(a), sa = sin(a);
    tube(b, [[r * 0.4 * ca, y, r * 0.4 * sa], [(r + len * 0.55) * ca, 0.06, (r + len * 0.55) * sa], [(r + len) * ca, -0.25, (r + len) * sa]], [r * 0.42, r * 0.26, 0.05], 4, false);
  }
}

/** Fir tier: serrated skirt (star ring) rising to an apex. */
function firTier(b: B, y: number, r: number, h: number, n: number, jag: number, phase: number): void {
  loft(b, [starRing(n, r * 0.14, y + h * 0.1, 0, phase), starRing(n, r, y, jag, phase), starRing(n, r * 0.56, y + h * 0.48, jag * 0.8, phase), starRing(n, 0, y + h, 0, phase)]);
}
/** Snow cap over the upper part of a fir tier. */
function firSnow(b: B, y: number, r: number, h: number, n: number, jag: number, phase: number): void {
  loft(b, [starRing(n, r * 0.84, y + h * 0.13, jag, phase), starRing(n, r * 0.6, y + h * 0.46, jag * 0.8, phase), starRing(n, 0, y + h + 0.07, 0, phase)]);
}

/** Recursive branch (dead / charred trees): tube segments forking upward-outward. Returns tips. */
function branch(b: B, p: V3, dir: V3, len: number, rad: number, depth: number, tips: V3[], spread = 0.85): void {
  const q: V3 = [p[0] + dir[0] * len, p[1] + dir[1] * len, p[2] + dir[2] * len];
  tube(b, [p, q], [rad, rad * 0.6], depth > 0 ? 4 : 3, depth === 0);
  if (depth <= 0) {
    tips.push(q);
    return;
  }
  const a0 = b.rng.float() * TAU;
  for (let k = 0; k < 2; k++) {
    const a = a0 + k * PI + (b.rng.float() - 0.5) * 0.9;
    const nd: V3 = [dir[0] * 0.55 + spread * cos(a) * 0.7, dir[1] * 0.6 + 0.4, dir[2] * 0.55 + spread * sin(a) * 0.7];
    const l = Math.sqrt(nd[0] * nd[0] + nd[1] * nd[1] + nd[2] * nd[2]);
    branch(b, q, [nd[0] / l, nd[1] / l, nd[2] / l], len * 0.68, rad * 0.62, depth - 1, tips, spread);
  }
}

function norm3(v: V3): V3 {
  const l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Orient so local +Y points along the (radial, tilted) normal at angle `a`: tilt 0 = up, PI/2 = horizontal out. */
function orientOut(b: B, a: number, tilt: number): void {
  b.rotateY(-a);
  b.rotateZ(-tilt);
}

/** Five-petal flower in local XZ (facing +Y), double-sided, plus a centre. */
function flower(b: B, M: Mats, petal: string, r: number, centre: string | null, petals = 5, twoSided = true): void {
  M.use(b, "paint").colour(petal);
  const j = b.nextJitter();
  for (let k = 0; k < petals; k++) {
    const a = (TAU * k) / petals;
    const tip: V3 = [r * cos(a), r * 0.25, r * sin(a)];
    const l: V3 = [r * 0.55 * cos(a - 0.5), r * 0.1, r * 0.55 * sin(a - 0.5)];
    const rr: V3 = [r * 0.55 * cos(a + 0.5), r * 0.1, r * 0.55 * sin(a + 0.5)];
    if (twoSided) dquad(b, [0, 0, 0], rr, tip, l, j);
    else b.quad([0, 0, 0], rr, tip, l, j);
  }
  if (centre && b.lod < 2) {
    M.use(b, "paint").colour(centre);
    gem(b, r * 0.22, r * 0.25, r * 0.05, 3);
  }
}

/** Disc with the end-grain rings of a cut log, facing +Y. */
function endGrain(b: B, M: Mats, r: number, sides: number): void {
  M.use(b, "paint").colour("#E8C08A");
  disc(b, r, sides, 0);
  if (b.lod >= 2) return;
  M.use(b, "paint").colour("#B98250");
  annulus(b, r * 0.5, r * 0.62, sides, 0.004);
  annulus(b, r * 0.86, r, sides, 0.004);
  if (b.lod === 0) disc(b, r * 0.14, 4, 0.006);
}

/** Lathe whose rows are painted with `rowColour(row)` (paint material), optional twist per row. */
function paintedLathe(b: B, M: Mats, profile: readonly V2[], sides: number, colourOf: (row: number, col: number) => string, twist = 0): void {
  M.use(b, "paint");
  const rings = profile.map(([r, y], i) => {
    const out: V3[] = [];
    for (let k = 0; k < sides; k++) {
      const a = (TAU * k) / sides + twist * i;
      out.push([r * cos(a), y, r * sin(a)]);
    }
    return out;
  });
  for (let i = 0; i + 1 < rings.length; i++) {
    const r0 = rings[i]!, r1 = rings[i + 1]!;
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      b.colour(colourOf(i, k));
      const c: V3 = [0, (profile[i]![1] + profile[i + 1]![1]) / 2, 0];
      const j = b.nextJitter();
      triOut(b, r0[k]!, r0[k2]!, r1[k2]!, c, j);
      triOut(b, r0[k]!, r1[k2]!, r1[k]!, c, j);
    }
  }
}

/** Faceted rock whose faces are shrunk towards their centroids: the gaps show a glowing core. */
function crackedRock(b: B, M: Mats, r: number, s: V3, crust: string, core: string, shrink: number, subdiv: number): void {
  const { verts, faces } = icosphereData(subdiv);
  const floor = 0.5 * s[1];
  const pts = verts.map((v) => {
    const k = r * (0.85 + b.rng.float() * 0.3);
    const p: V3 = [v[0] * k * s[0], v[1] * k * s[1], v[2] * k * s[2]];
    if (p[1] < -floor * r) p[1] = -floor * r;
    return p;
  });
  const lift = floor * r - 0.12;
  b.with(() => {
    b.translate(0, lift, 0);
    M.use(b, core);
    blob(b, r * 0.9, b.rng, { subdiv: 0, roughness: 0.15, stretch: [s[0], s[1], s[2]], floor });
    M.use(b, crust);
    for (const [ia, ic, id] of faces as [number, number, number][]) {
      const a = pts[ia]!, c = pts[ic]!, d = pts[id]!;
      const g: V3 = [(a[0] + c[0] + d[0]) / 3, (a[1] + c[1] + d[1]) / 3, (a[2] + c[2] + d[2]) / 3];
      const sh = (p: V3): V3 => (p[1] <= -floor * r + 1e-6 ? p : [g[0] + (p[0] - g[0]) * shrink, g[1] + (p[1] - g[1]) * shrink, g[2] + (p[2] - g[2]) * shrink]);
      triOut(b, sh(a), sh(c), sh(d), [0, -floor * r * 0.5, 0]);
    }
  });
}

// ------------------------------------------------------------------------------------------------
// Trees
// ------------------------------------------------------------------------------------------------

function broadleaf(b: B, M: Mats, crowns: [number, number, number, number, string][], trunkPath: V3[], trunkR: number[], limbs: V3[][]): void {
  M.use(b, "trunk");
  tube(b, trunkPath, trunkR, L(b, 7, 5, 4));
  if (b.lod < 2) roots(b, L(b, 4, 3, 0), trunkR[0]!, 0.75);
  if (b.lod < 2) for (const l of limbs) tube(b, l, l.map((_, i) => 0.16 * (1 - i / l.length) + 0.04), 4, false);
  const n = b.lod >= 2 ? Math.min(crowns.length, 4) : crowns.length;
  for (let i = 0; i < n; i++) {
    const [x, y, z, r, m] = crowns[i]!;
    M.use(b, m);
    lump(b, r, x, y, z, [1, 0.86, 1], 0.24, i < 3 ? sd(b) : 0);
  }
}

function oak(b: B, M: Mats): void {
  broadleaf(
    b,
    M,
    [[0, 3.9, 0, 1.75, "leaf"], [1.3, 3.4, 0.45, 1.25, "leaf"], [-1.15, 3.5, -0.4, 1.3, "leaf"], [0.3, 4.75, -0.35, 1.2, "leafLight"], [-0.45, 4.35, 0.95, 1.05, "leafLight"]],
    [[0, -0.3, 0], [0, 1.3, 0], [0.12, 2.3, 0.05], [0.2, 3.1, 0.1]],
    [0.44, 0.34, 0.27, 0.18],
    [[[0.05, 1.9, 0], [0.85, 2.8, 0.25], [1.2, 3.2, 0.35]], [[0, 2.1, 0], [-0.8, 2.9, -0.3]]],
  );
}

function autumnTree(b: B, M: Mats): void {
  broadleaf(
    b,
    M,
    [[0, 3.7, 0, 1.6, "autumn"], [1.15, 3.2, 0.6, 1.15, "autumnRed"], [-1.1, 3.3, -0.5, 1.2, "autumn"], [0.15, 4.8, 0.1, 1.15, "petal2"], [-0.7, 4.2, 0.85, 0.95, "autumnRed"], [0.9, 4.3, -0.8, 0.9, "petal2"]],
    [[0, -0.3, 0], [0.05, 1.4, 0], [-0.1, 2.4, 0.05], [0, 3.0, 0]],
    [0.4, 0.32, 0.25, 0.17],
    [[[0, 2.0, 0], [0.9, 2.7, 0.4]], [[0, 2.2, 0], [-0.85, 2.8, -0.35]]],
  );
  if (b.lod === 0) {
    // a few fallen leaves
    M.use(b, "autumn");
    for (let i = 0; i < 4; i++) {
      const a = b.rng.float() * TAU, d = 1.0 + b.rng.float() * 1.2;
      at(b, d * cos(a), 0.03, d * sin(a), () => (b.rotateY(a), disc(b, 0.16, 4, 0)));
    }
  }
}

function blossomTree(b: B, M: Mats): void {
  broadleaf(
    b,
    M,
    [[0.2, 3.3, 0, 1.45, "blossom"], [1.2, 2.9, 0.5, 1.05, "blossomLight"], [-0.95, 3.0, -0.3, 1.1, "blossom"], [0.4, 4.1, -0.4, 1.0, "blossomLight"], [-0.4, 3.8, 0.8, 0.9, "blossom"]],
    [[0, -0.3, 0], [0.2, 1.0, 0], [-0.1, 1.9, 0.1], [0.25, 2.7, 0]],
    [0.32, 0.26, 0.2, 0.14],
    [[[0.1, 1.8, 0], [0.9, 2.4, 0.4], [1.2, 2.6, 0.5]], [[-0.05, 2.0, 0.05], [-0.8, 2.6, -0.3]]],
  );
  if (b.lod === 0) {
    M.use(b, "blossomLight");
    for (let i = 0; i < 5; i++) {
      const a = b.rng.float() * TAU, d = 0.9 + b.rng.float() * 1.3;
      at(b, d * cos(a), 0.03, d * sin(a), () => (b.rotateY(a), disc(b, 0.12, 3, 0)));
    }
  }
}

function roundTree(b: B, M: Mats): void {
  M.use(b, "trunk");
  cylinder(b, 0.32, 0.2, 2.9, L(b, 6, 5, 4), { y0: -0.3 });
  if (b.lod < 2) roots(b, 3, 0.3, 0.55, 0.3);
  M.use(b, "leaf");
  lump(b, 1.75, 0, 3.55, 0, [1, 1.05, 1], 0.16);
  if (b.lod < 2) {
    M.use(b, "leafLight");
    lump(b, 0.75, 0.95, 4.35, 0.6, [1, 0.9, 1], 0.2, 0);
    lump(b, 0.6, -0.7, 4.6, -0.5, [1, 0.9, 1], 0.2, 0);
  }
}

function birch(b: B, M: Mats): void {
  M.use(b, "bark");
  const path: V3[] = [[0, -0.3, 0], [0.12, 2.5, 0], [0.05, 5.2, 0.08]];
  tube(b, path, [0.22, 0.17, 0.1], L(b, 6, 5, 4));
  if (b.lod < 2) {
    M.use(b, "ink");
    const n = L(b, 6, 4, 0);
    for (let i = 0; i < n; i++) {
      const y = 0.4 + i * 0.75 + b.rng.float() * 0.3;
      const t = y / 5.5;
      const x = 0.12 * Math.min(1, y / 2.5) - (y > 2.5 ? (0.07 * (y - 2.5)) / 2.7 : 0);
      const r = 0.22 - 0.12 * t;
      at(b, x, y, 0, () => (b.rotateY(b.rng.float() * TAU), boxC(b, r * 0.75, 0, 0, r * 0.55, 0.07, r * 1.2)));
    }
    M.use(b, "bark");
    tube(b, [[0.1, 3.3, 0], [0.7, 4.1, 0.3]], [0.07, 0.04], 3, false);
  }
  const crowns: [number, number, number, number, string][] = [[0.1, 4.5, 0, 1.4, "leafLight"], [0.6, 5.5, 0.25, 1.15, "leaf"], [-0.5, 5.3, -0.35, 1.05, "leafLight"], [0.05, 6.5, 0, 0.8, "leafLight"]];
  const n = b.lod >= 2 ? 3 : 4;
  for (let i = 0; i < n; i++) {
    const [x, y, z, r, m] = crowns[i]!;
    M.use(b, m);
    lump(b, r, x, y, z, [1, 1.3, 1], 0.26, i === 0 ? sd(b) : 0);
  }
}

function pine(b: B, M: Mats, o: { tiers: number; base: number; rad: number; step: number; h: number; trunkH: number; snow: boolean; taper: number }): void {
  M.use(b, "trunkDark");
  cylinder(b, 0.3, 0.14, o.trunkH + 0.3, L(b, 6, 5, 4), { y0: -0.3 });
  if (b.lod < 2) roots(b, 3, 0.28, 0.5, 0.3);
  const n = L(b, 14, 10, 6);
  // LOD2 merges tiers: fewer, taller tiers over the same height
  const tiers = b.lod >= 2 ? Math.ceil(o.tiers * 0.6) : o.tiers;
  const step = (o.step * (o.tiers - 1)) / Math.max(1, tiers - 1);
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers;
    const r = o.rad * (1 - t * o.taper);
    const y = o.base + i * step;
    const h = (o.h * (1 - t * 0.3) * step) / o.step;
    const ph = b.rng.float() * PI;
    M.use(b, i % 2 ? "leaf" : "leafDark");
    firTier(b, y, r, h, n, 0.2, ph);
    if (o.snow) {
      M.use(b, "snow");
      firSnow(b, y, r, h, n, 0.2, ph);
    }
  }
  if (o.snow && b.lod < 2) {
    M.use(b, "snow");
    grounded(b, 0.9, 0, 0, [1.3, 0.25, 1.3], 0.15, 0.2, 0);
  }
}

function deadTree(b: B, M: Mats, mat: string, embers: boolean): void {
  M.use(b, mat);
  tube(b, [[0, -0.3, 0], [0.1, 1.6, 0], [-0.05, 2.7, 0.12]], [0.34, 0.25, 0.17], L(b, 6, 5, 4), !embers);
  if (b.lod < 2) roots(b, L(b, 4, 3, 0), 0.34, 0.6);
  const tips: V3[] = [];
  const depth = embers ? (b.lod === 0 ? 1 : 0) : L(b, 2, 1, 1);
  const mains: [number, number, V3][] = [[1.5, 0.3, [0.75, 0.66, 0.1]], [2.1, 0.0, [-0.7, 0.7, -0.2]], [2.6, 1.0, [0.1, 0.8, -0.6]], [2.7, 2.0, [0.15, 1, 0.1]]];
  const count = b.lod >= 2 ? 3 : 4;
  for (let i = 0; i < count; i++) {
    const [y, , d] = mains[i]!;
    branch(b, [0.05, y, 0.03], norm3(d), embers ? 1.0 : 1.3, 0.13, depth, tips, 0.8);
  }
  if (embers) {
    // broken jagged top
    if (b.lod < 2) at(b, -0.05, 2.7, 0.12, () => cone(b, 0.17, 0.5, 4));
    M.use(b, "ember");
    for (const p of tips.slice(0, L(b, 12, 6, 3))) at(b, p[0], p[1], p[2], () => gem(b, 0.09, 0.14, 0.07, 3));
    // glowing cracks in the bark
    const cracks = L(b, 4, 3, 2);
    for (let i = 0; i < cracks; i++) {
      const a = (TAU * i) / cracks + 0.4;
      const y = 0.4 + i * 0.5;
      at(b, 0.29 * cos(a), y, 0.29 * sin(a), () => (b.rotateY(-a), b.rotateX(0.25), boxC(b, 0.02, 0.3, 0, 0.05, 0.55, 0.07)));
    }
    if (b.lod === 0) {
      M.use(b, "char");
      grounded(b, 0.8, 0, 0, [1.2, 0.18, 1.2], 0.1, 0.2, 0);
    }
  }
}

function palm(b: B, M: Mats): void {
  const path: V3[] = [];
  const lean = 0.9;
  const segs = L(b, 7, 5, 4);
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    path.push([lean * t * t * 1.6, -0.3 + t * 6.6, 0]);
  }
  for (let i = 0; i < segs; i++) {
    M.use(b, i % 2 ? "trunk" : "trunkDark");
    const r0 = 0.32 - (i / segs) * 0.12;
    tube(b, [path[i]!, path[i + 1]!], [r0 + 0.04, r0 - 0.02], L(b, 6, 5, 4), i === segs - 1);
  }
  const top = path[segs]!;
  const fronds = L(b, 8, 6, 5);
  for (let i = 0; i < fronds; i++) {
    const a = (TAU * i) / fronds + b.rng.float() * 0.3;
    M.use(b, i % 2 ? "leaf" : "leafLight");
    at(b, top[0], top[1] + 0.1, top[2], () => {
      b.rotateY(a);
      frond(b, 2.9 + b.rng.float() * 0.6, 0.5, 0.45, 1.0, L(b, 5, 4, 3), "lance", 0.35);
    });
  }
  if (b.lod < 2) {
    M.use(b, "trunkDark");
    for (let i = 0; i < 3; i++) lump(b, 0.2, top[0] + 0.25 * cos((TAU * i) / 3), top[1] - 0.25, 0.25 * sin((TAU * i) / 3), [1, 1.1, 1], 0.15, 0);
  }
}

function jungleTree(b: B, M: Mats): void {
  M.use(b, "trunk");
  tube(b, [[0, -0.3, 0], [0.1, 2.8, 0], [-0.15, 5.6, 0.1], [0, 7.6, 0]], [0.55, 0.42, 0.33, 0.24], L(b, 7, 5, 4));
  // buttress roots: thin triangular fins
  const fins = L(b, 5, 4, 3);
  for (let i = 0; i < fins; i++) {
    const a = (TAU * i) / fins + 0.3;
    b.with(() => {
      b.rotateY(-a);
      b.translate(0, -0.25, -0.1);
      extrude(b, [[0.2, 0], [1.5 + (i % 2) * 0.3, 0], [0.25, 2.3 - (i % 2) * 0.4]], 0.2);
    });
  }
  // side limbs to the lower canopies
  if (b.lod < 2) {
    tube(b, [[0, 4.6, 0], [1.4, 5.6, -0.6], [2.3, 6.1, -1.05]], [0.22, 0.15, 0.1], 4, false);
    tube(b, [[0, 5.0, 0], [-1.3, 6.0, 0.8], [-2.1, 6.5, 1.35]], [0.22, 0.15, 0.1], 4, false);
  }
  const layers: [number, number, number, number, number, string][] = [[0, 8.1, 0, 2.5, 0.36, "leafDark"], [2.4, 6.3, -1.1, 1.75, 0.4, "leaf"], [-2.2, 6.7, 1.4, 1.6, 0.42, "leaf"], [0.4, 8.9, 0.3, 1.4, 0.5, "leafLight"]];
  const n = b.lod >= 2 ? 3 : 4;
  for (let i = 0; i < n; i++) {
    const [x, y, z, r, sy, m] = layers[i]!;
    M.use(b, m);
    lump(b, r, x, y, z, [1.35, sy, 1.35], 0.22, i === 0 ? sd(b) : 0);
  }
  if (b.lod === 0) {
    M.use(b, "leaf");
    for (const [x, z, l] of [[2.6, -0.6, 2.4], [-2.3, 1.6, 2.0], [0.8, 2.2, 2.8]] as [number, number, number][]) {
      const y = 7.0;
      tube(b, [[x, y, z], [x + 0.1, y - l * 0.5, z + 0.05], [x - 0.05, y - l, z]], [0.05, 0.04, 0.02], 3, false);
    }
  }
}

function willow(b: B, M: Mats): void {
  M.use(b, "trunk");
  tube(b, [[0, -0.3, 0], [0.15, 1.5, 0], [0, 3.2, 0.1]], [0.48, 0.38, 0.26], L(b, 7, 5, 4));
  if (b.lod < 2) {
    roots(b, L(b, 4, 3, 0), 0.48, 0.7);
    tube(b, [[0.1, 2.4, 0], [1.1, 3.6, 0.3]], [0.18, 0.1], 4, false);
    tube(b, [[0.05, 2.6, 0], [-1.0, 3.7, -0.4]], [0.18, 0.1], 4, false);
  }
  M.use(b, "leaf");
  lump(b, 2.1, 0, 4.5, 0, [1.25, 0.78, 1.25], 0.2);
  if (b.lod < 2) {
    M.use(b, "leafLight");
    lump(b, 1.1, 0.5, 5.5, 0.3, [1.2, 0.8, 1.2], 0.2, 0);
    lump(b, 0.9, -0.7, 5.3, -0.4, [1.2, 0.8, 1.2], 0.2, 0);
  }
  // drooping strands: tapered ribbons curving out and down
  const n = L(b, 16, 11, 7);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n + b.rng.float() * 0.2;
    const ca = cos(a), sa = sin(a);
    const r0 = 2.2 + b.rng.float() * 0.3, y0 = 4.1 + b.rng.float() * 0.3;
    const drop = 2.6 + b.rng.float() * 0.9;
    M.use(b, i % 2 ? "leafLight" : "leaf");
    const spine: [number, number][] = [[r0, y0], [r0 + 0.35, y0 - drop * 0.35], [r0 + 0.45, y0 - drop * 0.7], [r0 + 0.42, y0 - drop]];
    const ws = [0.42, 0.36, 0.26, 0.06];
    const segs = b.lod >= 2 ? 2 : 3;
    const j = b.nextJitter();
    for (let k = 0; k < segs; k++) {
      const k1 = segs === 2 ? (k === 0 ? 0 : 2) : k;
      const k2 = segs === 2 ? (k === 0 ? 2 : 3) : k + 1;
      const [p0r, p0y] = spine[k1]!, [p1r, p1y] = spine[k2]!;
      const w0 = ws[k1]!, w1 = ws[k2]!;
      const P = (r: number, y: number, w: number): V3 => [r * ca - sa * w, y, r * sa + ca * w];
      dquad(b, P(p0r, p0y, -w0), P(p0r, p0y, w0), P(p1r, p1y, w1), P(p1r, p1y, -w1), j);
    }
  }
}

function spookyTree(b: B, M: Mats): void {
  M.use(b, "spooky");
  const trunk: V3[] = [];
  const rr: number[] = [];
  for (let k = 0; k <= 5; k++) {
    trunk.push([0.22 * sin(k * 1.25), -0.3 + k * 0.78, 0.22 * cos(k * 1.25) - 0.22]);
    rr.push(0.52 - k * 0.07);
  }
  tube(b, trunk, rr, L(b, 6, 5, 4));
  if (b.lod < 2) roots(b, L(b, 5, 3, 0), 0.5, 0.9, 0.5);
  const claws = L(b, 5, 4, 3);
  for (let i = 0; i < claws; i++) {
    const a = (TAU * i) / claws + 0.5;
    const y = 2.2 + i * 0.38;
    const ca = cos(a), sa = sin(a);
    const base: V3 = [0.15 * ca, y, 0.15 * sa - 0.1];
    const path: V3[] = [base, [1.0 * ca, y + 0.55, 1.0 * sa], [1.75 * ca, y + 0.95, 1.75 * sa], [2.2 * ca, y + 0.6, 2.2 * sa]];
    tube(b, path, [0.15, 0.1, 0.06, 0.02], b.lod >= 2 ? 3 : 4, false);
    if (b.lod < 2) {
      // two hooked claw twigs
      for (const s of [-1, 1]) {
        const p = path[2]!;
        const ta = a + s * 0.6;
        tube(b, [p, [p[0] + 0.45 * cos(ta), p[1] + 0.45, p[2] + 0.45 * sin(ta)], [p[0] + 0.6 * cos(ta), p[1] + 0.3, p[2] + 0.6 * sin(ta)]], [0.05, 0.03, 0.01], 3, false);
      }
    }
  }
  // hollow with glowing eyes facing +Z
  M.use(b, "ink");
  at(b, 0.05, 1.35, 0.27, () => (b.rotateX(HALF_PI), b.scale(1, 1, 1.5), disc(b, 0.2, L(b, 6, 5, 4), 0)));
  M.use(b, "eyes");
  for (const s of [-1, 1]) at(b, 0.05 + s * 0.08, 1.4, 0.3, () => (b.rotateX(HALF_PI), gem(b, 0.045, 0.02, 0.02, 4)));
}

function giantMushroom(b: B, M: Mats): void {
  M.use(b, "stem");
  const s = L(b, 10, 8, 5);
  lathe(b, [[0.6, -0.2], [0.46, 0.35], [0.38, 2.2], [0.44, 3.4]], s);
  if (b.lod < 2) lathe(b, [[0.38, 2.7], [0.75, 2.45], [0.72, 2.38], [0.38, 2.5]], s);
  // gills: underside of the cap
  lathe(b, [[0.44, 3.35], [2.2, 3.22]], s);
  M.use(b, "cap");
  lathe(b, [[2.2, 3.22], [2.38, 3.55], [1.95, 4.45], [1.0, 4.95], [0, 5.08]], L(b, 12, 9, 6));
  M.use(b, "dots");
  const spots = L(b, 8, 5, 3);
  // cap profile (2.38, 3.55) -> (1.95, 4.45) -> (1.0, 4.95): place spots on it, oriented to its slope
  const segsP: [V2, V2][] = [[[2.38, 3.55], [1.95, 4.45]], [[1.95, 4.45], [1.0, 4.95]]];
  for (let i = 0; i < spots; i++) {
    const a = (TAU * i) / spots + 0.3;
    const [p0, p1] = segsP[i % 2]!;
    const t = 0.45;
    const rr = p0[0] + (p1[0] - p0[0]) * t, y = p0[1] + (p1[1] - p0[1]) * t;
    const tilt = atan2(p0[0] - p1[0], p1[1] - p0[1]);
    at(b, rr * cos(a), y, rr * sin(a), () => (orientOut(b, a, tilt), lump(b, 0.28, 0, 0, 0, [1, 0.28, 1], 0.12, 0)));
  }
  lump(b, 0.26, 0, 5.02, 0, [1, 0.3, 1], 0.15, 0);
}

function candyTree(b: B, M: Mats): void {
  const s = L(b, 8, 6, 5);
  const rows = L(b, 7, 4, 3);
  const prof: V2[] = [];
  for (let i = 0; i <= rows; i++) prof.push([0.27 - (i / rows) * 0.08, -0.25 + (i / rows) * 2.6]);
  paintedLathe(b, M, prof, s, (_row, col) => (col % 2 ? "#FFF4FA" : "#F2629E"), (TAU / s) * 0.6);
  // soft-serve swirl crown: bulging bands alternating pastel colours, twisted
  const crown: V2[] = [[0.25, 2.25], [1.45, 2.55], [1.55, 2.95], [1.1, 3.2], [1.3, 3.45], [1.25, 3.75], [0.8, 3.95], [0.95, 4.15], [0.6, 4.45], [0.15, 4.65]];
  const crownRows = b.lod >= 2 ? ([[0.25, 2.25], [1.5, 2.75], [1.15, 3.6], [0.7, 4.2], [0.15, 4.65]] as V2[]) : crown;
  const cols = ["#F7A8CF", "#9EEBD3", "#FFF4FA", "#C9A8F7"];
  paintedLathe(b, M, crownRows, L(b, 10, 8, 6), (row) => cols[row % cols.length]!, 0.18);
  M.use(b, "berry");
  lump(b, 0.22, 0, 4.78, 0, [1, 1, 1], 0.1, 0);
  if (b.lod === 0) {
    // gumdrops around the foot
    for (let i = 0; i < 3; i++) {
      const a = (TAU * i) / 3 + 0.6;
      M.use(b, "paint").colour(cols[i]!);
      at(b, 0.9 * cos(a), -0.05, 0.9 * sin(a), () => lathe(b, [[0.2, 0], [0.18, 0.15], [0.08, 0.28], [0, 0.3]], 6));
    }
  }
}

function crystalTree(b: B, M: Mats): void {
  M.use(b, "rockShade");
  grounded(b, 1.1, 0, 0, [1.35, 0.55, 1.25], 0.2, 0.3);
  M.use(b, "crystal");
  // central spire and a ring of smaller hexagonal crystals leaning outwards
  lathe(b, [[0.36, -0.2], [0.5, 0.4], [0.42, 4.3], [0, 6.0]], 6);
  const n = L(b, 6, 5, 3);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n + 0.4;
    const h = 1.5 + ((i * 7) % 5) * 0.45;
    const r = 0.2 + (h - 1.5) * 0.06;
    b.with(() => {
      b.translate(0.55 * cos(a), 0.1, 0.55 * sin(a));
      orientOut(b, a, 0.32 + (i % 2) * 0.18);
      lathe(b, [[r * 0.8, -0.3], [r, 0.1], [r, h * 0.72], [0, h]], b.lod >= 2 ? 4 : 6, i);
    });
  }
}

function saguaro(b: B, M: Mats): void {
  M.use(b, "cactus");
  const n = L(b, 14, 10, 6);
  ribLathe(b, [[0.38, -0.25], [0.41, 0.3], [0.37, 3.1], [0.32, 3.6], [0.18, 3.92], [0, 4.0]], n, 0.12);
  const arms: [number, number, number][] = [[1, 1.4, 1.4], [-1, 2.0, 1.1]];
  for (const [s, h0, up] of arms) {
    const pts: V3[] = [[0, h0, 0], [0.55 * s, h0 + 0.05, 0.05], [0.78 * s, h0 + 0.4, 0.05], [0.8 * s, h0 + 0.4 + up, 0.05]];
    tube(b, pts, [0.23, 0.22, 0.21, 0.2], L(b, 8, 6, 4), false);
    at(b, 0.8 * s, h0 + 0.4 + up, 0.05, () => sphere(b, 0.2, L(b, 8, 6, 4), b.lod >= 2 ? 2 : 3));
  }
  if (b.lod < 2) {
    for (let i = 0; i < 3; i++) {
      const a = (TAU * i) / 3;
      at(b, 0.16 * cos(a), 3.95, 0.16 * sin(a), () => flower(b, M, i % 2 ? "#FFF4FA" : "#F6A6C0", 0.12, "#FFC24B"));
    }
  }
}

function bananaPlant(b: B, M: Mats): void {
  const stems: [number, number, number, number][] = [[0, 0, 2.2, 0.0], [0.45, 0.2, 1.7, 0.5], [-0.35, 0.35, 1.5, -0.4]];
  const n = b.lod >= 2 ? 2 : 3;
  for (let i = 0; i < n; i++) {
    const [x, z, h, lean] = stems[i]!;
    M.use(b, "leafLight");
    tube(b, [[x, -0.2, z], [x + lean * 0.1, h * 0.6, z], [x + lean * 0.2, h, z]], [0.17, 0.13, 0.1], L(b, 6, 5, 4), true);
    const leaves = L(b, 3, 2, 2);
    for (let k = 0; k < leaves; k++) {
      const a = (TAU * (k + i * 0.37)) / leaves + i;
      M.use(b, k % 2 ? "leaf" : "leafLight");
      at(b, x + lean * 0.2, h - 0.05, z, () => {
        b.rotateY(a);
        frond(b, 1.9 + (k % 2) * 0.3, 0.42, 0.85, 1.15, L(b, 5, 4, 3), "paddle");
      });
    }
  }
  if (b.lod < 2) {
    // hanging banana bunch and purple bud on the tallest stem
    M.use(b, "paint").colour("#FFD84A");
    for (let k = 0; k < L(b, 5, 3, 0); k++) {
      const a = (TAU * k) / 5;
      at(b, 0.18 + 0.1 * cos(a), 1.55 - (k % 2) * 0.1, 0.1 * sin(a), () => (b.rotateZ(PI + 0.5), cone(b, 0.06, 0.32, 4)));
    }
    M.use(b, "paint").colour("#7A3A6E");
    at(b, 0.25, 1.25, 0, () => lathe(b, [[0, -0.28], [0.1, -0.1], [0.07, 0.05], [0, 0.1]], 5));
  }
}

function kelp(b: B, M: Mats): void {
  M.use(b, "rock");
  grounded(b, 0.4, 0, 0, [1.3, 0.5, 1.2], 0.1, 0.3, 0);
  const stalks = L(b, 3, 3, 2);
  for (let s = 0; s < stalks; s++) {
    M.use(b, s % 2 ? "leafLight" : "kelp");
    const a = (TAU * s) / stalks + b.rng.float();
    const ox = 0.25 * cos(a), oz = 0.25 * sin(a);
    // 6.5-10 m stalks: a kelp forest is tall.
    const h = 6.5 + b.rng.float() * 3.5;
    const segs = L(b, 9, 6, 4);
    const path: V3[] = [];
    for (let k = 0; k <= segs; k++) path.push([ox + 0.35 * sin(k * 1.1 + s), -0.2 + (h * k) / segs, oz + 0.2 * cos(k * 0.9 + s)]);
    tube(b, path, path.map((_, k) => 0.12 - (k * 0.07) / segs), 4, false);
    for (let k = 1; k < segs; k++) {
      const p = path[k]!;
      const sd2 = k % 2 ? 1 : -1;
      at(b, p[0], p[1], p[2], () => {
        b.rotateY(a + sd2 * 0.8);
        frond(b, 1.1, 0.3, 0.6, 0.2, 2, "lance");
      });
      if (b.lod === 0 && k % 2) at(b, p[0], p[1] + 0.05, p[2], () => sphere(b, 0.08, 4, 2));
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Bushes
// ------------------------------------------------------------------------------------------------

const BUSH_LAYOUT: [number, number, number, number][] = [[0, 0.55, 0, 0.72], [0.62, 0.42, 0.25, 0.52], [-0.58, 0.45, -0.1, 0.54], [0.12, 0.45, -0.58, 0.5], [-0.25, 0.4, 0.55, 0.46]];

function bushBody(b: B, M: Mats, a: string, c: string, n = L(b, 5, 4, 3), snow = false): void {
  for (let i = 0; i < n; i++) {
    const [x, y, z, r] = BUSH_LAYOUT[i]!;
    M.use(b, i % 2 ? c : a);
    const f = 0.55;
    at(b, x, y, z, () => blob(b, r, b.rng, { subdiv: i === 0 ? sd(b) : 0, roughness: 0.3, floor: f }));
    if (snow) {
      M.use(b, "snow");
      lump(b, r * 0.95, x, y + r * 0.38, z, [1.1, 0.55, 1.1], 0.15, 0);
    }
  }
}

function berryBush(b: B, M: Mats): void {
  bushBody(b, M, "leafDark", "leaf");
  M.use(b, "berry");
  const n = L(b, 14, 8, 5);
  for (let i = 0; i < n; i++) {
    const [x, y, z, r] = BUSH_LAYOUT[i % 4]!;
    const a = b.rng.float() * TAU, t = 0.25 + b.rng.float() * 0.9;
    at(b, x + r * 0.95 * cos(a) * sin(t + 0.4), y + r * cos(t) * 0.9, z + r * 0.95 * sin(a) * sin(t + 0.4), () => gem(b, 0.075, 0.07, 0.07, 4, a));
  }
}

function hibiscus(b: B, M: Mats): void {
  bushBody(b, M, "leafDark", "leaf", L(b, 4, 3, 3));
  const n = L(b, 6, 4, 3);
  const cols = ["#F2507A", "#E8304A", "#FF8AB0"];
  for (let i = 0; i < n; i++) {
    const [x, y, z, r] = BUSH_LAYOUT[i % 4]!;
    const a = (TAU * i) / n + 0.4;
    const t = 0.7 + (i % 2) * 0.35;
    at(b, x + r * 1.0 * cos(a) * sin(t), y + r * 1.0 * cos(t), z + r * 1.0 * sin(a) * sin(t), () => (orientOut(b, a, t), flower(b, M, cols[i % 3]!, 0.36, "#FFC24B")));
  }
}

function dryBush(b: B, M: Mats): void {
  M.use(b, "twig");
  const n = L(b, 18, 11, 7);
  const c: V3 = [0, 0.42, 0];
  for (let i = 0; i < n; i++) {
    const u = b.rng.float() * TAU, v = b.rng.float() * 2 - 1;
    const w = b.rng.float() * TAU, x = b.rng.float() * 2 - 1;
    const p = (a: number, z: number, r: number): V3 => {
      const s = Math.sqrt(1 - z * z);
      return [c[0] + r * s * cos(a), c[1] + r * z * 0.85, c[2] + r * s * sin(a)];
    };
    tube(b, [p(u, v, 0.48), p((u + w) / 2, (v + x) / 2, 0.1), p(w, x, 0.46)], [0.025, 0.03, 0.02], 3, false);
  }
  tube(b, [[0, -0.1, 0], [0.02, 0.3, 0]], [0.05, 0.04], 3, false);
}

function fern(b: B, M: Mats): void {
  const n = L(b, 8, 6, 5);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n + b.rng.float() * 0.4;
    M.use(b, i % 2 ? "leafLight" : "leaf");
    at(b, 0, 0.02, 0, () => {
      b.rotateY(a);
      frond(b, 0.95 + b.rng.float() * 0.25, 0.2, 1.05, 1.25, L(b, 4, 3, 3), "lance", 0.45);
    });
  }
}

function reeds(b: B, M: Mats): void {
  const n = L(b, 10, 7, 4);
  for (let i = 0; i < n; i++) {
    const a = b.rng.float() * TAU, d = b.rng.float() * 0.35;
    M.use(b, i % 2 ? "leaf" : "leafLight");
    blade(b, d * cos(a), d * sin(a), 1.1 + b.rng.float() * 0.5, 0.09, b.rng.float() * TAU, 0.15 + b.rng.float() * 0.2);
  }
  const tails = L(b, 4, 3, 2);
  for (let i = 0; i < tails; i++) {
    const a = (TAU * i) / tails + 0.3, d = 0.15 + (i % 2) * 0.15;
    const x = d * cos(a), z = d * sin(a), h = 1.35 + (i % 3) * 0.15, lx = 0.08 * cos(a), lz = 0.08 * sin(a);
    M.use(b, "leafDark");
    tube(b, [[x, -0.1, z], [x + lx, h, z + lz]], [0.025, 0.02], 3, false);
    M.use(b, "trunkDark");
    at(b, x + lx * 1.05, h, z + lz * 1.05, () => (cylinder(b, 0.065, 0.06, 0.32, L(b, 5, 4, 3)), b.lod < 2 && cylinder(b, 0.015, 0, 0.14, 3, { y0: 0.32 })));
  }
}

function tallGrass(b: B, M: Mats): void {
  const n = L(b, 16, 10, 6);
  for (let i = 0; i < n; i++) {
    const a = b.rng.float() * TAU, d = b.rng.float() * 0.32;
    M.use(b, i % 3 ? "grass" : "grassShade");
    blade(b, d * cos(a), d * sin(a), 0.75 + b.rng.float() * 0.4, 0.17, a + (b.rng.float() - 0.5), 0.25 + b.rng.float() * 0.25);
  }
  if (b.lod === 0) {
    M.use(b, "straw");
    for (let i = 0; i < 3; i++) {
      const a = (TAU * i) / 3, x = 0.12 * cos(a), z = 0.12 * sin(a);
      tube(b, [[x, 0, z], [x * 2, 1.05, z * 2]], [0.015, 0.012], 3, false);
      at(b, x * 2, 1.05, z * 2, () => gem(b, 0.04, 0.16, 0.04, 3));
    }
  }
}

function coral(b: B, M: Mats): void {
  M.use(b, "rock");
  grounded(b, 0.5, 0, 0, [1.4, 0.45, 1.2], 0.1, 0.3, 0);
  const tips: V3[] = [];
  M.use(b, "coral");
  for (let k = 0; k < 3; k++) {
    const a = (TAU * k) / 3 + 0.4;
    branch(b, [0.2 * cos(a) - 0.2, 0.0, 0.2 * sin(a)], norm3([0.45 * cos(a), 1, 0.45 * sin(a)]), 0.55, 0.13, L(b, 2, 1, 1), tips, 0.7);
  }
  if (b.lod === 0) for (const p of tips.slice(0, 6)) at(b, p[0], p[1], p[2], () => gem(b, 0.08, 0.08, 0.04, 4));
  // brain coral
  M.use(b, "coral2");
  grounded(b, 0.42, 0.55, 0.35, [1.1, 0.75, 1.1], 0.05, 0.35, 0);
  // fan coral: double-sided jagged fan
  if (b.lod < 2) {
    M.use(b, "paint").colour("#B07AE8");
    at(b, -0.35, 0.05, -0.3, () => {
      b.rotateY(0.5);
      const n = L(b, 7, 5, 4);
      const pts: V3[] = [];
      for (let i = 0; i <= n; i++) {
        const a = PI * 0.12 + (PI * 0.76 * i) / n;
        const r = 0.95 * (i % 2 ? 0.88 : 1);
        pts.push([r * cos(a), r * sin(a), 0]);
      }
      const j = b.nextJitter();
      for (let i = 0; i < n; i++) dtri(b, [0, 0, 0], pts[i]!, pts[i + 1]!, j);
    });
  }
}

// ------------------------------------------------------------------------------------------------
// Ground cover
// ------------------------------------------------------------------------------------------------

function grassTuft(b: B, M: Mats, a: string, c: string, h: number, w: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const ang = (TAU * i) / n + b.rng.float() * 0.6;
    const d = 0.04 + b.rng.float() * 0.12;
    M.use(b, i % 2 ? a : c);
    blade(b, d * cos(ang), d * sin(ang), h * (0.7 + b.rng.float() * 0.45), w, ang + HALF_PI * (b.rng.float() - 0.5), 0.3 + b.rng.float() * 0.35);
  }
}

function wildflowers(b: B, M: Mats): void {
  M.use(b, "leaf");
  grounded(b, 0.3, 0, 0, [1.25, 0.3, 1.1], 0.05, 0.3, 0);
  const cols = ["#F6A6C0", "#FFC24B", "#FFF4FA", "#B08BF6", "#7FB8F0"];
  const n = L(b, 5, 4, 3);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n + b.rng.float() * 0.5;
    const d = i === 0 ? 0 : 0.18 + b.rng.float() * 0.18;
    const h = 0.28 + b.rng.float() * 0.2;
    const x = d * cos(a), z = d * sin(a);
    M.use(b, "leaf");
    tube(b, [[x, 0, z], [x * 1.2, h, z * 1.2]], [0.02, 0.016], 3, false);
    at(b, x * 1.2, h, z * 1.2, () => flower(b, M, cols[(i + b.rng.int(0, 4)) % cols.length]!, 0.14, b.lod < 1 ? "#FFE27A" : null, 5, false));
  }
}

function mushroomCluster(b: B, M: Mats, glow: boolean): void {
  const n = L(b, 4, 3, 2);
  const spots: [number, number, number, number][] = [[0, 0, 0.42, 0.21], [0.27, 0.14, 0.3, 0.15], [-0.22, 0.17, 0.25, 0.13], [0.06, -0.27, 0.19, 0.1]];
  for (let i = 0; i < n; i++) {
    const [x, z, h0, r] = spots[i]!;
    const h = glow ? h0 * 1.3 : h0;
    b.with(() => {
      b.translate(x, 0, z);
      b.rotateZ((i % 2 ? 1 : -1) * 0.08 * i);
      M.use(b, "stem");
      cylinder(b, r * 0.32, r * 0.25, h + 0.04, L(b, glow ? 4 : 5, 4, 3), { y0: -0.04, capBottom: false, capTop: false });
      if (glow) M.use(b, "glowCap");
      else M.use(b, "paint").colour(i % 2 ? "#B0703E" : "#E8503A");
      if (glow) lathe(b, [[r * 0.3, h - r * 0.2], [r, h - r * 0.1], [r * 0.7, h + r * 0.5], [0, h + r * 0.75]], L(b, 5, 5, 4));
      else lathe(b, [[r * 0.25, h], [r, h + r * 0.1], [0, h + r * 0.7]], L(b, 6, 5, 4));
    });
  }
}

function shells(b: B, M: Mats): void {
  b.scale(1.4);
  // conch: twisted cone lying on its side
  M.use(b, "paint").colour("#F6C8B0");
  at(b, 0.05, 0.1, 0.05, () => {
    b.rotateY(0.6);
    b.rotateZ(HALF_PI - 0.25);
    ribLathe(b, [[0.03, -0.2], [0.11, -0.08], [0.14, 0.05], [0.1, 0.14], [0, 0.22]], L(b, 8, 6, 6), 0.18, 0, true);
  });
  const fans = L(b, 2, 1, 1);
  const cols = ["#FFE3D0", "#F6A6A0"];
  for (let f = 0; f < fans; f++) {
    M.use(b, "paint").colour(cols[f]!);
    at(b, f ? 0.22 : -0.24, 0.01, f ? -0.2 : 0.18, () => {
      b.rotateY(f ? 2.2 : -0.7);
      const n = L(b, 7, 5, 4);
      const R = f ? 0.15 : 0.2;
      const pts: V3[] = [];
      for (let i = 0; i <= n; i++) {
        const a = 0.1 + ((PI - 0.2) * i) / n;
        pts.push([R * cos(a), i % 2 ? 0.07 : 0.03, R * sin(a)]);
      }
      const j = b.nextJitter();
      for (let i = 0; i < n; i++) dtri(b, [0, 0.02, -0.02], pts[i]!, pts[i + 1]!, j);
    });
  }
}

function coconuts(b: B, M: Mats): void {
  M.use(b, "trunkDark");
  const n = L(b, 3, 3, 2);
  const spots: V3[] = [[0, 0, 0], [0.3, 0, 0.12], [0.1, 0, -0.28]];
  for (let i = 0; i < n; i++) {
    const p = spots[i]!;
    grounded(b, 0.17, p[0], p[2], [1, 0.95, 1.12], 0.03, 0.15, 0);
  }
  if (b.lod < 2) {
    // split half showing the white flesh
    at(b, -0.28, 0.0, 0.18, () => {
      b.rotateX(-0.3);
      M.use(b, "trunkDark");
      lathe(b, [[0.03, -0.02], [0.13, 0.04], [0.16, 0.13]], 6);
      M.use(b, "paint").colour("#FFF6E8");
      disc(b, 0.155, 6, 0.13);
    });
  }
}

function pebbles(b: B, M: Mats): void {
  const n = L(b, 7, 5, 3);
  for (let i = 0; i < n; i++) {
    M.use(b, i % 2 ? "rock" : "rockShade");
    const a = (TAU * i) / n + b.rng.float() * 0.6;
    const d = i === 0 ? 0 : 0.2 + b.rng.float() * 0.3;
    const r = i === 0 ? 0.24 : 0.1 + b.rng.float() * 0.12;
    grounded(b, r, d * cos(a), d * sin(a), [1.2, 0.6, 1], 0.03, 0.35, 0);
  }
}

function snowTuft(b: B, M: Mats): void {
  M.use(b, "snow");
  grounded(b, 0.4, 0, 0, [1.25, 0.32, 1.1], 0.06, 0.25, 0);
  const n = L(b, 5, 4, 3);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n + b.rng.float() * 0.5;
    M.use(b, i % 2 ? "leafDark" : "leaf");
    blade(b, 0.12 * cos(a), 0.12 * sin(a), 0.3 + b.rng.float() * 0.15, 0.08, a, 0.35);
  }
}

// ------------------------------------------------------------------------------------------------
// Rocks
// ------------------------------------------------------------------------------------------------

function sandstone(b: B, M: Mats): void {
  M.use(b, "sandstone");
  const n = L(b, 9, 7, 6);
  const noise = noiseArr(b, n);
  const bands: [number, number, number, number][] = [[-0.3, 0.9, 2.0, 1.0], [0.9, 1.7, 1.75, 0.86], [1.7, 2.5, 1.55, 1.0], [2.5, 3.0, 1.62, 0.8]];
  const tints: V3[] = [[1, 1, 1], [0.93, 0.78, 0.7], [1, 0.95, 0.88], [0.9, 0.72, 0.62]];
  const count = b.lod >= 2 ? 3 : 4;
  for (let i = 0; i < count; i++) {
    const [y0, y1, r] = bands[i]!;
    b.colour(tints[i]!);
    const lo = noisyRing(n, r * 1.15, r * 0.85, y0, noise, 0.25, 0.2);
    const hi = noisyRing(n, r * 1.15 * 0.93, r * 0.85 * 0.93, y1, noise, 0.25, 0.2);
    loft(b, [lo, hi], { capEnd: i === count - 1 });
    if (i + 1 < count) {
      // ledge between bands
      const r2 = bands[i + 1]![2];
      const inner = noisyRing(n, r2 * 1.15, r2 * 0.85, y1, noise, 0.25, 0.2);
      if (r2 < r * 0.93) loft(b, [hi, inner]);
    }
  }
  if (b.lod < 2) {
    b.colour([0.93, 0.78, 0.7]);
    grounded(b, 0.6, 2.2, 0.8, [1.2, 0.7, 1], 0.1, 0.35, 0);
  }
}

function basalt(b: B, M: Mats): void {
  const cols: [number, number, number][] = [[0, 0, 3.0], [0.76, 0, 2.4], [0.38, 0.66, 2.1], [-0.38, 0.66, 2.6], [-0.76, 0, 1.8], [-0.38, -0.66, 2.2], [0.38, -0.66, 1.5], [1.4, 0.7, 1.0], [-1.3, -0.75, 0.8], [1.2, -0.9, 0.6]];
  const n = L(b, 10, 7, 5);
  for (let i = 0; i < n; i++) {
    const [x, z, h] = cols[i]!;
    const hh = h * (0.9 + b.rng.float() * 0.2);
    b.with(() => {
      b.translate(x, -0.3, z);
      b.rotateZ((b.rng.float() - 0.5) * 0.06);
      M.use(b, "basalt");
      cylinder(b, 0.42, 0.4, hh + 0.3, 6, { capTop: false, capBottom: false, phase: PI / 6 });
      M.use(b, "rockShade");
      disc(b, 0.4, 6, hh + 0.3, PI / 6);
    });
  }
}

function frozenRock(b: B, M: Mats): void {
  M.use(b, "rockShade");
  grounded(b, 1.0, 0, 0, [1.25, 0.85, 1], 0.15, 0.3);
  M.use(b, "snow");
  lump(b, 0.95, 0.05, 0.98, 0, [1.25, 0.38, 1.05], 0.2, 0);
  M.use(b, "ice");
  const n = L(b, 3, 2, 1);
  for (let i = 0; i < n; i++) {
    const a = 0.6 + i * 1.9;
    at(b, 1.0 * cos(a), -0.1, 0.8 * sin(a), () => (b.rotateY(a), b.rotateZ(-0.35), lathe(b, [[0.12, 0], [0.15, 0.2], [0, 0.95 - i * 0.2]], 4)));
  }
}

function iceShard(b: B, M: Mats): void {
  M.use(b, "snow");
  grounded(b, 0.8, 0, 0, [1.3, 0.3, 1.2], 0.1, 0.25, 0);
  M.use(b, "ice");
  const n = L(b, 6, 4, 3);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / Math.max(1, n - 1) + b.rng.float() * 0.5;
    const tilt = i === 0 ? 0.05 : 0.3 + b.rng.float() * 0.35;
    const h = i === 0 ? 2.4 : 0.9 + b.rng.float() * 0.9;
    const r = i === 0 ? 0.32 : 0.16 + b.rng.float() * 0.08;
    b.with(() => {
      if (i > 0) b.translate(0.35 * cos(a), 0, 0.35 * sin(a));
      b.rotateY(-a);
      b.rotateZ(-tilt);
      lathe(b, [[r * 0.8, -0.3], [r, 0.1], [r * 0.85, h * 0.7], [0, h]], 4, b.rng.float());
    });
  }
}

function flatStone(b: B, M: Mats): void {
  M.use(b, "stone");
  const n = L(b, 9, 7, 5);
  const noise = noiseArr(b, n);
  const lo = noisyRing(n, 0.68 * 0.92, 0.55 * 0.92, -0.14, noise, 0.3);
  const mid = noisyRing(n, 0.68, 0.55, 0.1, noise, 0.3);
  const top = noisyRing(n, 0.68 * 0.86, 0.55 * 0.86, 0.17, noise, 0.3);
  loft(b, [lo, mid, top], { capEnd: true });
}

// ------------------------------------------------------------------------------------------------
// Logs
// ------------------------------------------------------------------------------------------------

function fallenLog(b: B, M: Mats): void {
  const r = 0.36, half = 1.6;
  const s = L(b, 8, 6, 5);
  b.with(() => {
    b.translate(0, r - 0.1, 0);
    b.rotateY(0.1);
    b.rotateZ(HALF_PI);
    M.use(b, "trunk");
    cylinder(b, r, r * 0.92, half * 2, s, { y0: -half, capTop: false, capBottom: false });
    b.with(() => (b.translate(0, half, 0), endGrain(b, M, r * 0.92, s)));
    b.with(() => (b.translate(0, -half, 0), b.scale(1, -1, 1), endGrain(b, M, r, s)));
    if (b.lod < 2) {
      M.use(b, "trunk");
      // broken branch stub
      tube(b, [[r * 0.6, 0.3, 0.1], [r + 0.35, 0.55, 0.25]], [0.1, 0.07], 4, true);
    }
  });
  if (b.lod < 2) {
    M.use(b, "moss");
    lump(b, 0.45, -0.4, r * 2 - 0.14, 0.02, [1.6, 0.28, 0.75], 0.2, 0);
  }
  if (b.lod === 0) {
    M.use(b, "cap");
    at(b, 0.6, 0.0, r * 0.95, () => (lathe(b, [[0.04, -0.02], [0.05, 0.2], [0.2, 0.22], [0, 0.34]], 6), at(b, 0.18, 0, 0.12, () => lathe(b, [[0.03, -0.02], [0.04, 0.12], [0.13, 0.14], [0, 0.22]], 5))));
  }
}

function stump(b: B, M: Mats): void {
  const s = L(b, 9, 7, 5);
  M.use(b, "trunk");
  lathe(b, [[0.62, -0.25], [0.55, 0.08], [0.45, 0.28], [0.43, 0.55]], s);
  if (b.lod < 2) roots(b, L(b, 5, 3, 0), 0.58, 0.38, 0.25, 0.4);
  at(b, 0, 0.555, 0, () => endGrain(b, M, 0.43, s));
  if (b.lod === 0) {
    M.use(b, "moss");
    lump(b, 0.25, -0.38, 0.22, 0.25, [0.6, 1, 1], 0.2, 0);
  }
}

function driftwood(b: B, M: Mats): void {
  M.use(b, "drift");
  const sides = L(b, 6, 5, 4);
  tube(b, [[-1.3, 0.13, 0.25], [-0.45, 0.17, -0.1], [0.5, 0.15, 0.18], [1.35, 0.08, -0.15]], [0.19, 0.2, 0.15, 0.07], sides, true);
  if (b.lod < 2) {
    tube(b, [[-0.45, 0.2, -0.1], [-0.2, 0.3, -0.65], [0.15, 0.2, -0.95]], [0.09, 0.07, 0.03], 4, false);
    tube(b, [[0.5, 0.2, 0.18], [0.85, 0.35, 0.6]], [0.08, 0.03], 3, false);
  }
  grounded(b, 0.3, -1.35, 0.25, [1, 0.9, 1.1], 0.05, 0.35, 0);
}

// ------------------------------------------------------------------------------------------------
// Specials
// ------------------------------------------------------------------------------------------------

function snowman(b: B, M: Mats): void {
  M.use(b, "snow");
  const sg = L(b, 9, 7, 6), rg = L(b, 5, 4, 4);
  at(b, 0, 0.45, 0, () => (b.scale(1, 0.9, 1), sphere(b, 0.58, sg, rg)));
  at(b, 0, 1.17, 0, () => sphere(b, 0.42, sg, rg));
  at(b, 0, 1.76, 0, () => sphere(b, 0.3, sg, rg));
  M.use(b, "paint").colour("#F28A2E");
  at(b, 0, 1.78, 0.27, () => (b.rotateX(HALF_PI), cone(b, 0.06, 0.32, L(b, 5, 4, 3))));
  M.use(b, "paint").colour("#D9503A");
  cylinder(b, 0.36, 0.36, 0.12, L(b, 8, 7, 5), { y0: 1.45 });
  if (b.lod < 2) boxC(b, 0.18, 1.3, 0.33, 0.14, 0.32, 0.05);
  M.use(b, "ink");
  for (const s of [-1, 1]) at(b, s * 0.1, 1.86, 0.25, () => gem(b, 0.04, 0.04, 0.04, 4));
  if (b.lod < 2) {
    for (let i = 0; i < 3; i++) at(b, 0, 1.0 + i * 0.16, 0.4 - i * 0.01, () => gem(b, 0.045, 0.04, 0.04, 4));
    if (b.lod === 0) for (let i = 0; i < 5; i++) at(b, -0.12 + i * 0.06, 1.66 + (i === 0 || i === 4 ? 0.03 : 0), 0.27, () => gem(b, 0.025, 0.025, 0.025, 3));
  }
  // top hat
  cylinder(b, 0.34, 0.34, 0.04, L(b, 8, 7, 5), { y0: 1.98 });
  cylinder(b, 0.22, 0.24, 0.34, L(b, 8, 7, 5), { y0: 2.0 });
  if (b.lod < 2) {
    M.use(b, "paint").colour("#D9503A");
    cylinder(b, 0.235, 0.24, 0.07, L(b, 8, 7, 5), { y0: 2.04, capTop: false, capBottom: false });
  }
  M.use(b, "trunkDark");
  for (const s of [-1, 1]) {
    const p: V3[] = [[s * 0.3, 1.25, 0], [s * 0.7, 1.45, 0.05], [s * 0.95, 1.65, 0.05]];
    tube(b, p, [0.035, 0.03, 0.02], 3, false);
    if (b.lod < 2) tube(b, [p[1]!, [s * 0.9, 1.45, 0.15]], [0.02, 0.012], 3, false);
  }
}

function bones(b: B, M: Mats): void {
  M.use(b, "bone");
  tube(b, [[0, 0.12, -0.75], [0, 0.24, -0.1], [0, 0.2, 0.45], [0, 0.1, 0.8]], [0.06, 0.07, 0.06, 0.04], L(b, 5, 4, 3), false);
  const ribs = L(b, 5, 4, 2);
  for (let i = 0; i < ribs; i++) {
    const z = -0.45 + i * (0.8 / Math.max(1, ribs - 1));
    const w = 0.5 - Math.abs(i - (ribs - 1) / 2) * 0.06;
    for (const s of [-1, 1]) tube(b, [[0, 0.24, z], [s * w * 0.55, 0.42, z + 0.03], [s * w, 0.26, z + 0.06], [s * w * 1.05, 0.0, z + 0.08]], [0.04, 0.035, 0.03, 0.025], 3, false);
  }
  // skull
  at(b, 0.75, 0.0, 1.0, () => {
    b.rotateY(-0.7);
    M.use(b, "bone");
    lump(b, 0.24, 0, 0.2, 0, [0.95, 0.85, 1.1], 0.12, sd(b));
    boxC(b, 0, 0.1, 0.22, 0.24, 0.13, 0.2);
    M.use(b, "ink");
    for (const s of [-1, 1]) at(b, s * 0.09, 0.24, 0.24, () => (b.rotateX(HALF_PI), disc(b, 0.055, 5, 0)));
  });
  if (b.lod < 2) {
    M.use(b, "bone");
    tube(b, [[-0.9, 0.06, 0.5], [-0.3, 0.06, 0.95]], [0.045, 0.045], 4, false);
    for (const p of [[-0.9, 0.06, 0.5], [-0.3, 0.06, 0.95]] as V3[]) lump(b, 0.08, p[0], p[1], p[2], [1.2, 1, 1], 0.2, 0);
  }
}

function tikiTorch(b: B, M: Mats): void {
  M.use(b, "bamboo");
  const s = L(b, 6, 5, 4);
  const segs = 4;
  for (let i = 0; i < segs; i++) {
    const y0 = -0.35 + i * 0.55;
    cylinder(b, 0.065, 0.06, 0.56, s, { y0, capBottom: i === 0, capTop: false });
    if (b.lod < 2 && i > 0) cylinder(b, 0.075, 0.075, 0.05, s, { y0: y0 - 0.02 });
  }
  M.use(b, "trunkDark");
  lathe(b, [[0.07, 1.82], [0.2, 2.02], [0.17, 2.18], [0.14, 2.16]], L(b, 7, 6, 5));
  if (b.lod < 2) cylinder(b, 0.205, 0.2, 0.05, L(b, 7, 6, 5), { y0: 2.0, capTop: false, capBottom: false });
  M.use(b, "flame");
  lathe(b, [[0.14, 2.14], [0.17, 2.3], [0.1, 2.55], [0, 2.82]], L(b, 6, 5, 4));
  if (b.lod < 2) at(b, 0.08, 2.35, 0.03, () => (b.rotateZ(-0.3), cone(b, 0.06, 0.32, 4)));
  M.use(b, "flameCore");
  lathe(b, [[0.06, 2.16], [0.11, 2.3], [0.06, 2.46], [0, 2.6]], L(b, 5, 4, 4));
}

function hayBale(b: B, M: Mats): void {
  const r = 0.52, half = 0.58, s = L(b, 10, 8, 6);
  b.with(() => {
    b.translate(0, r - 0.06, 0);
    b.rotateZ(HALF_PI);
    M.use(b, "straw");
    cylinder(b, r, r, half * 2, s, { y0: -half, capTop: false, capBottom: false });
    for (const end of [1, -1]) {
      b.with(() => {
        b.translate(0, end * half, 0);
        if (end < 0) b.scale(1, -1, 1);
        M.use(b, "straw");
        disc(b, r, s, 0);
        if (b.lod < 2) {
          b.grey(0.82);
          annulus(b, r * 0.35, r * 0.45, s, 0.005);
          annulus(b, r * 0.68, r * 0.76, s, 0.005);
        }
      });
    }
    if (b.lod < 2) {
      M.use(b, "trunkDark");
      for (const y of [-0.25, 0.25]) cylinder(b, r + 0.012, r + 0.012, 0.05, s, { y0: y, capTop: false, capBottom: false });
    }
  });
  if (b.lod === 0) {
    M.use(b, "straw");
    for (let i = 0; i < 4; i++) blade(b, -0.5 + i * 0.33, 0.48, 0.18, 0.08, 0.4 * i, 0.8);
  }
}

function fence(b: B, M: Mats): void {
  M.use(b, "trunk");
  for (const x of [-1.4, 1.4]) {
    box(b, [x - 0.09, -0.3, -0.09], [x + 0.09, 1.0, 0.09]);
    if (b.lod < 2) at(b, x, 1.0, 0, () => cone(b, 0.13, 0.16, 4, { phase: PI / 4 }));
  }
  M.use(b, "trunkDark");
  for (const [y, tilt] of [[0.42, 0.02], [0.8, -0.015]] as [number, number][]) {
    b.with(() => {
      b.translate(0, y, 0.12);
      b.rotateZ(tilt);
      boxC(b, 0, 0, 0, 3.1, 0.13, 0.06);
    });
  }
}

function scarecrow(b: B, M: Mats): void {
  M.use(b, "trunk");
  box(b, [-0.05, -0.4, -0.05], [0.05, 1.95, 0.05]);
  boxC(b, 0, 1.5, -0.02, 1.6, 0.08, 0.08);
  M.use(b, "paint").colour("#3E7CB1");
  b.with(() => {
    b.translate(0, 0.85, 0);
    box(b, [-0.3, 0, -0.17], [0.3, 0.72, 0.17]);
  });
  boxC(b, 0, 1.49, 0, 1.3, 0.24, 0.24);
  if (b.lod < 2) {
    M.use(b, "paint").colour("#D9503A");
    boxC(b, 0.12, 1.15, 0.175, 0.16, 0.16, 0.02);
    M.use(b, "paint").colour("#FFC24B");
    boxC(b, -0.4, 1.49, 0.125, 0.14, 0.14, 0.02);
  }
  // head: burlap sack
  M.use(b, "paint").colour("#D9B98A");
  lump(b, 0.24, 0, 1.86, 0, [1, 1.05, 0.95], 0.12, 0);
  M.use(b, "ink");
  for (const s of [-1, 1]) at(b, s * 0.08, 1.9, 0.215, () => (b.rotateX(HALF_PI), disc(b, 0.035, 4, 0)));
  if (b.lod < 2) boxC(b, 0, 1.79, 0.21, 0.16, 0.025, 0.02);
  // straw hat and stuffing
  M.use(b, "straw");
  cylinder(b, 0.38, 0.36, 0.04, L(b, 8, 7, 5), { y0: 2.02 });
  cone(b, 0.2, 0.32, L(b, 8, 7, 5), { y0: 2.05 });
  if (b.lod < 2) {
    for (const s of [-1, 1]) for (let k = 0; k < 3; k++) at(b, s * 0.68, 1.49, -0.08 + k * 0.08, () => (b.rotateZ(s * HALF_PI), blade(b, 0, 0, 0.22, 0.07, k, 0.4)));
    for (let k = 0; k < 4; k++) at(b, -0.2 + k * 0.13, 0.85, 0.05, () => (b.rotateX(PI), blade(b, 0, 0, 0.2, 0.08, k * 0.8, 0.3)));
  }
  if (b.lod === 0) {
    // a crow on the arm
    M.use(b, "ink");
    lump(b, 0.11, -0.62, 1.65, 0, [1.3, 0.9, 0.8], 0.1, 0);
    lump(b, 0.07, -0.5, 1.74, 0, [1, 1, 1], 0.1, 0);
  }
}

function antenna(b: B, M: Mats): void {
  M.use(b, "metalDark");
  for (let i = 0; i < 3; i++) {
    const a = (TAU * i) / 3 + 0.3;
    tube(b, [[0.75 * cos(a), -0.2, 0.75 * sin(a)], [0.06 * cos(a), 1.6, 0.06 * sin(a)]], [0.07, 0.05], L(b, 5, 4, 3), false);
  }
  M.use(b, "metal");
  cylinder(b, 0.09, 0.05, 4.3, L(b, 6, 5, 4), { y0: 0 });
  if (b.lod < 2) for (const y of [1.0, 2.2]) cylinder(b, 0.2, 0.2, 0.06, L(b, 6, 5, 4), { y0: y });
  // dish facing +Z, tilted up
  at(b, 0, 2.95, 0.12, () => {
    b.rotateX(1.1);
    lathe(b, [[0.06, 0], [0.42, 0.1], [0.75, 0.32]], L(b, 10, 8, 6));
    M.use(b, "paint").colour("#E8EDF6");
    b.with(() => (b.translate(0, 0.012, 0), b.scale(-1, 1, 1), lathe(b, [[0.06, 0], [0.42, 0.1], [0.75, 0.32]], L(b, 10, 8, 6))));
    M.use(b, "metalDark");
    cylinder(b, 0.025, 0.015, 0.42, 3, { y0: 0.05 });
  });
  M.use(b, "sciGlow");
  at(b, 0, 4.35, 0, () => sphere(b, 0.13, L(b, 6, 5, 4), 3));
  if (b.lod < 2) {
    cylinder(b, 0.11, 0.11, 0.05, L(b, 6, 5, 4), { y0: 3.6 });
    cylinder(b, 0.1, 0.1, 0.05, L(b, 6, 5, 4), { y0: 3.85 });
  }
}

function cargoCrate(b: B, M: Mats): void {
  M.use(b, "paint").colour("#D6DCE8");
  bevelBox(b, 1.3, 0.95, 1.0, 0.08, -0.05);
  M.use(b, "metalDark");
  if (b.lod < 2) {
    for (const x of [-0.66, 0.66]) boxC(b, x, 0.425, 0, 0.06, 0.96, 1.04);
  }
  // hazard stripes along the front and back bottom band
  const n = L(b, 7, 5, 0);
  for (const zs of [1, -1]) {
    for (let i = 0; i < n; i++) {
      const x0 = -0.55 + (i * 1.1) / n;
      const w = 1.1 / n;
      M.use(b, "paint").colour(i % 2 ? "#2A1B3E" : "#FBC82A");
      const z = zs * 0.505;
      const P: V3[] = [[x0, 0.05, z], [x0 + w, 0.05, z], [x0 + w + 0.06, 0.25, z], [x0 + 0.06, 0.25, z]];
      if (zs > 0) b.quad(P[0]!, P[1]!, P[2]!, P[3]!);
      else b.quad(P[3]!, P[2]!, P[1]!, P[0]!);
    }
  }
  M.use(b, "sciGlow");
  boxC(b, 0, 0.62, 0.5, 0.5, 0.08, 0.03);
  if (b.lod < 2) {
    M.use(b, "paint").colour("#9AA6BE");
    at(b, 0.15, 0.9, -0.05, () => (b.rotateY(0.5), bevelBox(b, 0.6, 0.5, 0.55, 0.05)));
  }
}

function vent(b: B, M: Mats, theme: Theme): void {
  const sci = theme === "scifi";
  M.use(b, sci ? "metal" : "lavaRock");
  const s = L(b, 9, 7, 6);
  lathe(b, [[0.95, -0.15], [0.8, 0.22], [0.55, 0.36], [0.42, 0.14], [0.4, -0.05]], s, 0.2);
  M.use(b, sci ? "sciGlow" : "lava");
  disc(b, 0.45, s, 0.12);
  if (sci) {
    M.use(b, "metalDark");
    for (const x of [-0.2, 0, 0.2]) boxC(b, x, 0.2, 0, 0.06, 0.08, 0.86);
  } else if (b.lod < 2) {
    M.use(b, "lavaRock");
    for (let i = 0; i < 4; i++) grounded(b, 0.22, 1.0 * cos(i * 1.7), 1.0 * sin(i * 1.7), [1.2, 0.6, 1], 0.08, 0.3, 0);
  }
  if (b.lod === 0) {
    M.use(b, "smoke");
    lump(b, 0.32, 0.05, 0.75, 0, [1, 0.8, 1], 0.2, 0);
    lump(b, 0.24, -0.08, 1.2, 0.05, [1, 0.8, 1], 0.2, 0);
  }
}

function pumpkin(b: B, M: Mats): void {
  M.use(b, "pumpkin");
  ribLathe(b, [[0.12, -0.02], [0.38, 0.06], [0.49, 0.24], [0.43, 0.44], [0.16, 0.52], [0.06, 0.5]], L(b, 16, 12, 8), 0.16, 0);
  M.use(b, "trunkDark");
  tube(b, [[0, 0.46, 0], [0.03, 0.62, 0.02], [0.1, 0.68, 0.05]], [0.05, 0.04, 0.03], 4, true);
  if (b.lod < 2) {
    M.use(b, "leaf");
    at(b, 0.32, 0.03, 0.3, () => (b.rotateY(0.7), frond(b, 0.45, 0.22, 0.25, 0.4, 3, "lance")));
    if (b.lod === 0) tube(b, [[0.06, 0.5, 0], [0.25, 0.55, -0.15], [0.4, 0.35, -0.2], [0.55, 0.05, -0.1]], [0.02, 0.02, 0.018, 0.015], 3, false);
  }
}

function gravestone(b: B, M: Mats): void {
  M.use(b, "dirt");
  grounded(b, 0.42, 0, 0.5, [0.85, 0.32, 1.25], 0.08, 0.25, 0);
  M.use(b, "stone");
  b.with(() => {
    b.rotateZ(0.05);
    b.rotateX(-0.04);
    box(b, [-0.45, -0.3, -0.18], [0.45, 0.1, 0.18]);
    b.translate(0, 0.05, -0.1);
    extrude(b, archOutline(0.72, 1.05, L(b, 5, 4, 3)), 0.18);
    if (b.lod < 2) {
      M.use(b, "stoneShade");
      boxC(b, 0, 0.68, 0.2, 0.07, 0.34, 0.03);
      boxC(b, 0, 0.74, 0.2, 0.24, 0.07, 0.03);
    }
    if (b.lod === 0) {
      M.use(b, "moss");
      lump(b, 0.16, -0.3, 0.12, 0.1, [1, 0.6, 1], 0.2, 0);
    }
  });
}

function lantern(b: B, M: Mats): void {
  M.use(b, "trunkDark");
  cylinder(b, 0.09, 0.07, 2.4, L(b, 6, 5, 4), { y0: -0.35 });
  if (b.lod < 2) cylinder(b, 0.16, 0.14, 0.2, L(b, 6, 5, 4), { y0: -0.05 });
  boxC(b, 0, 1.98, 0.22, 0.06, 0.06, 0.5);
  M.use(b, "metalDark");
  // lantern hanging at the arm's end
  const y = 1.45, z = 0.42;
  box(b, [-0.16, y - 0.02, z - 0.16], [0.16, y + 0.03, z + 0.16]);
  at(b, 0, y + 0.42, z, () => cone(b, 0.24, 0.16, 4, { phase: PI / 4 }));
  if (b.lod < 2) {
    for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as V2[]) box(b, [dx * 0.13 - 0.02, y, z + dz * 0.13 - 0.02], [dx * 0.13 + 0.02, y + 0.42, z + dz * 0.13 + 0.02]);
    cylinder(b, 0.015, 0.015, 0.15, 3, { y0: y + 0.5 }); // hook (approx)
    box(b, [-0.01, y + 0.55, z - 0.01], [0.01, 1.98, z + 0.01]);
  }
  M.use(b, "lamp");
  box(b, [-0.11, y + 0.04, z - 0.11], [0.11, y + 0.38, z + 0.11]);
}

function cactusBarrel(b: B, M: Mats): void {
  M.use(b, "cactus");
  const n = L(b, 14, 10, 8);
  ribLathe(b, [[0.3, -0.1], [0.42, 0.15], [0.44, 0.42], [0.35, 0.64], [0.14, 0.74], [0, 0.75]], n, 0.15);
  if (b.lod < 2) at(b, 0.55, 0, 0.3, () => (b.scale(0.5), ribLathe(b, [[0.3, -0.1], [0.42, 0.15], [0.44, 0.42], [0.35, 0.64], [0.14, 0.74], [0, 0.75]], L(b, 10, 8, 6), 0.15)));
  const cols = ["#F27BB6", "#FFC24B", "#F27BB6"];
  for (let i = 0; i < L(b, 3, 2, 1); i++) {
    const a = (TAU * i) / 3;
    at(b, 0.13 * cos(a), 0.73, 0.13 * sin(a), () => flower(b, M, cols[i]!, 0.11, b.lod === 0 ? "#FFF4FA" : null));
  }
}

// ------------------------------------------------------------------------------------------------
// Landmarks
// ------------------------------------------------------------------------------------------------

function campfire(b: B, M: Mats): void {
  M.use(b, "rock");
  const n = L(b, 9, 7, 5);
  for (let i = 0; i < n; i++) {
    const a = (TAU * i) / n;
    grounded(b, 0.22 + (i % 2) * 0.04, 0.78 * cos(a), 0.78 * sin(a), [1.2, 0.75, 1], 0.06, 0.3, 0);
  }
  M.use(b, "ember");
  disc(b, 0.6, L(b, 8, 6, 5), 0.03);
  M.use(b, "trunk");
  const logs = L(b, 4, 3, 3);
  for (let i = 0; i < logs; i++) {
    const a = (TAU * i) / logs + 0.3;
    b.with(() => {
      b.translate(0.48 * cos(a), 0.02, 0.48 * sin(a));
      b.rotateY(-a);
      b.rotateZ(0.95);
      cylinder(b, 0.08, 0.07, 0.85, L(b, 5, 4, 4));
    });
  }
  M.use(b, "flame");
  lathe(b, [[0.28, 0.08], [0.34, 0.35], [0.18, 0.75], [0, 1.15]], L(b, 7, 6, 4));
  if (b.lod < 2) {
    for (let i = 0; i < 3; i++) {
      const a = (TAU * i) / 3;
      at(b, 0.18 * cos(a), 0.15, 0.18 * sin(a), () => (b.rotateY(-a), b.rotateZ(-0.25), lathe(b, [[0.1, 0], [0.12, 0.2], [0, 0.6]], 4)));
    }
  }
  M.use(b, "flameCore");
  lathe(b, [[0.16, 0.08], [0.2, 0.3], [0.1, 0.55], [0, 0.82]], L(b, 6, 5, 3));
  if (b.lod < 2) {
    // log seat on the far side
    b.with(() => {
      b.translate(-0.6, 0.2, -1.65);
      b.rotateY(0.35);
      b.rotateZ(HALF_PI);
      M.use(b, "trunk");
      cylinder(b, 0.24, 0.24, 1.4, L(b, 7, 6, 5), { y0: -0.7, capTop: false, capBottom: false });
      M.use(b, "bark");
      disc(b, 0.24, L(b, 7, 6, 5), 0.7);
      b.scale(1, -1, 1);
      disc(b, 0.24, L(b, 7, 6, 5), 0.7);
    });
  }
}

function well(b: B, M: Mats): void {
  const s = L(b, 12, 9, 6);
  M.use(b, "stone");
  const rows = L(b, 3, 2, 1);
  const h = 0.95;
  for (let i = 0; i < rows; i++) {
    b.grey(i % 2 ? 0.9 : 1);
    const y0 = -0.2 + (i * (h + 0.2)) / rows;
    cylinder(b, 1.0, 1.0, (h + 0.2) / rows, s, { y0, capTop: false, capBottom: false, phase: (i % 2) * (PI / s) });
  }
  b.grey(1);
  M.use(b, "stoneShade");
  // rim and inner wall
  annulus(b, 0.74, 1.06, s, h);
  cylinder(b, 1.06, 1.06, 0.08, s, { y0: h - 0.08, capTop: false, capBottom: false });
  b.with(() => {
    b.scale(-1, 1, 1);
    cylinder(b, 0.74, 0.74, 0.5, s, { y0: h - 0.5, capTop: false, capBottom: false });
  });
  M.use(b, "water");
  disc(b, 0.75, s, h - 0.45);
  // posts, roof, windlass
  M.use(b, "trunk");
  for (const x of [-0.92, 0.92]) box(b, [x - 0.08, h - 0.1, -0.08], [x + 0.08, 2.35, 0.08]);
  at(b, 0, 1.85, 0, () => (b.rotateZ(HALF_PI), cylinder(b, 0.07, 0.07, 2.0, L(b, 6, 5, 4), { y0: -1.0 })));
  if (b.lod < 2) {
    tube(b, [[1.0, 1.85, 0], [1.15, 1.85, 0], [1.15, 1.65, 0.15]], [0.03, 0.03, 0.03], 3, false);
    M.use(b, "trunkDark");
    cylinder(b, 0.02, 0.02, 0.55, 3, { y0: 1.3 });
    lathe(b, [[0.12, 1.02], [0.15, 1.3], [0.14, 1.32]], L(b, 7, 6, 5));
  }
  M.use(b, "roof");
  b.with(() => {
    b.translate(0, 2.3, 0);
    b.rotateY(HALF_PI);
    extrude(b, [[-0.95, 0], [0.95, 0], [0, 0.85]], 2.5, -1.25);
  });
}

function wedge(b: B, cx: number, cy: number, r0: number, r1: number, a0: number, a1: number, d: number): void {
  const P = (r: number, a: number, z: number): V3 => [cx + r * cos(a), cy + r * sin(a), z];
  loft(b, [
    [P(r0, a0, -d / 2), P(r1, a0, -d / 2), P(r1, a1, -d / 2), P(r0, a1, -d / 2)],
    [P(r0, a0, d / 2), P(r1, a0, d / 2), P(r1, a1, d / 2), P(r0, a1, d / 2)],
  ], { capStart: true, capEnd: true });
}

function ruinedArch(b: B, M: Mats): void {
  M.use(b, "stone");
  const d = 0.9;
  // plinth
  b.grey(0.92);
  box(b, [-2.7, -0.3, -0.75], [2.7, 0.12, 0.75]);
  // pillars of stacked, slightly offset blocks
  const pillar = (x: number, blocks: number) => {
    for (let i = 0; i < blocks; i++) {
      b.grey(i % 2 ? 0.88 : 1);
      const ox = (b.rng.float() - 0.5) * 0.08, oz = (b.rng.float() - 0.5) * 0.08;
      box(b, [x - 0.45 + ox, 0.12 + i * 0.68, -d / 2 + oz], [x + 0.45 + ox, 0.12 + (i + 1) * 0.68 - 0.03, d / 2 + oz]);
    }
  };
  if (b.lod >= 2) {
    box(b, [-2.35, 0.12, -d / 2], [-1.45, 0.12 + 6 * 0.68, d / 2]);
    box(b, [1.45, 0.12, -d / 2], [2.35, 0.12 + 4 * 0.68, d / 2]);
  } else {
    pillar(-1.9, 6);
    pillar(1.9, 4);
  }
  // arch voussoirs: left half survives up to near the keystone
  const cy = 0.12 + 6 * 0.68;
  const segs = L(b, 5, 4, 3);
  for (let i = 0; i < segs; i++) {
    const a0 = PI - (i * (PI * 0.47)) / segs, a1 = PI - ((i + 1) * (PI * 0.47)) / segs + 0.02;
    b.grey(i % 2 ? 0.9 : 1);
    wedge(b, 0, cy, 1.45, 2.35, a1, a0, d);
  }
  b.grey(1);
  if (b.lod < 2) {
    // a fallen springer still resting on the short pillar
    b.with(() => {
      b.translate(1.9, 0.12 + 4 * 0.68, 0);
      b.rotateZ(-0.35);
      box(b, [-0.45, 0, -d / 2], [0.45, 0.55, d / 2]);
    });
  }
  // fallen blocks and rubble
  if (b.lod < 2) {
    for (const [x, z, ry] of [[1.2, 1.6, 0.4], [2.6, 1.0, -0.3], [-0.2, -1.5, 0.9]] as V3[]) {
      b.with(() => {
        b.translate(x, 0, z);
        b.rotateY(ry);
        b.rotateZ(0.08);
        box(b, [-0.45, -0.15, -0.4], [0.45, 0.5, 0.4]);
      });
    }
    M.use(b, "stoneShade");
    for (let i = 0; i < L(b, 5, 3, 0); i++) grounded(b, 0.25, 1.9 + (b.rng.float() - 0.5) * 1.6, 0.9 + b.rng.float(), [1.2, 0.7, 1], 0.06, 0.35, 0);
  }
  // ivy
  M.use(b, "moss");
  lump(b, 0.5, -1.9, 3.6, 0.42, [1.2, 1.6, 0.35], 0.3, 0);
  if (b.lod < 2) {
    lump(b, 0.4, 1.95, 2.6, 0.38, [1.4, 0.5, 0.5], 0.3, 0);
    lump(b, 0.45, -1.45, cy + 1.6, 0.3, [1, 0.6, 1.4], 0.3, 0);
  }
}

function signpost(b: B, M: Mats): void {
  M.use(b, "trunk");
  box(b, [-0.07, -0.4, -0.07], [0.07, 2.35, 0.07]);
  if (b.lod < 2) at(b, 0, 2.35, 0, () => cone(b, 0.11, 0.14, 4, { phase: PI / 4 }));
  // all three boards face the front (+Z) enough to read, pointing different ways
  const boards: [number, number, number][] = [[2.0, 0.35, 1], [1.68, -0.3, -1], [1.36, -0.75, 1]];
  const n = L(b, 3, 3, 2);
  const cols = ["#E2B07A", "#D9A066", "#E8BC88"];
  for (let i = 0; i < n; i++) {
    const [y, yaw, dir] = boards[i]!;
    b.with(() => {
      b.translate(0, y, 0);
      b.rotateY(yaw);
      M.use(b, "paint").colour(cols[i]!);
      const l = 0.95, hh = 0.13;
      const poly: V2[] = dir > 0 ? [[-0.12, -hh], [l, -hh], [l + 0.2, 0], [l, hh], [-0.12, hh]] : [[0.12, -hh], [0.12, hh], [-l, hh], [-l - 0.2, 0], [-l, -hh]];
      extrude(b, poly, 0.05, 0.075);
      if (b.lod === 0) {
        M.use(b, "ink");
        const x0 = dir > 0 ? 0.1 : -0.85;
        boxC(b, x0 + 0.35, 0.02, 0.13, 0.55, 0.035, 0.01);
        boxC(b, x0 + 0.28, -0.05, 0.13, 0.4, 0.03, 0.01);
      }
    });
  }
  if (b.lod === 0) {
    M.use(b, "grass");
    for (let i = 0; i < 4; i++) blade(b, 0.12 * cos(i * 1.6), 0.12 * sin(i * 1.6), 0.3, 0.08, i * 1.6, 0.4);
  }
}

function rowboat(b: B, M: Mats): void {
  const st = L(b, 9, 6, 4);
  const half = 1.6;
  // stations along z: U cross-sections
  const prof = (z: number): V3[] => {
    const t = z / half;
    const w = 0.74 * Math.sqrt(Math.max(0.0025, 1 - t * t * (t > 0 ? 1 : 0.8)));
    const h = 0.58 + 0.14 * t * t;
    const keel = -0.04 + 0.12 * t * t;
    return [[-w, h, z], [-w * 0.9, keel + (h - keel) * 0.45, z], [-w * 0.5, keel + 0.04, z], [0, keel, z], [w * 0.5, keel + 0.04, z], [w * 0.9, keel + (h - keel) * 0.45, z], [w, h, z]];
  };
  const zs: number[] = [];
  for (let i = 0; i <= st; i++) zs.push(-half + (2 * half * i) / st);
  const outer = zs.map(prof);
  const inset = (p: V3, z: number): V3 => {
    const t = z / half;
    const h = 0.58 + 0.14 * t * t;
    return [p[0] * 0.9, Math.min(h, p[1] + 0.06), z];
  };
  const inner = outer.map((ring, i) => ring.map((p) => inset(p, zs[i]!)));
  const cols = ["#3E7FB8", "#3E7FB8", "#F6F0E4", "#F6F0E4"];
  for (let i = 0; i < st; i++) {
    const zc = (zs[i]! + zs[i + 1]!) / 2;
    for (let k = 0; k < 6; k++) {
      const a = outer[i]![k]!, c = outer[i]![k + 1]!, d = outer[i + 1]![k + 1]!, e = outer[i + 1]![k]!;
      // outer hull: painted bands (white sheer strake, blue bottom)
      M.use(b, "paint").colour(k === 0 || k === 5 ? cols[2]! : cols[0]!);
      const ctr: V3 = [0, 0.75, zc];
      const j = b.nextJitter();
      triOut(b, a, c, d, ctr, j);
      triOut(b, a, d, e, ctr, j);
      // inner hull (faces the boat's centreline)
      M.use(b, "trunk");
      const ia = inner[i]![k]!, ic = inner[i]![k + 1]!, id = inner[i + 1]![k + 1]!, ie = inner[i + 1]![k]!;
      const far: V3 = [0, -3, zc];
      const j2 = b.nextJitter();
      triOut(b, ia, ic, id, far, j2);
      triOut(b, ia, id, ie, far, j2);
    }
    // gunwales
    M.use(b, "trunkDark");
    for (const k of [0, 6]) {
      const a = outer[i]![k]!, c = outer[i + 1]![k]!, ia = inner[i]![k]!, ic = inner[i + 1]![k]!;
      const up: V3 = [a[0], a[1] - 5, a[2]];
      const j = b.nextJitter();
      triOut(b, a, c, ic, up, j);
      triOut(b, a, ic, ia, up, j);
    }
  }
  M.use(b, "trunk");
  for (const z of [-0.55, 0.55]) boxC(b, 0, 0.42, z, 1.28 - Math.abs(z) * 0.25, 0.06, 0.28);
  if (b.lod < 2) {
    M.use(b, "trunkDark");
    for (const s of [-1, 1]) {
      b.with(() => {
        b.translate(s * 0.35, 0.5, 0.05);
        b.rotateY(s * 0.12);
        b.rotateX(-0.08);
        tube(b, [[0, 0, -1.2], [0, 0, 0.9]], [0.035, 0.035], 4, true);
        boxC(b, 0, 0, -1.35, 0.16, 0.03, 0.42);
      });
    }
  }
}

function standingStones(b: B, M: Mats): void {
  const n = 6;
  const R = 3.0;
  const shown = L(b, 6, 6, 5);
  for (let i = 0; i < shown; i++) {
    const a = (TAU * i) / n + 0.25;
    const tri = i === 0 || i === 1;
    const h = tri ? 2.9 : 2.4 + b.rng.float() * 1.0;
    M.use(b, i % 3 === 2 ? "rockShade" : "rock");
    b.with(() => {
      b.translate(R * cos(a), 0, R * sin(a));
      b.rotateY(-a + HALF_PI);
      if (!tri) b.rotateZ((b.rng.float() - 0.5) * 0.12);
      const noise = noiseArr(b, 6);
      const np = L(b, 6, 5, 4);
      const ring = (w: number, dd: number, y: number, k: number): V3[] => noisyRing(np, w * k, dd * k, y, noise, 0.25, PI / np);
      loft(b, [ring(0.55, 0.32, -0.4, 1.05), ring(0.55, 0.32, h * 0.55, 1), ring(0.5, 0.28, h, tri ? 0.95 : 0.7)], { capEnd: true });
      if (b.lod === 0 && i % 2 === 0) {
        M.use(b, "moss");
        lump(b, 0.3, 0.05, h * 0.25, 0.25, [1.4, 1.2, 0.5], 0.3, 0);
      }
    });
  }
  // lintel across the first two stones
  M.use(b, "rock");
  const a0 = 0.25, a1 = 0.25 + TAU / n;
  const p0: V3 = [R * cos(a0), 0, R * sin(a0)], p1: V3 = [R * cos(a1), 0, R * sin(a1)];
  const mx = (p0[0] + p1[0]) / 2, mz = (p0[2] + p1[2]) / 2;
  const len = Math.sqrt((p1[0] - p0[0]) * (p1[0] - p0[0]) + (p1[2] - p0[2]) * (p1[2] - p0[2]));
  b.with(() => {
    b.translate(mx, 2.85, mz);
    b.rotateY(-(a0 + a1) / 2);
    box(b, [-0.3, 0, -len / 2 - 0.45], [0.3, 0.45, len / 2 + 0.45]);
  });
  // altar
  M.use(b, "rockShade");
  b.with(() => (b.rotateY(0.4), box(b, [-0.75, -0.2, -0.45], [0.75, 0.45, 0.45])));
}

function tent(b: B, M: Mats): void {
  const w = 1.15, h = 1.75, half = 1.2;
  M.use(b, "canvas");
  // two sloped panels, double-sided (inside slightly darker through the open front)
  for (const s of [-1, 1]) {
    const a: V3 = [s * w, 0, -half], c: V3 = [s * w, 0, half], d: V3 = [0, h, half], e: V3 = [0, h, -half];
    const j = b.nextJitter();
    if (s > 0) b.quad(a, e, d, c, j);
    else b.quad(a, c, d, e, j);
    b.grey(0.7);
    if (s > 0) b.quad(c, d, e, a, j);
    else b.quad(e, d, c, a, j);
    b.grey(1);
    // stripe band along the bottom edge
    if (b.lod < 2) {
      M.use(b, "paint").colour("#D9503A");
      const t0 = 0.12, t1 = 0.24;
      const P = (t: number, z: number): V3 => [s * w * (1 - t) + s * 0.012, h * t + 0.01, z];
      const q: V3[] = [P(t0, -half), P(t0, half), P(t1, half), P(t1, -half)];
      if (s > 0) b.quad(q[0]!, q[3]!, q[2]!, q[1]!);
      else b.quad(q[0]!, q[1]!, q[2]!, q[3]!);
      M.use(b, "canvas");
    }
  }
  // back wall
  dtri(b, [-w, 0, -half], [w, 0, -half], [0, h, -half]);
  // open front flaps folded back
  if (b.lod < 2) {
    b.grey(0.92);
    for (const s of [-1, 1]) dtri(b, [s * 0.05, h * 0.95, half], [s * w, 0, half], [s * (w + 0.35), 0.05, half - 0.45]);
    b.grey(1);
  }
  // dark interior and bedroll
  M.use(b, "ink");
  b.quad([-w * 0.9, 0.02, -half], [-w * 0.9, 0.02, half], [w * 0.9, 0.02, half], [w * 0.9, 0.02, -half]);
  if (b.lod < 2) {
    M.use(b, "paint").colour("#3E7CB1");
    at(b, 0.3, 0.12, -0.2, () => (b.rotateX(HALF_PI), cylinder(b, 0.14, 0.14, 1.1, 6, { y0: -0.55 })));
  }
  // poles, ridge, guy ropes and pegs
  M.use(b, "trunk");
  for (const z of [-half - 0.02, half + 0.02]) box(b, [-0.04, -0.3, z - 0.04], [0.04, h + 0.15, z + 0.04]);
  at(b, 0, h + 0.05, 0, () => (b.rotateX(HALF_PI), cylinder(b, 0.035, 0.035, half * 2 + 0.4, 4, { y0: -half - 0.2 })));
  if (b.lod < 2) {
    M.use(b, "trunkDark");
    for (const z of [-1, 1]) {
      const top: V3 = [0, h + 0.1, z * (half + 0.05)];
      const peg: V3 = [0, 0.05, z * (half + 0.9)];
      tube(b, [top, peg], [0.012, 0.012], 3, false);
      box(b, [-0.04, -0.15, peg[2] - 0.04], [0.04, 0.12, peg[2] + 0.04]);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Dispatch
// ------------------------------------------------------------------------------------------------

const SPECIES: Record<DecorSpecies, (b: B, M: Mats, theme: Theme) => void> = {
  oak: (b, M) => oak(b, M),
  "round-tree": (b, M) => roundTree(b, M),
  birch: (b, M) => birch(b, M),
  pine: (b, M) => pine(b, M, { tiers: 4, base: 1.0, rad: 2.1, step: 1.35, h: 2.3, trunkH: 2.0, snow: false, taper: 0.62 }),
  "tall-pine": (b, M) => pine(b, M, { tiers: 6, base: 2.6, rad: 1.65, step: 1.15, h: 2.0, trunkH: 3.4, snow: false, taper: 0.7 }),
  "snowy-pine": (b, M) => pine(b, M, { tiers: 4, base: 1.0, rad: 2.1, step: 1.35, h: 2.3, trunkH: 2.0, snow: true, taper: 0.62 }),
  "dead-tree": (b, M) => deadTree(b, M, "deadwood", false),
  "charred-tree": (b, M) => deadTree(b, M, "char", true),
  palm: (b, M) => palm(b, M),
  "jungle-tree": (b, M) => jungleTree(b, M),
  "blossom-tree": (b, M) => blossomTree(b, M),
  "autumn-tree": (b, M) => autumnTree(b, M),
  willow: (b, M) => willow(b, M),
  "spooky-tree": (b, M) => spookyTree(b, M),
  "giant-mushroom": (b, M) => giantMushroom(b, M),
  "candy-tree": (b, M) => candyTree(b, M),
  "crystal-tree": (b, M) => crystalTree(b, M),
  saguaro: (b, M) => saguaro(b, M),
  "banana-plant": (b, M) => bananaPlant(b, M),
  kelp: (b, M) => kelp(b, M),
  bush: (b, M) => bushBody(b, M, "leaf", "leafLight"),
  "berry-bush": (b, M) => berryBush(b, M),
  hibiscus: (b, M) => hibiscus(b, M),
  "snowy-bush": (b, M) => bushBody(b, M, "leafDark", "leafDark", L(b, 5, 4, 3), true),
  "dry-bush": (b, M) => dryBush(b, M),
  fern: (b, M) => fern(b, M),
  reeds: (b, M) => reeds(b, M),
  "tall-grass": (b, M) => tallGrass(b, M),
  coral: (b, M) => coral(b, M),
  "grass-tuft": (b, M) => grassTuft(b, M, "grass", "grassShade", 0.45, 0.16, L(b, 8, 5, 3)),
  flowers: (b, M) => wildflowers(b, M),
  mushrooms: (b, M) => mushroomCluster(b, M, false),
  "glow-shrooms": (b, M) => mushroomCluster(b, M, true),
  shells: (b, M) => shells(b, M),
  coconuts: (b, M) => coconuts(b, M),
  pebbles: (b, M) => pebbles(b, M),
  "dry-grass": (b, M) => grassTuft(b, M, "straw", "twig", 0.6, 0.08, L(b, 9, 6, 4)),
  "snow-tuft": (b, M) => snowTuft(b, M),
  rock: (b, M) => {
    M.use(b, "rock");
    grounded(b, 0.62, 0, 0, [1.25, 0.8, 1], 0.12, 0.32);
    if (b.lod < 2) (M.use(b, "rockShade"), grounded(b, 0.28, 0.75, 0.3, [1, 0.8, 1], 0.06, 0.35, 0));
  },
  boulder: (b, M) => {
    M.use(b, "rock");
    grounded(b, 1.35, -0.2, 0, [1.05, 1.15, 1], 0.2, 0.3);
    M.use(b, "rockShade");
    grounded(b, 0.95, 0.95, 0.35, [1.05, 1.0, 1], 0.15, 0.3);
    if (b.lod < 2) (M.use(b, "rock"), grounded(b, 0.42, -1.25, 0.9, [1.1, 0.7, 1], 0.08, 0.35, 0));
  },
  "mossy-boulder": (b, M) => {
    M.use(b, "rock");
    grounded(b, 1.3, 0, 0, [1.15, 0.9, 1], 0.2, 0.28);
    M.use(b, "moss");
    lump(b, 1.22, 0.08, 1.3, -0.05, [1.15, 0.42, 1.02], 0.18);
    if (b.lod < 2) (M.use(b, "rockShade"), grounded(b, 0.5, 1.35, 0.55, [1, 0.8, 1], 0.08, 0.35, 0));
  },
  sandstone: (b, M) => sandstone(b, M),
  basalt: (b, M) => basalt(b, M),
  "frozen-rock": (b, M) => frozenRock(b, M),
  "ice-shard": (b, M) => iceShard(b, M),
  crystal: (b, M) => {
    M.use(b, "rockShade");
    grounded(b, 0.7, 0, 0, [1.25, 0.5, 1.2], 0.1, 0.3, 0);
    M.use(b, "crystal");
    b.with(() => (b.translate(0, 0.05, 0), crystalCluster(b, 1.8, L(b, 5, 4, 3))));
  },
  "lava-rock": (b, M) => {
    crackedRock(b, M, 1.0, [1.25, 0.85, 1.05], "lavaRock", "lava", 0.9, 0);
    if (b.lod < 2) (M.use(b, "lava"), at(b, 0.1, 0.78, 0.05, () => disc(b, 0.22, 5, 0)));
    if (b.lod < 2) (M.use(b, "lavaRock"), grounded(b, 0.35, 1.15, 0.5, [1, 0.8, 1], 0.06, 0.3, 0));
  },
  "flat-stone": (b, M) => flatStone(b, M),
  log: (b, M) => fallenLog(b, M),
  stump: (b, M) => stump(b, M),
  driftwood: (b, M) => driftwood(b, M),
  snowman: (b, M) => snowman(b, M),
  bones: (b, M) => bones(b, M),
  "tiki-torch": (b, M) => tikiTorch(b, M),
  "hay-bale": (b, M) => hayBale(b, M),
  fence: (b, M) => fence(b, M),
  scarecrow: (b, M) => scarecrow(b, M),
  antenna: (b, M) => antenna(b, M),
  "cargo-crate": (b, M) => cargoCrate(b, M),
  vent: (b, M, t) => vent(b, M, t),
  pumpkin: (b, M) => pumpkin(b, M),
  gravestone: (b, M) => gravestone(b, M),
  lantern: (b, M) => lantern(b, M),
  "cactus-barrel": (b, M) => cactusBarrel(b, M),
  campfire: (b, M) => campfire(b, M),
  well: (b, M) => well(b, M),
  "ruined-arch": (b, M) => ruinedArch(b, M),
  signpost: (b, M) => signpost(b, M),
  rowboat: (b, M) => rowboat(b, M),
  "standing-stones": (b, M) => standingStones(b, M),
  tent: (b, M) => tent(b, M),
};

export function decorSpeciesMesh(b: MeshBuilder, species: DecorSpecies, theme: Theme): boolean {
  const fn = SPECIES[species];
  if (!fn) return false;
  fn(b, decorMats(theme), theme);
  return true;
}
