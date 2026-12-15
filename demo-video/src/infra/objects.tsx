// The infrastructure objects (spec 2.1, 2.6 - 2.12): stage, ground line, server shelf, agent gem,
// validation gate, sandbox, Archil disk (stack / branch), conduits, packets, asset chips.
// All drawn in world pixels inside the CameraRig's <svg>.

import React from "react";
import { interpolate } from "remotion";
import { EMPHASIS, ENTER, EXIT, LAYOUT, SNAP } from "../motion";
import { FONT } from "../theme";
import {
  bandTones,
  clamp01,
  DORMANT,
  EASE_IN,
  EASE_OUT,
  ellipseD,
  HEAVY,
  IC,
  iso,
  Path,
  pts,
  shade,
  spr,
  stadiumTopD,
  TONES,
  tw,
  type PlayerTheme,
  type Pt,
  type Tones,
} from "./geom";
import { AssetIcon, ISLAND, MiniCastle, MiniForest, MiniIsland, MiniTractor, type AssetKind } from "./minis";
import { Diamond, Ellipse, Glyph, Poly, Prism, Slab, TickTag } from "./primitives";

// ---------------------------------------------------------------- stage (1.5)
const FLOOR = { cx: 960, cy: 820, rx: 1080, ry: 540 };
const DOTS: { x: number; y: number; d: number }[] = (() => {
  const out: { x: number; y: number; d: number }[] = [];
  for (let a = -18; a <= 18; a++) {
    for (let b = -18; b <= 18; b++) {
      if ((a + b) % 2 !== 0) continue;
      const x = FLOOR.cx + 64 * a;
      const y = FLOOR.cy + 32 * b;
      const e = ((x - FLOOR.cx) / (FLOOR.rx - 24)) ** 2 + ((y - FLOOR.cy) / (FLOOR.ry - 12)) ** 2;
      if (e > 1) continue;
      out.push({ x, y, d: Math.hypot(x - FLOOR.cx, (y - FLOOR.cy) * 2) });
    }
  }
  return out;
})();

export const Floor: React.FC<{ frame: number; bloomAt: number; dy?: number }> = ({ frame, bloomAt, dy = 0 }) => (
  <g transform={dy ? `translate(0 ${dy})` : undefined}>
    <path d={ellipseD(FLOOR.cx, FLOOR.cy, FLOOR.rx, FLOOR.ry)} fill={IC.floor} stroke={IC.floorLine} strokeWidth={3} />
    {DOTS.map((p, i) => {
      const s = spr(frame, bloomAt + p.d / 60, SNAP);
      if (s <= 0.01) return null;
      return <circle key={i} cx={p.x} cy={p.y} r={2.5 * Math.min(1.25, s)} fill={IC.floorLine} />;
    })}
  </g>
);

export const Socket: React.FC<{ frame: number; drawAt: number; solidAt?: number; goneAt?: number }> = ({ frame, drawAt, solidAt = 1e9, goneAt = 1e9 }) => {
  if (frame < drawAt || frame >= goneAt) return null;
  const p = tw(frame, drawAt, drawAt + 14, EASE_OUT);
  const solid = frame >= solidAt;
  return (
    <path
      d={ellipseD(960, 1048, 310, 155)}
      pathLength={1}
      fill={solid ? IC.void : "none"}
      stroke={solid ? IC.dusk500 : IC.floorLine}
      strokeWidth={3}
      strokeDasharray={solid ? undefined : `${p} 1`}
      opacity={solid ? 1 : 1}
    />
  );
};

// ---------------------------------------------------------------- ground line (1.5)
export const GroundLine: React.FC<{ frame: number; drawAt: number; y?: number; dips?: { x: number; at: number }[]; retractAt?: number }> = ({ frame, drawAt, y = 222, dips = [], retractAt = 1e9 }) => {
  const back = 1 - tw(frame, retractAt, retractAt + 12, EASE_IN);
  const p = tw(frame, drawAt, drawAt + 18, EASE_OUT) * back;
  if (p <= 0) return null;
  const half = 840 * p;
  const x0 = 960 - half;
  const x1 = 960 + half;
  const dipAt = (x: number) =>
    dips.reduce((acc, d) => {
      const f = frame - d.at;
      if (f < 0 || f > 30) return acc;
      const amp = 4 * Math.exp(-f / 7) * Math.cos(f / 2.2);
      return acc + amp * Math.exp(-(((x - d.x) / 46) ** 2));
    }, 0);
  let d = "";
  for (let x = x0, i = 0; x <= x1 + 0.1; x += Math.max(4, (x1 - x0) / 80), i++) d += `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${(y + dipAt(x)).toFixed(2)} `;
  const ticks: React.ReactNode[] = [];
  const tickHalf = 840 * tw(frame, drawAt + 2, drawAt + 20, EASE_OUT) * back;
  for (let x = 120 + 14; x < 1800; x += 28) {
    if (Math.abs(x - 960) > tickHalf) continue;
    const yy = y + 6 + dipAt(x);
    ticks.push(<line key={x} x1={x} y1={yy} x2={x - 10} y2={yy + 10} stroke={IC.hatch} strokeWidth={3} strokeLinecap="round" />);
  }
  return (
    <g>
      {ticks}
      <path d={d} fill="none" stroke={IC.cream} strokeWidth={3} strokeLinecap="round" />
    </g>
  );
};

// ---------------------------------------------------------------- server shelf (2.8)
export const SHELF = { x0: 380, x1: 1540, yTop: 300, yBot: 372, front: 30 };

export const ServerShelf: React.FC<{ frame: number; enterAt: number; x0?: number; x1?: number; yTop?: number; yBot?: number; dy?: number; label?: string; labelX?: number; textScale?: number }> = ({
  frame,
  enterAt,
  x0 = SHELF.x0,
  x1 = SHELF.x1,
  yTop = SHELF.yTop,
  yBot = SHELF.yBot,
  dy = 0,
  label = "BUILD PARTY SERVER",
  labelX,
  textScale = 1,
}) => {
  if (frame < enterAt) return null;
  const e = spr(frame, enterAt, ENTER);
  const off = (1 - e) * 30 + dy;
  const h = yBot - yTop;
  const r = h / 2;
  const pill = (yy: number) => `M ${x0 + r} ${yy} L ${x1 - r} ${yy} A ${r} ${r} 0 0 1 ${x1 - r} ${yy + h} L ${x0 + r} ${yy + h} A ${r} ${r} 0 0 1 ${x0 + r} ${yy} Z`;
  return (
    <g transform={`translate(0 ${off})`} opacity={clamp01((frame - enterAt + 1) / 4)}>
      <path d={pill(yTop + SHELF.front)} fill={IC.dusk800} />
      <rect x={x0 + r} y={yTop + r} width={x1 - x0 - 2 * r} height={SHELF.front} fill={IC.dusk800} />
      <path d={pill(yTop)} fill={IC.dusk700} stroke={IC.dusk600} strokeWidth={3} />
      {/* the name sits on the shelf's top surface in two lines, between the gate and the right pedestal */}
      <text
        x={labelX ?? x0 + r + 8}
        y={yTop + h / 2 - 2}
        fill={IC.cream}
        fillOpacity={0.85}
        style={{ fontFamily: FONT.display, fontWeight: 600, fontSize: 25 * textScale, letterSpacing: "0.04em" }}
      >
        {label.split(" ").length > 2 ? (
          <>
            <tspan>{label.split(" ").slice(0, -1).join(" ")}</tspan>
            <tspan x={labelX ?? x0 + r + 8} dy={25 * textScale}>
              {label.split(" ").slice(-1)[0]}
            </tspan>
          </>
        ) : (
          label
        )}
      </text>
    </g>
  );
};

