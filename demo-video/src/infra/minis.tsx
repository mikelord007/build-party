// Miniature low-poly world objects (spec 2.2 - 2.5, 2.7): castle, forest, tractor, island, asset icons.

import React from "react";
import { interpolate } from "remotion";
import { ENTER, SNAP } from "../motion";
import { clamp01, IC, iso, pts, spr, TONES, TRACTOR_BODY, type Pt, type Tones } from "./geom";
import { Ellipse, Poly, Prism, Pyramid, type PrismSpec } from "./primitives";

// ---------------------------------------------------------------- MiniCastle (2.3)
type CastlePiece = (PrismSpec & { kind: "prism" | "pyr" }) | { kind: "gate" } | { kind: "pennant" };

const S = TONES.stone;
const R = TONES.roof;
const PIECES: CastlePiece[] = [
  { kind: "prism", x: -1.6, y: -1.6, z: 0, w: 3.2, d: 3.2, h: 0.25, tones: S },
  { kind: "prism", x: -1.6, y: -1.6, z: 0.25, w: 0.8, d: 0.8, h: 1.6, tones: S },
  { kind: "prism", x: -1.6, y: 0.8, z: 0.25, w: 0.8, d: 0.8, h: 1.6, tones: S },
  { kind: "prism", x: 0.8, y: -1.6, z: 0.25, w: 0.8, d: 0.8, h: 1.6, tones: S },
  { kind: "prism", x: -1.5, y: -0.8, z: 0.25, w: 0.5, d: 1.6, h: 1.0, tones: S },
  { kind: "prism", x: -0.8, y: -1.5, z: 0.25, w: 1.6, d: 0.5, h: 1.0, tones: S },
  { kind: "prism", x: -0.6, y: -0.6, z: 0.25, w: 1.2, d: 1.2, h: 2.1, tones: S },
  { kind: "prism", x: 0.8, y: 0.8, z: 0.25, w: 0.8, d: 0.8, h: 1.6, tones: S },
  { kind: "prism", x: -0.8, y: 1.0, z: 0.25, w: 1.6, d: 0.5, h: 1.0, tones: S },
  { kind: "prism", x: 1.0, y: -0.8, z: 0.25, w: 0.5, d: 1.6, h: 1.0, tones: S },
  { kind: "gate" },
  { kind: "pyr", x: -1.65, y: -1.65, z: 1.85, w: 0.9, d: 0.9, h: 0.7, tones: R },
  { kind: "pyr", x: -1.65, y: 0.75, z: 1.85, w: 0.9, d: 0.9, h: 0.7, tones: R },
  { kind: "pyr", x: 0.75, y: -1.65, z: 1.85, w: 0.9, d: 0.9, h: 0.7, tones: R },
  { kind: "pyr", x: 0.75, y: 0.75, z: 1.85, w: 0.9, d: 0.9, h: 0.7, tones: R },
  { kind: "pyr", x: -0.65, y: -0.65, z: 2.35, w: 1.3, d: 1.3, h: 0.9, tones: R },
  { kind: "pennant" },
];
export const CASTLE_PIECES = PIECES.length;

const depthKey = (p: CastlePiece, i: number) => {
  if (p.kind === "gate") return 1.5 + 0.01;
  if (p.kind === "pennant") return 99;
  return p.x + p.w / 2 + p.y + p.d / 2 + p.z * 0.001 + i * 1e-6;
};
const ORDER = PIECES.map((p, i) => ({ p, i })).sort((a, b) => depthKey(a.p, a.i) - depthKey(b.p, b.i));