// ---------------------------------------------------------------- agent gem (2.8)
const GEM = { top: [0, -46], bottom: [0, 46], left: [-34, 0], front: [0, 17], right: [34, 0] } as const;

export const AgentNode: React.FC<{
  at: Pt; // pedestal top centre
  theme: PlayerTheme;
  frame: number;
  appearAt: number;
  wakeAt: number;
  workFrom: number;
  workTo: number;
  sleepAt?: number;
  exitAt?: number;
}> = ({ at, theme, frame, appearAt, wakeAt, workFrom, workTo, sleepAt = 1e9, exitAt = 1e9 }) => {
  if (frame < appearAt) return null;
  const pop = spr(frame, appearAt, SNAP);
  const awake = frame >= wakeAt && frame < sleepAt;
  const t = awake ? theme : DORMANT;
  const wake = spr(frame, wakeAt, SNAP);
  const sleepSink = tw(frame, sleepAt, sleepAt + 16) * 10;
  const gemScale = (frame >= wakeAt && frame < sleepAt ? interpolate(wake, [0, 1], [0.7, 1]) : 1) * 0.8 * pop;
  const bob = 4 * Math.sin((2 * Math.PI * frame) / 72);
  const exitP = tw(frame, exitAt, exitAt + 8);
  const gc: Pt = [at[0], at[1] - 14 - 37 + bob + sleepSink];
  const P = (k: keyof typeof GEM): Pt => [gc[0] + GEM[k][0] * gemScale, gc[1] + GEM[k][1] * gemScale];
  const working = frame >= workFrom && frame < workTo && awake;
  const orbitA = ((frame - workFrom) / 40) * Math.PI * 2;
  const orb: Pt = [gc[0] + Math.cos(orbitA) * 50, gc[1] + 10 + Math.sin(orbitA) * 25];
  const orbBack = Math.sin(orbitA) < 0;
  return (
    <g opacity={1 - exitP} transform={exitP > 0 ? `translate(0 ${-exitP * 20})` : undefined}>
      {/* pedestal */}
      <g transform={`translate(${at[0]} ${at[1]}) scale(${pop}) translate(${-at[0]} ${-at[1]})`}>
        <Slab cx={at[0]} yt={at[1]} h={12} rx={44} tones={{ top: "#40305E", left: IC.dusk700, right: IC.dusk800 }} seam={false} />
        <Glyph shape={theme.shape} x={at[0]} y={at[1] + 22 + 6} size={13} fill={awake ? theme.base : IC.dusk500} />
      </g>
      {working && orbBack ? <circle cx={orb[0]} cy={orb[1]} r={4} fill={IC.cream} /> : null}
      <Poly p={[P("top"), P("left"), P("front")]} fill={t.bright} />
      <Poly p={[P("top"), P("front"), P("right")]} fill={t.base} />
      <Poly p={[P("bottom"), P("left"), P("front")]} fill={t.deep} />
      <Poly p={[P("bottom"), P("front"), P("right")]} fill={t.deeper} />
      {working && !orbBack ? <circle cx={orb[0]} cy={orb[1]} r={4} fill={IC.cream} /> : null}
      {working
        ? [0, 1, 2].map((i) => {
            const ph = ((frame - workFrom - i * 6) % 18) / 18;
            const o = 0.3 + 0.7 * (ph < 0.5 ? ph * 2 : 2 - ph * 2);
            return <circle key={i} cx={at[0] + 54 + i * 14} cy={at[1] + 2} r={4} fill={IC.violet300} opacity={o} />;
          })
        : null}
    </g>
  );
};

// ---------------------------------------------------------------- validation gate (2.9)
export const GATE = { c: [960, 336] as Pt, rx: 72, ry: 36 };

/** Shutter openness from a list of [openAt, closeAt] windows (6 f each way). */
export const shutterOpen = (frame: number, windows: [number, number][]) =>
  windows.reduce((acc, [o, c]) => Math.max(acc, Math.min(tw(frame, o, o + 6), 1 - tw(frame, c, c + 6))), 0);

export const GateBase: React.FC<{ frame: number; appearAt: number; c?: Pt; dy?: number; ping?: number[] }> = ({ frame, appearAt, c = GATE.c, dy = 0, ping = [] }) => {
  if (frame < appearAt) return null;
  const s = spr(frame, appearAt, SNAP);
  // EMPHASIS spring: overshoots up and settles back to 1 (sin of the spring's progress)
  const pulse = ping.reduce((a, p) => a + (frame >= p && frame < p + 24 ? Math.sin(spr(frame, p, EMPHASIS) * Math.PI) * 0.1 : 0), 0);
  const [x, y] = [c[0], c[1] + dy];
  return (
    <g>
      <g transform={`translate(${x} ${y}) scale(${s * (1 + pulse)}) translate(${-x} ${-y})`}>
        <Ellipse cx={x} cy={y + 6} rx={84} ry={42} fill={IC.goldDeep} />
        <Ellipse cx={x} cy={y} rx={84} ry={42} fill={IC.gold300} />
        <Ellipse cx={x} cy={y} rx={GATE.rx} ry={GATE.ry} fill={IC.goldDeep} />
        <Ellipse cx={x} cy={y + 8} rx={GATE.rx} ry={GATE.ry - 3} fill={IC.void} />
      </g>
      {ping.map((p) => {
        if (frame < p || frame >= p + 12) return null;
        const t = tw(frame, p, p + 10, EASE_OUT);
        return <ellipse key={p} cx={x} cy={y} rx={84 + 40 * t} ry={42 + 20 * t} fill="none" stroke={IC.cream} strokeWidth={4} opacity={1 - tw(frame, p + 4, p + 12)} />;
      })}
    </g>
  );
};

export const GateShutters: React.FC<{ frame: number; appearAt: number; open: number; c?: Pt; dy?: number; id: string }> = ({ frame, appearAt, open, c = GATE.c, dy = 0, id }) => {
  if (frame < appearAt) return null;
  const s = spr(frame, appearAt, SNAP);
  const [x, y] = [c[0], c[1] + dy];
  const R = GATE.rx;
  const N = 6;
  const seam = (a: number) => {
    // a curved seam from the centre to the rim point at angle a (same curve for both neighbours)
    const c1: Pt = [Math.cos(a + 0.9) * R * 0.55, Math.sin(a + 0.9) * R * 0.55];
    return { c: c1, end: [Math.cos(a) * (R + 4), Math.sin(a) * (R + 4)] as Pt };
  };
  const blades = Array.from({ length: N }, (_, i) => {
    const a0 = ((i * 360) / N - 90) * (Math.PI / 180);
    const a1 = a0 + (2 * Math.PI) / N;
    const b = (a0 + a1) / 2;
    const dx = Math.cos(b) * open * 64;
    const dyy = Math.sin(b) * open * 64;
    const s0 = seam(a0);
    const s1 = seam(a1);
    const d = `M 0 0 Q ${s0.c[0]} ${s0.c[1]} ${s0.end[0]} ${s0.end[1]} A ${R + 4} ${R + 4} 0 0 1 ${s1.end[0]} ${s1.end[1]} Q ${s1.c[0]} ${s1.c[1]} 0 0 Z`;
    return { d, dx, dyy };
  });
  return (
    <g transform={`translate(${x} ${y}) scale(${s}) scale(1 0.5)`}>
      <defs>
        <clipPath id={`hole-${id}`}>
          <circle cx={0} cy={0} r={R} />
        </clipPath>
      </defs>
      <g clipPath={`url(#hole-${id})`}>
        {blades.map((b, i) => (
          <path key={i} d={b.d} transform={`translate(${b.dx} ${b.dyy})`} fill={i % 2 ? IC.gold700 : IC.goldDeep} stroke={IC.void} strokeWidth={3} strokeLinejoin="round" />
        ))}
      </g>
    </g>
  );
};

/** Clip region for a chip that passes through the gate: above the hole centre, the hole, below the shelf. */
export const GatePassClip: React.FC<{ id: string; c?: Pt; shelfBottom: number }> = ({ id, c = GATE.c, shelfBottom }) => (
  <clipPath id={id}>
    <rect x={-4000} y={-4000} width={9000} height={4000 + c[1]} />
    <path d={ellipseD(c[0], c[1] + 4, GATE.rx - 2, GATE.ry - 2)} />
    <rect x={-4000} y={shelfBottom} width={9000} height={9000} />
  </clipPath>
);

// ---------------------------------------------------------------- packets / paths (2.10)
export type Stream = { from: number; to: number; gap: number; speed: number; dir: 1 | -1; size: number; fill: string };

export const Packets: React.FC<{ path: Path; frame: number; streams: Stream[]; visibleTo?: number }> = ({ path, frame, streams, visibleTo = 1 }) => {
  const L = path.length();
  const out: React.ReactNode[] = [];
  streams.forEach((s, si) => {
    const period = s.gap / s.speed;
    const nMax = Math.floor((Math.min(frame, s.to) - s.from) / period);
    for (let n = Math.max(0, nMax - Math.ceil(L / s.gap) - 2); n <= nMax; n++) {
      const t0 = s.from + n * period;
      const pos = (frame - t0) * s.speed;
      if (pos < 0 || pos > L) continue;
      const d = s.dir === 1 ? pos : L - pos;
      if (d > L * visibleTo) continue;
      const [x, y] = path.at(d);
      out.push(<Diamond key={`${si}-${n}`} x={x} y={y} size={s.size} fill={s.fill} />);
    }
  });
  return <g>{out}</g>;
};

/** Tool path: 4px player colour, draws from the agent down, retracts back up. */
export const ToolPath: React.FC<{ path: Path; frame: number; drawAt: number; retractAt?: number; color: string; streams?: Stream[] }> = ({
  path,
  frame,
  drawAt,
  retractAt = 1e9,
  color,
  streams = [],
}) => {
  const p = tw(frame, drawAt, drawAt + 14, EASE_OUT) * (1 - tw(frame, retractAt, retractAt + 8));
  if (p <= 0.001) return null;
  return (
    <g>
      <path d={path.sub(0, p)} fill="none" stroke={IC.void} strokeWidth={9} strokeLinecap="round" />
      <path d={path.sub(0, p)} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round" />
      {frame < retractAt ? <Packets path={path} frame={frame} streams={streams} visibleTo={p} /> : null}
    </g>
  );
};