/** Logo pennant on a point (apex). Pole grows, flag pops and flutters once. */
export const Pennant: React.FC<{ at: Pt; k: number; frame: number; start: number; fill?: string }> = ({ at, k, frame, start, fill = IC.gold }) => {
  const f = frame - start;
  if (f < 0) return null;
  const s = k; // 1 at unit 32
  const pole = clamp01(f / 6);
  const flag = spr(frame, start + 5, SNAP);
  const skew = interpolate(f, [5, 12, 20], [6, -2, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) + Math.sin((frame / 30) * Math.PI * 1.2) * 1.2;
  const h = 30 * s;
  const top = at[1] - h * pole;
  return (
    <g>
      <rect x={at[0] - 2 * s} y={top} width={4 * s} height={h * pole} rx={2 * s} fill={fill} />
      {flag > 0.01 ? (
        <g transform={`translate(${at[0] + 2 * s} ${at[1] - h}) skewY(${skew}) scale(${flag})`}>
          <polygon points={pts([[0, 0], [22 * s, 8 * s], [0, 16 * s]])} fill={fill} stroke={fill} strokeWidth={1.6 * s} strokeLinejoin="round" />
        </g>
      ) : null}
    </g>
  );
};

export const MiniCastle: React.FC<{
  o: Pt;
  k: number;
  frame: number;
  /** Frame the first piece drops. Use -1e6 to show it complete. */
  start: number;
  stagger?: number;
  /** Flat override (silhouette flash). */
  flat?: string;
}> = ({ o, k, frame, start, stagger = 7, flat }) => {
  return (
    <g>
      {ORDER.map(({ p, i }) => {
        const t0 = start + i * stagger;
        if (frame < t0) return null;
        const drop = (1 - spr(frame, t0, SNAP)) * 40 * k;
        const op = clamp01((frame - t0 + 1) / 3);
        const tones: Tones = flat ? { top: flat, left: flat, right: flat } : (p as PrismSpec).tones;
        let el: React.ReactNode = null;
        if (p.kind === "prism") el = <Prism {...p} tones={tones} o={o} k={k} />;
        else if (p.kind === "pyr") el = <Pyramid {...p} tones={tones} o={o} k={k} />;
        else if (p.kind === "gate") {
          const [e, f] = iso(0, 1.5, 0.25, o, k);
          el = (
            <path
              d="M -0.25 0 L -0.25 0.45 A 0.25 0.25 0 0 1 0.25 0.45 L 0.25 0 Z"
              transform={`matrix(${32 * k} ${16 * k} 0 ${-36 * k} ${e} ${f})`}
              fill={flat ?? IC.void}
            />
          );
        } else {
          return <Pennant key={i} at={iso(0, 0, 3.25, o, k)} k={k} frame={frame} start={t0} fill={flat ?? IC.gold} />;
        }
        return (
          <g key={i} transform={drop > 0.05 ? `translate(0 ${-drop})` : undefined} opacity={op < 1 ? op : undefined}>
            {el}
          </g>
        );
      })}
    </g>
  );
};

// ---------------------------------------------------------------- MiniForest (2.4)
const TREES: { x: number; y: number; tone: "A" | "B"; s: number }[] = [
  { x: -1.5, y: -1.3, tone: "A", s: 1.0 },
  { x: -0.3, y: -1.6, tone: "B", s: 0.86 },
  { x: 1.1, y: -1.2, tone: "A", s: 1.1 },
  { x: -1.2, y: 0.1, tone: "B", s: 0.92 },
  { x: 0.2, y: -0.2, tone: "A", s: 1.0 },
  { x: 1.4, y: 0.4, tone: "B", s: 0.8 },
  { x: -0.2, y: 1.3, tone: "A", s: 1.05 },
];
export const TREE_COUNT = TREES.length;
const TREE_TONES = {
  A: { top: IC.leaf, left: IC.leaf, right: IC.leafDeep },
  B: { top: IC.mint, left: IC.mint, right: IC.pine },
};

export const Tree: React.FC<{ o: Pt; k: number; x: number; y: number; s: number; tone: "A" | "B"; frame: number; start: number; flat?: string }> = ({
  o,
  k,
  x,
  y,
  s,
  tone,
  frame,
  start,
  flat,
}) => {
  const f = frame - start;
  if (f < 0) return null;
  const base = iso(x, y, 0, o, k);
  const tones = flat ? { top: flat, left: flat, right: flat } : TREE_TONES[tone];
  const trunkT: Tones = flat ? tones : TONES.wood;
  const dot = spr(frame, start, SNAP);
  const trunk = clamp01((f - 3) / 8);
  const lower = spr(frame, start + 8, ENTER);
  const upper = spr(frame, start + 12, ENTER);
  const rot = interpolate(upper, [0, 1], [-6, 0]);
  const lowerBase = iso(x, y, 0.4 * s, o, k);
  const upperBase = iso(x, y, 1.0 * s, o, k);
  return (
    <g>
      {trunk < 1 ? <Ellipse cx={base[0]} cy={base[1]} rx={6 * k * dot} ry={3 * k * dot} fill={flat ?? IC.mint} /> : null}
      {trunk > 0 ? (
        <g transform={`translate(${base[0]} ${base[1]}) scale(1 ${trunk}) translate(${-base[0]} ${-base[1]})`}>
          <Prism x={x - 0.1 * s} y={y - 0.1 * s} z={0} w={0.2 * s} d={0.2 * s} h={0.5 * s} tones={trunkT} o={o} k={k} />
        </g>
      ) : null}
      {lower > 0.01 ? (
        <g transform={`translate(${lowerBase[0]} ${lowerBase[1]}) scale(${lower}) translate(${-lowerBase[0]} ${-lowerBase[1]})`}>
          <Pyramid x={x - 0.5 * s} y={y - 0.5 * s} z={0.4 * s} w={1.0 * s} d={1.0 * s} h={0.9 * s} tones={tones} o={o} k={k} />
        </g>
      ) : null}
      {upper > 0.01 ? (
        <g transform={`translate(${upperBase[0]} ${upperBase[1]}) rotate(${rot}) scale(${upper}) translate(${-upperBase[0]} ${-upperBase[1]})`}>
          <Pyramid x={x - 0.36 * s} y={y - 0.36 * s} z={1.0 * s} w={0.72 * s} d={0.72 * s} h={0.9 * s} tones={tones} o={o} k={k} />
        </g>
      ) : null}
    </g>
  );
};

/** Seven trees. `times[i]` = growth start of tree i (defaults: start + 16 i). */
export const MiniForest: React.FC<{ o: Pt; k: number; frame: number; start: number; stagger?: number; times?: number[]; flat?: string; count?: number }> = ({
  o,
  k,
  frame,
  start,
  stagger = 16,
  times,
  flat,
  count = TREES.length,
}) => {
  const order = TREES.map((t, i) => ({ t, i }))
    .slice(0, count)
    .sort((a, b) => a.t.x + a.t.y - (b.t.x + b.t.y));
  return (
    <g>
      {order.map(({ t, i }) => (
        <Tree key={i} o={o} k={k} {...t} frame={frame} start={times?.[i] ?? start + i * stagger} flat={flat} />
      ))}
    </g>
  );
};

// ---------------------------------------------------------------- MiniTractor (2.5)
export const MiniTractor: React.FC<{ o: Pt; k: number; body?: Tones; flat?: string }> = ({ o, k, body = TRACTOR_BODY, flat }) => {
  const F = (t: Tones): Tones => (flat ? { top: flat, left: flat, right: flat } : t);
  const [e, f] = iso(0, 0.42, 0, o, k);
  const side = `matrix(${32 * k} ${16 * k} 0 ${-36 * k} ${e} ${f})`;
  const [e2, f2] = iso(0, -0.42, 0, o, k);
  const far = `matrix(${32 * k} ${16 * k} 0 ${-36 * k} ${e2} ${f2})`;
  const [ce, cf] = iso(0, 0.4, 0, o, k);
  const cabSide = `matrix(${32 * k} ${16 * k} 0 ${-36 * k} ${ce} ${cf})`;
  const tyre = flat ?? IC.void;
  return (
    <g>
      <circle cx={-0.45} cy={0.46} r={0.46} transform={far} fill={tyre} />
      <Prism x={-0.9} y={-0.4} z={0.3} w={1.8} d={0.8} h={0.3} tones={F(TONES.chassis)} o={o} k={k} />
      <Prism x={-0.9} y={-0.4} z={0.6} w={0.9} d={0.8} h={0.85} tones={F(body)} o={o} k={k} />
      {flat ? null : <rect x={-0.72} y={0.85} width={0.55} height={0.45} transform={cabSide} fill={IC.dusk700} />}
      <Prism x={-0.98} y={-0.48} z={1.45} w={1.06} d={0.96} h={0.1} tones={F(TONES.stone)} o={o} k={k} />
      <Prism x={0.1} y={-0.35} z={0.6} w={0.8} d={0.7} h={0.45} tones={F(body)} o={o} k={k} />
      <Prism x={0.55} y={-0.05} z={1.05} w={0.1} d={0.1} h={0.45} tones={F(TONES.dark)} o={o} k={k} />
      <g transform={side}>
        <circle cx={-0.45} cy={0.46} r={0.46} fill={tyre} />
        <circle cx={0.6} cy={0.28} r={0.28} fill={tyre} />
        {flat ? null : (
          <>
            <circle cx={-0.45} cy={0.46} r={0.18} fill={IC.dusk500} />
            <circle cx={0.6} cy={0.28} r={0.11} fill={IC.dusk500} />
          </>
        )}
      </g>
    </g>
  );
};

// ---------------------------------------------------------------- MiniIsland (2.2)
const SAND: Pt[] = [
  [-200, 0],
  [-170, -38],
  [-110, -66],
  [-30, -82],
  [60, -78],
  [140, -58],
  [196, -22],
  [204, 14],
  [160, 50],
  [80, 74],
  [-20, 82],
  [-120, 66],
  [-184, 34],
];
const GRASS: Pt[] = SAND.map(([x, y]) => [x * 0.84, (y + 6) * 0.84 - 6]);
const HILL: Pt[] = [
  [-152, -20],
  [-122, -46],
  [-62, -50],
  [-30, -24],
  [-62, 2],
  [-126, 4],
];
const HILL_C: Pt = [-92, -22];
const PLATEAU: Pt[] = HILL.map(([x, y]) => [HILL_C[0] + (x - HILL_C[0]) * 0.42, HILL_C[1] + (y - HILL_C[1]) * 0.42 - 30]);
export const ISLAND = {
  sand: SAND,
  grass: GRASS,
  hill: HILL,
  plateau: PLATEAU,
  castle: [-92, -50] as Pt,
  forest: [124, -42] as Pt,
  huts: [
    [70, 10],
    [112, 18],
    [88, 40],
  ] as Pt[],
  tractor: [-34, 34] as Pt,
  track: "M 26 -16 C 70 -38 150 -30 166 -4 C 178 22 122 60 52 54 C 4 50 -6 0 26 -16 Z",
  unit: 14,
};

const off = (p: Pt[], dx: number, dy: number): Pt[] => p.map(([x, y]) => [x + dx, y + dy]);

export const MiniIsland: React.FC<{
  o: Pt;
  frame: number;
  castle?: { at: number } | null;
  forest?: { at: number } | null;
  tractor?: { at: number } | null;
  /** Flat cream silhouette (checkpoint shutter flash). */
  silhouette?: boolean;
  /** Optional overlay inside the island's coordinate space (e.g. a highlight ring). */
  children?: React.ReactNode;
}> = ({ o, frame, castle, forest, tractor, silhouette, children }) => {
  const k = ISLAND.unit / 32;
  const fl = silhouette ? IC.cream : undefined;
  const T = (p: Pt[]) => off(p, o[0], o[1]);
  const pop = (at: number) => {
    const s = spr(frame, at, SNAP);
    return interpolate(s, [0, 1], [0.6, 1]);
  };
  // hill facets: front-facing edges of the base polygon joined to the plateau
  const hb = T(off(HILL, 0, -8));
  const hp = T(off(PLATEAU, 0, -8));
  const facets: { p: Pt[]; fill: string }[] = [];
  for (let i = 0; i < hb.length; i++) {
    const j = (i + 1) % hb.length;
    const ex = hb[j][0] - hb[i][0];
    const ey = hb[j][1] - hb[i][1];
    // polygon is clockwise on screen: outward normal = (ey, -ex)
    const nx = ey;
    const ny = -ex;
    if (ny <= 0) continue;
    facets.push({ p: [hb[i], hb[j], hp[j], hp[i]], fill: fl ?? (nx < 0 ? IC.leaf : IC.leafDeep) });
  }
  const castleO: Pt = [o[0] + ISLAND.castle[0], o[1] + ISLAND.castle[1] - 8];
  const forestO: Pt = [o[0] + ISLAND.forest[0], o[1] + ISLAND.forest[1] - 8];
  const tractorO: Pt = [o[0] + ISLAND.tractor[0], o[1] + ISLAND.tractor[1] - 8];
  return (
    <g>
      <Poly p={T(off(SAND, 0, 10))} fill={fl ?? IC.gold} />
      <Poly p={T(SAND)} fill={fl ?? IC.gold300} />
      <Poly p={T(GRASS)} fill={fl ?? IC.leafDeep} />
      <Poly p={T(off(GRASS, 0, -8))} fill={fl ?? IC.leaf} />
      <path d={ISLAND.track} transform={`translate(${o[0]} ${o[1] - 8})`} fill="none" stroke={fl ?? IC.dusk500} strokeWidth={9} strokeLinejoin="round" />
      <path d={ISLAND.track} transform={`translate(${o[0]} ${o[1] - 8})`} fill="none" stroke={fl ?? IC.cream} strokeWidth={1.5} strokeDasharray="4 7" opacity={silhouette ? 0 : 0.5} />
      {facets.map((f, i) => (
        <Poly key={i} p={f.p} fill={f.fill} />
      ))}
      <Poly p={hp} fill={fl ?? IC.mint} />
      {castle && frame >= castle.at ? (
        <g transform={`translate(${castleO[0]} ${castleO[1]}) scale(${pop(castle.at)}) translate(${-castleO[0]} ${-castleO[1]})`}>
          <MiniCastle o={castleO} k={k} frame={frame} start={-1e6} stagger={0} flat={fl} />
        </g>
      ) : null}
      {forest && frame >= forest.at ? (
        <g transform={`translate(${forestO[0]} ${forestO[1]}) scale(${pop(forest.at)}) translate(${-forestO[0]} ${-forestO[1]})`}>
          <MiniForest o={forestO} k={k * 1.15} frame={frame} start={-1e6} stagger={0} flat={fl} />
        </g>
      ) : null}
      {ISLAND.huts.map(([hx, hy], i) => {
        const ho: Pt = [o[0] + hx, o[1] + hy - 8];
        return (
          <g key={i}>
            <Prism x={-0.45} y={-0.45} z={0} w={0.9} d={0.9} h={0.6} tones={fl ? { top: fl, left: fl, right: fl } : TONES.stone} o={ho} k={k} />
            <Pyramid x={-0.5} y={-0.5} z={0.6} w={1.0} d={1.0} h={0.55} tones={fl ? { top: fl, left: fl, right: fl } : TONES.hutRoof} o={ho} k={k} />
          </g>
        );
      })}
      <Poly
        p={T([
          [150, 44],
          [192, 65],
          [186, 69],
          [144, 48],
        ])}
        fill={fl ?? IC.wood}
      />
      {tractor && frame >= tractor.at ? (
        <g transform={`translate(${tractorO[0]} ${tractorO[1]}) scale(${pop(tractor.at)}) translate(${-tractorO[0]} ${-tractorO[1]})`}>
          <MiniTractor o={tractorO} k={k * 1.1} flat={fl} />
        </g>
      ) : null}
      {children}
    </g>
  );
};

// ---------------------------------------------------------------- AssetIcon (world assets in the exploded disk)
export type AssetKind = "terrain" | "hut" | "track" | "water" | "dock" | "palm" | "rock" | "sign" | "boat";

export const AssetIcon: React.FC<{ kind: AssetKind; o: Pt; s?: number }> = ({ kind, o, s = 1 }) => {
  const k = 0.5 * s;
  const tile = (t: Tones) => <Prism x={-0.7} y={-0.7} z={0} w={1.4} d={1.4} h={0.22} tones={t} o={o} k={k} />;
  const base = tile(TONES.stone);
  switch (kind) {
    case "terrain":
      return (
        <g>
          {tile({ top: IC.leaf, left: IC.gold, right: IC.goldDeep })}
          <Pyramid x={-0.4} y={-0.4} z={0.22} w={0.8} d={0.8} h={0.55} tones={{ top: IC.mint, left: IC.mint, right: IC.leafDeep }} o={o} k={k} />
        </g>
      );
    case "hut":
      return (
        <g>
          {base}
          <Prism x={-0.4} y={-0.4} z={0.22} w={0.8} d={0.8} h={0.5} tones={TONES.stone} o={o} k={k} />
          <Pyramid x={-0.45} y={-0.45} z={0.72} w={0.9} d={0.9} h={0.5} tones={TONES.hutRoof} o={o} k={k} />
        </g>
      );
    case "track":
      return (
        <g>
          {tile({ top: IC.dusk500, left: "#40305E", right: IC.dusk700 })}
          <path d={`M ${iso(-0.7, 0, 0.22, o, k).join(" ")} L ${iso(0.7, 0, 0.22, o, k).join(" ")}`} stroke={IC.cream} strokeWidth={2} strokeDasharray="3 4" />
        </g>
      );
    case "water":
      return (
        <g>
          {tile(TONES.teal)}
          <path d={`M ${iso(-0.3, 0.2, 0.22, o, k).join(" ")} L ${iso(0.3, -0.1, 0.22, o, k).join(" ")}`} stroke={IC.teal300} strokeWidth={2} strokeLinecap="round" />
        </g>
      );
    case "dock":
      return (
        <g>
          {tile(TONES.teal)}
          <Prism x={-0.6} y={-0.15} z={0.22} w={1.2} d={0.3} h={0.12} tones={{ top: "#A0601A", left: IC.wood, right: IC.woodDeep }} o={o} k={k} />
        </g>
      );
    case "palm":
      return (
        <g>
          {tile({ top: IC.gold300, left: IC.gold, right: IC.goldDeep })}
          <Prism x={-0.07} y={-0.07} z={0.22} w={0.14} d={0.14} h={0.8} tones={TONES.wood} o={o} k={k} />
          <Pyramid x={-0.45} y={-0.45} z={0.9} w={0.9} d={0.9} h={0.3} tones={{ top: IC.leaf, left: IC.leaf, right: IC.leafDeep }} o={o} k={k} />
        </g>
      );
    case "rock":
      return (
        <g>
          {base}
          <Pyramid x={-0.45} y={-0.4} z={0.22} w={0.9} d={0.8} h={0.55} tones={{ top: IC.lilacGrey, left: IC.lilacGrey, right: IC.dusk500 }} o={o} k={k} />
        </g>
      );
    case "sign":
      return (
        <g>
          {base}
          <Prism x={-0.05} y={-0.05} z={0.22} w={0.1} d={0.1} h={0.7} tones={TONES.wood} o={o} k={k} />
          <Prism x={-0.35} y={-0.04} z={0.62} w={0.7} d={0.08} h={0.35} tones={{ top: IC.coral, left: IC.coral, right: IC.coral700 }} o={o} k={k} />
        </g>
      );
    case "boat":
      return (
        <g>
          {tile(TONES.teal)}
          <Prism x={-0.5} y={-0.2} z={0.22} w={1.0} d={0.4} h={0.22} tones={TONES.coral} o={o} k={k} />
          <Prism x={-0.04} y={-0.04} z={0.44} w={0.08} d={0.08} h={0.5} tones={TONES.stone} o={o} k={k} />
        </g>
      );
  }
};