/** Read-only mount: a conduit from the disk port up into the sandbox, with a one-way collar and lock. */
export const ReadMount: React.FC<{
  path: Path; // from the disk port (t=0) to the sandbox (t=1)
  frame: number;
  drawAt: number;
  lockAt: number;
  retractAt?: number;
  packets?: { from: number; to: number };
  lockSide?: 1 | -1;
  leadAt?: number[];
}> = ({ path, frame, drawAt, lockAt, retractAt = 1e9, packets, lockSide = -1, leadAt = [] }) => {
  const p = tw(frame, drawAt, drawAt + 14, EASE_OUT) * (1 - tw(frame, retractAt, retractAt + 10));
  if (p <= 0.001) return null;
  const L = path.length();
  const cT = 0.55;
  const collarLen = 34 / L;
  const showCollar = p > cT + collarLen;
  const c = path.atT(cT);
  const c2 = path.atT(cT + 0.01);
  const ang = (Math.atan2(c2[1] - c[1], c2[0] - c[0]) * 180) / Math.PI;
  const step = Math.floor(Math.max(0, frame - lockAt) / 10) % 3;
  const lock = spr(frame, lockAt, SNAP);
  const shackle = frame >= lockAt ? interpolate(frame - lockAt, [3, 6], [-4, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) : -4;
  const lockOut = tw(frame, retractAt, retractAt + 6);
  const nx = -Math.sin((ang * Math.PI) / 180);
  const ny = Math.cos((ang * Math.PI) / 180);
  const lp: Pt = [c[0] + nx * 52 * lockSide, c[1] + ny * 52 * lockSide];
  return (
    <g>
      <path d={path.sub(0, p)} fill="none" stroke="#6E5A96" strokeWidth={16} strokeLinecap="round" />
      <path d={path.sub(0, p)} fill="none" stroke={IC.void} strokeWidth={10} strokeLinecap="round" />
      {showCollar ? (
        <g>
          <path d={path.sub(cT - collarLen / 2, cT + collarLen / 2, 8)} fill="none" stroke="#6E5A96" strokeWidth={24} strokeLinecap="round" />
          <path d={path.sub(cT - collarLen / 2, cT + collarLen / 2, 8)} fill="none" stroke={IC.void} strokeWidth={12} strokeLinecap="butt" />
          {frame >= lockAt
            ? [0, 1, 2].map((i) => {
                const q = path.atT(cT - collarLen / 2 + ((i + step / 3) / 3) * collarLen);
                return (
                  <path
                    key={i}
                    d="M -4 -5 L 2 0 L -4 5"
                    transform={`translate(${q[0]} ${q[1]}) rotate(${ang})`}
                    fill="none"
                    stroke={IC.cream}
                    strokeWidth={4}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })
            : null}
        </g>
      ) : null}
      {packets && frame < retractAt ? (
        <Packets path={path} frame={frame} streams={[{ from: packets.from, to: packets.to, gap: 56, speed: 4, dir: 1, size: 9, fill: IC.cream }]} visibleTo={p} />
      ) : null}
      {leadAt.map((a, i) => {
        const f = frame - a;
        if (f < 0 || f * 6 > L || frame >= retractAt) return null;
        const q = path.at(f * 6);
        return <Diamond key={i} x={q[0]} y={q[1]} size={12} fill={IC.cream} />;
      })}
      {frame >= lockAt && lockOut < 1 ? <LockTile at={lp} s={1.36 * lock * (1 - lockOut)} shackle={shackle} /> : null}
    </g>
  );
};

export const LockTile: React.FC<{ at: Pt; s: number; shackle: number }> = ({ at, s, shackle }) => (
  <g transform={`translate(${at[0]} ${at[1]}) scale(${s})`}>
    <circle r={22} cy={5} fill={IC.void} />
    <circle r={22} fill={IC.floor} stroke={IC.cream} strokeWidth={3} />
    <path d={`M -6 ${-1 + shackle} L -6 -6 A 6 6 0 0 1 6 -6 L 6 ${-1 + shackle}`} transform={`translate(0 ${shackle})`} fill="none" stroke={IC.cream} strokeWidth={3} strokeLinecap="round" />
    <rect x={-9} y={-2} width={18} height={14} rx={3} fill={IC.cream} />
  </g>
);

// ---------------------------------------------------------------- asset chip (2.7)
export type ChipKind = "castle" | "forest" | "tractor";

export const ChipMini: React.FC<{ kind: ChipKind; o: Pt; k: number; frame: number }> = ({ kind, o, k, frame }) => {
  if (kind === "castle") return <MiniCastle o={o} k={k} frame={frame} start={-1e6} stagger={0} />;
  if (kind === "forest") return <MiniForest o={o} k={k * 1.15} frame={frame} start={-1e6} stagger={0} count={7} />;
  return <MiniTractor o={o} k={k * 1.4} />;
};

/** An output/asset in transit: an iso tile carrying the miniature. `o` = tile top centre. */
export const AssetChip: React.FC<{
  kind: ChipKind;
  o: Pt;
  owner: PlayerTheme;
  frame: number;
  scale?: number;
  tileScale?: number;
  ticked?: number; // frame the tick pops
  trace?: number; // 0..1 outline trace
  miniK?: number;
  tickSize?: number;
}> = ({ kind, o, owner, frame, scale = 1, tileScale = 1, ticked, trace = 0, miniK = 0.5, tickSize = 1 }) => {
  const k = 0.5 * tileScale;
  const top: Pt[] = [iso(-1.8, -1.8, 0, o, k), iso(1.8, -1.8, 0, o, k), iso(1.8, 1.8, 0, o, k), iso(-1.8, 1.8, 0, o, k)];
  const tick = ticked !== undefined ? spr(frame, ticked, SNAP) : 0;
  return (
    <g transform={`translate(${o[0]} ${o[1]}) scale(${scale}) translate(${-o[0]} ${-o[1]})`}>
      {tileScale > 0.02 ? (
        <>
          <Prism x={-1.8} y={-1.8} z={-0.45} w={3.6} d={3.6} h={0.45} tones={TONES.stone} o={o} k={k} />
          <polygon points={pts(top)} fill="none" stroke={owner.base} strokeWidth={3} strokeLinejoin="round" />
          {trace > 0 ? <polygon points={pts(top)} pathLength={1} fill="none" stroke={IC.cream} strokeWidth={4} strokeDasharray={`${trace} 1`} strokeLinejoin="round" /> : null}
        </>
      ) : null}
      <ChipMini kind={kind} o={o} k={miniK} frame={frame} />
      {tick > 0.01 ? <TickTag x={top[1][0] + 4} y={top[1][1] - 6} s={tick * tickSize} /> : null}
    </g>
  );
};

// ---------------------------------------------------------------- sandbox (2.6)
const SB = { half: 2.5, h: 3.4 };
type Ghost = "hill" | "village" | "island";

const ghostPaths = (kind: Ghost, o: Pt): { d: string; w?: number }[] => {
  const T = (p: Pt[], s: number, c: Pt) => "M " + p.map(([x, y]) => `${(c[0] + x * s).toFixed(1)} ${(c[1] + y * s).toFixed(1)}`).join(" L ") + " Z";
  if (kind === "hill") {
    const c: Pt = [o[0] + 4, o[1] + 6];
    const hc = [-92, -22];
    const rel = (p: Pt[]) => p.map(([x, y]) => [x - hc[0], y - hc[1]] as Pt);
    return [{ d: T(rel(ISLAND.hill), 1.9, c) }, { d: T(rel(ISLAND.hill), 1.3, [c[0], c[1] - 4]) }, { d: T(rel(ISLAND.plateau.map(([x, y]) => [x, y + 30] as Pt)), 1.9, [c[0], c[1] - 10]) }];
  }
  if (kind === "village") {
    const hut = (x: number, y: number) => {
      const P = (a: number, b: number): Pt => iso(a, b, 0, [o[0] + x, o[1] + y], 0.6);
      return { d: "M " + [P(-0.6, -0.6), P(0.6, -0.6), P(0.6, 0.6), P(-0.6, 0.6)].map((p) => p.join(" ")).join(" L ") + " Z" };
    };
    return [{ d: `M ${o[0] - 120} ${o[1] + 30} C ${o[0] - 60} ${o[1] + 2} ${o[0] + 40} ${o[1] + 8} ${o[0] + 118} ${o[1] + 30}` }, hut(-44, 46), hut(0, 60), hut(44, 46)];
  }
  // island (fresh sandbox): island edge, hill, castle, trees
  const s = 0.62;
  const c: Pt = [o[0], o[1] + 2];
  const out: { d: string; w?: number }[] = [{ d: T(ISLAND.sand, s, c) }, { d: T(ISLAND.hill, s, c) }];
  const cc: Pt = [c[0] + ISLAND.castle[0] * s, c[1] + ISLAND.castle[1] * s + 6];
  const ck = 0.3;
  const P = (a: number, b: number, z: number): Pt => iso(a, b, z, cc, ck);
  const box = (x: number, y: number, w: number, h: number) =>
    `M ${P(x, y + w, 0).join(" ")} L ${P(x + w, y + w, 0).join(" ")} L ${P(x + w, y, 0).join(" ")} L ${P(x + w, y, h).join(" ")} L ${P(x, y, h).join(" ")} L ${P(x, y + w, h).join(" ")} Z M ${P(x + w, y + w, 0).join(" ")} L ${P(x + w, y + w, h).join(" ")} L ${P(x, y + w, h).join(" ")} M ${P(x + w, y + w, h).join(" ")} L ${P(x + w, y, h).join(" ")}`;
  out.push({ d: box(-1.6, -1.6, 3.2, 1.0) }, { d: box(-0.6, -0.6, 1.2, 2.4) });
  const fc: Pt = [c[0] + ISLAND.forest[0] * s, c[1] + ISLAND.forest[1] * s];
  [
    [-16, -4],
    [0, -10],
    [16, -4],
    [-8, 8],
    [10, 8],
  ].forEach(([x, y]) => {
    const b: Pt = [fc[0] + x, fc[1] + y];
    out.push({ d: `M ${b[0] - 7} ${b[1]} L ${b[0]} ${b[1] - 22} L ${b[0] + 7} ${b[1]} Z` });
  });
  return out;
};

export type SandboxProps = {
  o: Pt;
  owner: PlayerTheme;
  frame: number;
  outlineAt: number;
  assembleAt?: number;
  tabAt?: number;
  powerDownAt?: number;
  exitAt?: number;
  enterAt?: number; // fresh sandbox drops in from above, already live
  pips?: number;
  ghost: Ghost;
  ghostLevel?: number;
  ghostDraw?: number; // 0..1 draw progress (island ghost)
  lapAt?: number | number[];
  pulseAt?: number;
  bobPhase: number;
  tabSide?: "left" | "right";
  /** Scale for the tab so its text keeps a constant screen size (1 / camera zoom). */
  textScale?: number;
  children?: React.ReactNode;
};

export const sandboxBob = (frame: number, phase: number) => 5 * Math.sin((2 * Math.PI * (frame + phase)) / 96);

export const SandboxShadow: React.FC<{ o: Pt; frame: number; visibleFrom: number; goneAt?: number; bobPhase: number }> = ({ o, frame, visibleFrom, goneAt = 1e9, bobPhase }) => {
  if (frame < visibleFrom) return null;
  const s = (1 - (sandboxBob(frame, bobPhase) + 5) / 10 * 0.06) * (1 - tw(frame, goneAt, goneAt + 14));
  if (s <= 0.01) return null;
  const c: Pt = [o[0] + 25, o[1] + 83];
  const r: Pt[] = [
    [c[0] - 160 * s, c[1]],
    [c[0], c[1] - 80 * s],
    [c[0] + 160 * s, c[1]],
    [c[0], c[1] + 80 * s],
  ];
  return <Poly p={r} fill={IC.void} />;
};

export const Sandbox: React.FC<SandboxProps> = (p) => {
  const { frame, owner } = p;
  if (frame < p.outlineAt) return null;
  const bob = sandboxBob(frame, p.bobPhase);
  const enter = p.enterAt !== undefined ? spr(frame, p.enterAt, ENTER) : 1;
  const exitP = p.exitAt !== undefined ? spr(frame, p.exitAt, EXIT) : 0;
  const exitFade = p.exitAt !== undefined ? 1 - tw(frame, p.exitAt + 2, p.exitAt + 10) : 1;
  if (exitFade <= 0) return null;
  const pulse = p.pulseAt !== undefined && frame >= p.pulseAt ? Math.sin(Math.min(1, (frame - p.pulseAt) / 9) * Math.PI) * 0.05 : 0;
  const o: Pt = [p.o[0], p.o[1] + bob - (1 - enter) * 40 - exitP * 30];
  const live = p.assembleAt !== undefined && frame >= p.assembleAt && (p.powerDownAt === undefined || frame < p.powerDownAt + 8);
  const a = p.assembleAt ?? 1e9;
  const floorUp = live ? (1 - spr(frame, a, SNAP)) * 20 : 0;
  const walls = p.assembleAt === undefined ? 0 : spr(frame, a + 2, LAYOUT, 10) * (p.powerDownAt !== undefined ? 1 - tw(frame, p.powerDownAt, p.powerDownAt + 8) : 1);
  const frameSolid = live ? tw(frame, a + 4, a + 16) : 0;
  const outlineDraw = tw(frame, p.outlineAt, p.outlineAt + 12, EASE_OUT);
  const P = (x: number, y: number, z: number): Pt => iso(x, y, z, o);
  const H = SB.h;
  const h = SB.half;
  const fadeIn = clamp01((frame - p.outlineAt + 1) / 4) * exitFade;
  const edgeStyle = { stroke: IC.cream, strokeOpacity: 0.7 * Math.max(frameSolid, 0.64 * (1 - frameSolid)), strokeWidth: 4, strokeLinecap: "round" as const, fill: "none" };
  const dash = frameSolid >= 1 ? undefined : "6 10";
  const E = (a1: Pt, b1: Pt, key: string) => (
    <path key={key} d={`M ${a1[0]} ${a1[1]} L ${b1[0]} ${b1[1]}`} {...edgeStyle} strokeDasharray={dash} pathLength={dash ? undefined : 1} />
  );
  // edges
  const back = [
    E(P(-h, -h, 0), P(-h, -h, H), "bv"),
    E(P(-h, h, H), P(-h, -h, H), "bt1"),
    E(P(-h, -h, H), P(h, -h, H), "bt2"),
    E(P(-h, h, 0), P(-h, -h, 0), "bb1"),
    E(P(-h, -h, 0), P(h, -h, 0), "bb2"),
  ];
  const front = [
    E(P(-h, h, 0), P(-h, h, H), "fv1"),
    E(P(h, -h, 0), P(h, -h, H), "fv2"),
    E(P(h, h, 0), P(h, h, H), "fv3"),
    E(P(-h, h, H), P(h, h, H), "ft1"),
    E(P(h, h, H), P(h, -h, H), "ft2"),
    E(P(-h, h, 0), P(h, h, 0), "fb1"),
    E(P(h, h, 0), P(h, -h, 0), "fb2"),
  ];
  const wallL: Pt[] = [P(-h, h, 0), P(-h, -h, 0), P(-h, -h, H * walls), P(-h, h, H * walls)];
  const wallR: Pt[] = [P(-h, -h, 0), P(h, -h, 0), P(h, -h, H * walls), P(-h, -h, H * walls)];
  const rim: Pt[] = [P(-h, -h, H), P(h, -h, H), P(h, h, H), P(-h, h, H)];
  const rimD = "M " + rim.map((q) => q.join(" ")).join(" L ") + " Z";
  const ghostOp = (p.ghostLevel ?? 0.25) * (live || p.enterAt !== undefined ? 1 : 0);
  const gp = ghostPaths(p.ghost, P(0, 0, 0));
  const tabSt = p.tabAt !== undefined ? spr(frame, p.tabAt, ENTER) : 0;
  const tabOut = p.powerDownAt !== undefined ? tw(frame, p.powerDownAt, p.powerDownAt + 8) : 0;
  const tabVis = p.tabAt !== undefined && frame >= p.tabAt && tabOut < 1;
  const laps = p.lapAt === undefined ? [] : Array.isArray(p.lapAt) ? p.lapAt : [p.lapAt];
  const lapFrom = laps.filter((l) => frame >= l && frame < l + 24).pop();
  const lap = lapFrom !== undefined ? (frame - lapFrom) / 24 : -1;
  // tab geometry: sits on the outer top edge (left edge for Manu, mirrored for Sam)
  const side = p.tabSide ?? "left";
  const edgeMid = side === "left" ? P(-h, 0, H) : P(0, -h, H);
  const tabW = owner.shape === "none" ? 236 : 300;
  const tabX = side === "left" ? edgeMid[0] - tabW + 34 : edgeMid[0] - 34;
  const tabY = edgeMid[1] - 78;
  const pipsN = p.pips ?? 0;
  return (
    <g opacity={fadeIn < 1 ? fadeIn : undefined} transform={pulse ? `translate(${o[0]} ${o[1]}) scale(${1 + pulse}) translate(${-o[0]} ${-o[1]})` : undefined}>
      {/* mount collar under the floor's front corner */}
      {live || p.enterAt !== undefined ? <Slab cx={P(h, h, -0.3)[0]} yt={P(h, h, -0.3)[1] - 2} h={12} rx={14} tones={{ top: IC.dusk500, left: IC.dusk500, right: IC.dusk700 }} seam={false} /> : null}
      {/* floor slab */}
      {live || p.enterAt !== undefined ? (
        <g transform={`translate(0 ${floorUp})`}>
          <Prism x={-h} y={-h} z={-0.3} w={5} d={5} h={0.3} tones={TONES.slab} o={o} k={1} />
          {[-2, -1, 0, 1, 2].flatMap((gx) => [-2, -1, 0, 1, 2].map((gy) => <circle key={`${gx}${gy}`} cx={P(gx, gy, 0)[0]} cy={P(gx, gy, 0)[1]} r={2} fill={IC.dusk500} />))}
        </g>
      ) : null}
      {walls > 0.01 ? (
        <>
          <Poly p={wallL} fill={IC.dusk800} />
          <Poly p={wallR} fill={IC.dusk700} />
        </>
      ) : null}
      {/* back frame edges */}
      <g style={{ clipPath: undefined }}>{outlineDraw < 1 && !live ? <g opacity={outlineDraw}>{back}</g> : back}</g>
      {/* ghost world: the read-only view (lines only) */}
      {ghostOp > 0
        ? gp.map((g, i) => (
            <path
              key={i}
              d={g.d}
              pathLength={1}
              fill="none"
              stroke={IC.cream}
              strokeOpacity={ghostOp}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              strokeDasharray={p.ghostDraw !== undefined ? `${clamp01(p.ghostDraw * gp.length - i)} 1` : undefined}
            />
          ))
        : null}
      {/* the miniature */}
      {p.children}
      {/* front panes: the one permitted flat tint */}
      {walls > 0.01 ? (
        <>
          <Poly p={[P(-h, h, 0), P(h, h, 0), P(h, h, H * walls), P(-h, h, H * walls)]} fill="rgba(255,246,233,0.07)" sw={0} />
          <Poly p={[P(h, h, 0), P(h, -h, 0), P(h, -h, H * walls), P(h, h, H * walls)]} fill="rgba(255,246,233,0.07)" sw={0} />
        </>
      ) : null}
      {outlineDraw < 1 && !live ? <g opacity={outlineDraw}>{front}</g> : front}
      {/* membrane: dotted player-colour rim */}
      {live && walls > 0.9 ? <path d={rimD} fill="none" stroke={owner.base} strokeWidth={3} strokeDasharray="2 12" strokeLinecap="round" /> : null}
      {lap >= 0 ? <path d={rimD} pathLength={1} fill="none" stroke={IC.cream} strokeWidth={5} strokeLinecap="round" strokeDasharray="0.08 0.92" strokeDashoffset={-lap} /> : null}
      {/* tab */}
      {tabVis ? (
        <g
          transform={`translate(${edgeMid[0]} ${edgeMid[1]}) scale(${p.textScale ?? 1}) translate(${-edgeMid[0]} ${-edgeMid[1]}) translate(${tabX + tabW / 2} ${tabY + 26 + tabOut * 10}) scale(${interpolate(tabSt, [0, 1], [0.6, 1])}) rotate(${interpolate(tabSt, [0, 1], [-4, 0])}) translate(${-(tabX + tabW / 2)} ${-(tabY + 26)})`}
          opacity={clamp01((frame - (p.tabAt ?? 0) + 1) / 4) * (1 - tabOut)}
        >
          <rect x={tabX} y={tabY + 5} width={tabW} height={52} rx={12} fill={IC.void} />
          <rect x={tabX} y={tabY} width={tabW} height={52} rx={12} fill={IC.floor} stroke="rgba(255,246,233,0.18)" strokeWidth={3} />
          {owner.shape !== "none" ? <Glyph shape={owner.shape} x={tabX + 24} y={tabY + 26} size={16} fill={owner.base} /> : null}
          <text x={tabX + (owner.shape !== "none" ? 42 : 18)} y={tabY + 35} fill={IC.cream} style={{ fontFamily: FONT.display, fontWeight: 600, fontSize: 25 }}>
            Archil Sandbox
          </text>
          {owner.shape !== "none"
            ? [0, 1, 2, 3, 4, 5].map((i) => {
                const filled = i < pipsN;
                const x = tabX + 226 + (i % 3) * 22;
                const y = tabY + 9 + Math.floor(i / 3) * 18;
                return <rect key={i} x={x} y={y} width={14} height={14} rx={3} fill={filled ? owner.base : "#40305E"} />;
              })
            : null}
        </g>
      ) : null}
    </g>
  );
};

/** Dashed outline left on the sandbox floor where an output was lifted out. */
export const FootprintOutline: React.FC<{ o: Pt; half: number; k?: number }> = ({ o, half, k = 1 }) => {
  const c = [iso(-half, -half, 0, o, k), iso(half, -half, 0, o, k), iso(half, half, 0, o, k), iso(-half, half, 0, o, k)];
  return <polygon points={pts(c)} fill="none" stroke={IC.cream} strokeOpacity={0.35} strokeWidth={2} strokeDasharray="6 8" />;
};

// ---------------------------------------------------------------- the Archil disk (2.1, 2.11, 2.12)
export type Band = { tones: Tones; at: number };
export type IslandState = { castle?: { at: number } | null; forest?: { at: number } | null; tractor?: { at: number } | null; silhouette?: boolean };
export type DiskTop = {
  key: string;
  dx: number;
  bands: Band[]; // bottom-up, above the flange (post-fork changes)
  worldBand?: { tones: Tones; at: number };
  lift?: number; // extra gap under this top's lowest part (checkpoint explode)
  island: IslandState;
  islandChildren?: React.ReactNode;
  /** Height of this top's change bands (default 12). */
  bandH?: number;
  /** HEAVY squash of this top only (a change landing in this world). */
  squashAt?: number[];
};
export type DiskProps = {
  frame: number;
  base?: Pt; // plinth bottom centre
  shared: Band[]; // bands below the flange (or all bands without a flange)
  flange?: { at: number; spread: number; engrave?: number };
  tops: DiskTop[]; // in draw order
  /** gap (px) above shared part i (1 = first world layer ... ), from bottom; only for the exploded view. */
  gap?: (i: number, n: number) => number;
  assetsAt?: number; // frame the world-asset icons pop (exploded view)
  ports?: boolean;
  label?: boolean;
  rise?: number; // px below its resting place
  squashAt?: number[];
  pulseAt?: number[];
  /** EMPHASIS pulse on the shared trunk only (plinth, layers, shared bands, flange). */
  trunkPulseAt?: number[];
  /** Screen-size compensation for the plinth's "Archil" (1 / camera zoom, capped). */
  textScale?: number;
};

const LAYER_TONES: Tones[] = [
  { top: "#9A82E6", left: IC.violet500, right: IC.violet600 },
  { top: "#8263D9", left: IC.violet600, right: IC.violet700 },
  { top: "#9A82E6", left: IC.violet500, right: IC.violet600 },
];
const ASSETS: AssetKind[][] = [
  ["rock", "sign", "boat"],
  ["water", "dock", "palm"],
  ["terrain", "hut", "track"],
];

const bandH = (frame: number, at: number, h = 12) => (frame < at ? 0 : h * Math.max(0, spr(frame, at, SNAP)));

export type DiskLayout = {
  shared: { kind: "plinth" | "layer" | "band"; yt: number; h: number; tones: Tones; i: number }[];
  flange?: { yt: number; h: number; spread: number };
  tops: { key: string; cx: number; trayY: number; waterY: number; parts: { kind: "band" | "world" | "tray"; yt: number; h: number; tones: Tones }[] }[];
  portY: number;
  base: Pt;
};

export const diskLayout = (p: DiskProps): DiskLayout => {
  const { frame } = p;
  const base: Pt = p.base ?? [960, 1048];
  let y = base[1] + (p.rise ?? 0);
  const shared: DiskLayout["shared"] = [];
  const parts: { kind: "plinth" | "layer" | "band"; h: number; tones: Tones }[] = [
    { kind: "plinth", h: 30, tones: { top: IC.violet600, left: IC.violet700, right: IC.violet800 } },
    ...LAYER_TONES.map((t) => ({ kind: "layer" as const, h: 24, tones: t })),
    ...p.shared.map((b) => ({ kind: "band" as const, h: bandH(frame, b.at), tones: b.tones })),
  ];
  const nShared = parts.length + (p.flange ? 1 : 0) + 1;
  parts.forEach((pt, i) => {
    if (i > 0) y -= p.gap ? p.gap(i, nShared) : 0;
    shared.push({ ...pt, yt: y - pt.h, i });
    y -= pt.h;
  });
  let flange: DiskLayout["flange"];
  if (p.flange && frame >= p.flange.at) {
    y -= p.gap ? p.gap(parts.length, nShared) : 0;
    const fh = 10 * Math.min(1.15, spr(frame, p.flange.at, SNAP));
    flange = { yt: y - fh, h: fh, spread: p.flange.spread };
    y -= fh;
  }
  const tops = p.tops.map((t) => {
    let yy = y - (t.lift ?? 0) - (p.gap ? p.gap(nShared - 1, nShared) : 0);
    const tp: DiskLayout["tops"][number]["parts"] = [];
    for (const b of t.bands) {
      const h = bandH(frame, b.at, t.bandH ?? 12);
      tp.push({ kind: "band", yt: yy - h, h, tones: b.tones });
      yy -= h;
    }
    if (t.worldBand && frame >= t.worldBand.at) {
      const h = 16 * Math.min(1.1, spr(frame, t.worldBand.at, SNAP));
      tp.push({ kind: "world", yt: yy - h, h, tones: t.worldBand.tones });
      yy -= h;
    }
    tp.push({ kind: "tray", yt: yy - 16, h: 16, tones: { top: IC.cream, left: IC.paperSunken, right: IC.lilacGrey } });
    yy -= 16;
    return { key: t.key, cx: base[0] + t.dx, trayY: yy, waterY: yy + 4, parts: tp };
  });
  const mid = shared.find((s) => s.kind === "layer" && s.i === 2);
  return { shared, flange, tops, portY: (mid?.yt ?? 0) + 46, base };
};

const Ripples: React.FC<{ cx: number; y: number; frame: number }> = ({ cx, y, frame }) => {
  const dx = 6 * Math.sin((2 * Math.PI * frame) / 90);
  return (
    <g stroke={IC.teal300} strokeWidth={3} strokeLinecap="round" fill="none">
      <path d={`M ${cx - 232 + dx} ${y + 64} q 18 -8 36 0`} />
      <path d={`M ${cx + 150 - dx} ${y + 96} q 20 -8 40 0`} />
      <path d={`M ${cx - 70 + dx * 0.6} ${y + 118} q 16 -7 32 0`} />
    </g>
  );
};

const ENGRAVE_LINES = (() => {
  const T = (p: Pt[]) => "M " + p.map(([x, y]) => `${x} ${y}`).join(" L ") + " Z";
  const lines: string[] = [T(ISLAND.sand), T(ISLAND.hill), T(ISLAND.plateau)];
  const cc: Pt = [ISLAND.castle[0], ISLAND.castle[1] + 2];
  const P = (a: number, b: number): Pt => iso(a, b, 0, cc, 0.44);
  lines.push(T([P(-1.6, -1.6), P(1.6, -1.6), P(1.6, 1.6), P(-1.6, 1.6)]));
  lines.push(T([P(-0.6, -0.6), P(0.6, -0.6), P(0.6, 0.6), P(-0.6, 0.6)]));
  const fc = ISLAND.forest;
  [
    [-26, -8],
    [-4, -16],
    [20, -8],
    [-16, 8],
    [6, 2],
    [28, 10],
    [-2, 22],
  ].forEach(([x, y]) => lines.push(`M ${fc[0] + x - 8} ${fc[1] + y} L ${fc[0] + x} ${fc[1] + y - 20} L ${fc[0] + x + 8} ${fc[1] + y} Z`));
  ISLAND.huts.forEach(([x, y]) => lines.push(`M ${x - 12} ${y} L ${x} ${y - 6} L ${x + 12} ${y} L ${x} ${y + 6} Z`));
  return lines;
})();

export const ArchilDisk: React.FC<DiskProps & { layout?: DiskLayout }> = (p) => {
  const { frame } = p;
  const L = p.layout ?? diskLayout(p);
  const cx = L.base[0];
  const squash = (p.squashAt ?? []).reduce((acc, a) => (frame >= a ? acc * interpolate(spr(frame, a, HEAVY), [0, 1], [0.95, 1]) : acc), 1);
  const pulse = (p.pulseAt ?? []).reduce((acc, a) => acc + (frame >= a && frame < a + 14 ? Math.sin(((frame - a) / 14) * Math.PI) * 0.035 : 0), 0);
  const by = L.base[1] + (p.rise ?? 0);
  const explodeOn = p.gap ? p.gap(3, 10) > 4 : false;
  const trunk = (p.trunkPulseAt ?? []).reduce((a, t) => a + (frame >= t && frame < t + 24 ? Math.sin(spr(frame, t, EMPHASIS) * Math.PI) * 0.06 : 0), 0);
  // a cream stroke along the front arc of a band for 6 f after it lands (spec P3: band insert flash)
  const flash = (x: number, yt: number, h: number, rx: number, at: number) =>
    frame >= at && frame < at + 6 ? (
      <path d={`M ${x - rx} ${yt + h / 2} A ${rx} ${rx / 2} 0 0 0 ${x + rx} ${yt + h / 2}`} fill="none" stroke={IC.cream} strokeWidth={4} opacity={1 - tw(frame, at + 2, at + 6)} />
    ) : null;
  return (
    <g transform={`translate(${cx} ${by}) scale(${1 + pulse} ${squash * (1 + pulse)}) translate(${-cx} ${-by})`}>
      <g transform={trunk ? `translate(${cx} ${by}) scale(${1 + trunk}) translate(${-cx} ${-by})` : undefined}>
      {L.shared.map((s) => {
        if (s.h < 0.5) return null;
        const rx = s.kind === "plinth" ? 310 : 290;
        return (
          <g key={`s${s.i}`}>
            <Slab cx={cx} yt={s.yt} h={s.h} rx={rx} tones={s.tones} seam={s.kind !== "plinth"} />
            {s.kind === "plinth" && p.label !== false ? (
              <text
                x={cx}
                y={s.yt + 155 + 24}
                textAnchor="middle"
                fill={IC.cream}
                fillOpacity={0.85}
                style={{ fontFamily: FONT.display, fontWeight: 600, fontSize: 26 * Math.min(1.15, p.textScale ?? 1), letterSpacing: "0.04em" }}
              >
                Archil
              </text>
            ) : null}
            {s.kind === "band" && p.shared[s.i - 4] ? flash(cx, s.yt, s.h, 290, p.shared[s.i - 4].at) : null}
            {s.kind === "layer" && s.i === 2 && p.ports ? (
              <>
                <Ellipse cx={cx - 281} cy={s.yt + 12 + 36} rx={9} ry={14} fill={IC.void} stroke="rgba(255,246,233,0.4)" sw={3} />
                <Ellipse cx={cx + 281} cy={s.yt + 12 + 36} rx={9} ry={14} fill={IC.void} stroke="rgba(255,246,233,0.4)" sw={3} />
              </>
            ) : null}
            {s.kind === "layer" && explodeOn && p.assetsAt !== undefined
              ? ASSETS[s.i - 1].map((kind, j) => {
                  const at = p.assetsAt! + (3 - s.i) * 3 + j;
                  if (frame < at) return null;
                  const x = (j - 1) * 150;
                  const yy = s.yt + 145 * Math.sqrt(1 - (x / 290) ** 2) - 16;
                  const sc = spr(frame, at, SNAP);
                  const o: Pt = [cx + x, yy];
                  return (
                    <g key={kind} transform={`translate(${o[0]} ${o[1]}) scale(${sc}) translate(${-o[0]} ${-o[1]})`}>
                      <AssetIcon kind={kind} o={o} s={1.25} />
                    </g>
                  );
                })
              : null}
          </g>
        );
      })}
      {L.flange ? (
        <g>
          <Slab cx={cx} yt={L.flange.yt} h={L.flange.h} rx={302} ry={151} s={L.flange.spread} tones={TONES.gold} />
          {p.flange?.engrave ? (
            <g transform={`translate(${cx} ${L.flange.yt})`}>
              <path d={ENGRAVE_LINES[0]} fill={IC.gold} opacity={tw(p.flange.engrave, 0.5, 1)} />
              {ENGRAVE_LINES.map((d, i) => (
                <path
                  key={i}
                  d={d}
                  pathLength={1}
                  fill="none"
                  stroke={IC.gold700}
                  strokeWidth={4}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  strokeDasharray={`${clamp01(p.flange!.engrave! * ENGRAVE_LINES.length * 0.6 - i * 0.6)} 1`}
                />
              ))}
            </g>
          ) : null}
          <g>
            <rect x={-13} y={-13} width={26} height={26} rx={4} transform={`translate(${cx} ${L.flange.yt + L.flange.h + 151 + 5}) rotate(45)`} fill={IC.void} />
            <rect
              x={-13}
              y={-13}
              width={26}
              height={26}
              rx={4}
              transform={`translate(${cx} ${L.flange.yt + L.flange.h + 151}) rotate(45)`}
              fill={IC.gold}
              stroke={IC.ink}
              strokeWidth={3}
            />
          </g>
        </g>
      ) : null}
      </g>
      {L.tops.map((t, ti) => {
        const top = p.tops[ti];
        const sq = (top.squashAt ?? []).reduce((acc, a) => (frame >= a ? acc * interpolate(spr(frame, a, HEAVY), [0, 1], [0.9, 1]) : acc), 1);
        const ty = (t.parts[0]?.yt ?? t.trayY) + (t.parts[0]?.h ?? 0);
        return (
          <g key={t.key} transform={sq !== 1 ? `translate(${t.cx} ${ty}) scale(1 ${sq}) translate(${-t.cx} ${-ty})` : undefined}>
            {t.parts.map((pt, i) =>
              pt.kind === "tray" ? (
                <g key={i}>
                  <Slab cx={t.cx} yt={pt.yt} h={pt.h} rx={290} tones={pt.tones} />
                  <Ellipse cx={t.cx} cy={pt.yt} rx={268} ry={134} fill={IC.lilacGrey} />
                  <Ellipse cx={t.cx} cy={pt.yt + 4} rx={268} ry={134} fill={IC.teal} />
                  <Ripples cx={t.cx} y={pt.yt + 4} frame={frame} />
                  <MiniIsland o={[t.cx, pt.yt + 4]} frame={frame} {...top.island}>
                    {top.islandChildren}
                  </MiniIsland>
                </g>
              ) : pt.h < 0.5 ? null : pt.kind === "world" ? (
                <g key={i}>
                  <Slab cx={t.cx} yt={pt.yt} h={pt.h} rx={290} tones={pt.tones} />
                  {/* world band: told apart from change bands by form (void seams + notches) */}
                  <path d={`M ${t.cx - 290} ${pt.yt + pt.h} A 290 145 0 0 0 ${t.cx + 290} ${pt.yt + pt.h}`} fill="none" stroke={IC.void} strokeWidth={3} />
                  <path d={`M ${t.cx - 290} ${pt.yt} A 290 145 0 0 0 ${t.cx + 290} ${pt.yt}`} fill="none" stroke={IC.void} strokeWidth={3} />
                  {pt.h > 8
                    ? [-240, -200, -160, -120, -80, -40, 0, 40, 80, 120, 160, 200, 240].map((dx) => {
                        const yy = pt.yt + 145 * Math.sqrt(1 - (dx / 290) ** 2);
                        return <line key={dx} x1={t.cx + dx} y1={yy + 4} x2={t.cx + dx} y2={yy + pt.h - 4} stroke={IC.void} strokeWidth={6} />;
                      })
                    : null}
                </g>
              ) : (
                <g key={i}>
                  <Slab cx={t.cx} yt={pt.yt} h={pt.h} rx={290} tones={pt.tones} />
                  {top.bands.length ? flash(t.cx, pt.yt, pt.h, 290, top.bands[t.parts.filter((q) => q.kind === "band").indexOf(pt)]?.at ?? -1e9) : null}
                </g>
              ),
            )}
          </g>
        );
      })}
    </g>
  );
};

/** Cast shadow of the disk on the floor. */
export const DiskShadow: React.FC<{ base?: Pt; spread?: number; scale?: number }> = ({ base = [960, 1048], spread = 0, scale = 1 }) => (
  <path d={stadiumTopD(base[0] + 30, base[1] + 32, 340 * scale, 170 * scale, spread)} fill={IC.void} />
);

/** Mask the disk below the socket's front arc so it rises out of the hole. */
export const SocketClip: React.FC<{ id: string }> = ({ id }) => (
  <clipPath id={id}>
    <path d={`M -4000 -4000 L 6000 -4000 L 6000 1048 L 1270 1048 A 310 155 0 0 1 650 1048 L -4000 1048 Z`} />
  </clipPath>
);

export const worldBandTones = { original: TONES.coral, fork: TONES.teal } as const;
export { bandTones, shade };
