/**
 * Draws the designed fallback cover (coverArtModel.ts) as an inline SVG that fills its box (16:9,
 * `preserveAspectRatio="xMidYMid slice"`). Decorative: the card carries the game's name.
 */
import { type ReactElement, memo, useId, useMemo } from "react";
import type { CoverLook } from "@buildparty/protocol";
import { ART_H, ART_W, type ArtTree, type CoverArtModel, type TreeKind, coverArt } from "./coverArtModel";

export const CoverArt = memo(function CoverArt({ look, seed, className }: { look: CoverLook | null | undefined; seed: string; className?: string }) {
  const m = useMemo(() => coverArt(look, seed), [look, seed]);
  const id = useId().replace(/:/g, "");
  const behind = m.trees.filter((t) => t.y < m.landmark.y);
  const front = m.trees.filter((t) => t.y >= m.landmark.y);
  return (
    <svg className={className} viewBox={`0 0 ${ART_W} ${ART_H}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false" data-art-phase={m.phase} data-art-motif={m.landmark.motif}>
      <defs>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={m.sky.top} />
          <stop offset="0.55" stopColor={m.sky.mid} />
          <stop offset="1" stopColor={m.sky.bottom} />
        </linearGradient>
        {m.sun && (
          <radialGradient id={`${id}g`}>
            <stop offset="0" stopColor={m.sun.glow} stopOpacity="0.85" />
            <stop offset="1" stopColor={m.sun.glow} stopOpacity="0" />
          </radialGradient>
        )}
        <linearGradient id={`${id}h`} gradientUnits="userSpaceOnUse" x1={m.land.shadeFrom} y1="0" x2={m.land.shadeTo} y2="0">
          <stop offset="0" stopColor={m.land.shade} stopOpacity="0" />
          <stop offset="0.35" stopColor={m.land.shade} stopOpacity="0.55" />
          <stop offset="1" stopColor={m.land.shade} stopOpacity="0.8" />
        </linearGradient>
        {m.water && (
          <linearGradient id={`${id}w`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={m.water.colour} />
            <stop offset="1" stopColor={m.water.deep} />
          </linearGradient>
        )}
      </defs>
      <rect width={ART_W} height={ART_H} fill={`url(#${id}s)`} />
      {m.sun && (
        <g>
          <circle cx={m.sun.x} cy={m.sun.y} r={m.sun.r * 3.2} fill={`url(#${id}g)`} />
          <circle cx={m.sun.x} cy={m.sun.y} r={m.sun.r} fill={m.sun.colour} />
        </g>
      )}
      {m.clouds.map((c, i) => (
        <g key={i} fill={c.colour} opacity={m.phase === "night" ? 0.35 : 0.9}>
          <ellipse cx={c.x} cy={c.y} rx={c.w / 2} ry={c.w / 7} />
          <ellipse cx={c.x - c.w / 6} cy={c.y - c.w / 9} rx={c.w / 5} ry={c.w / 7} />
          <ellipse cx={c.x + c.w / 8} cy={c.y - c.w / 7} rx={c.w / 4.5} ry={c.w / 6} />
        </g>
      ))}
      <path d={m.farHills.path} fill={m.farHills.colour} />
      {m.water && (
        <g>
          <rect y={m.water.y} width={ART_W} height={ART_H - m.water.y} fill={`url(#${id}w)`} />
          <path d={m.water.waves} fill="none" stroke={m.water.glint} strokeWidth="1.2" strokeLinecap="round" opacity="0.45" />
        </g>
      )}
      {m.land.under && <path d={m.land.under} fill={m.land.underColour} />}
      {m.land.beach && <path d={m.land.beach} fill={m.land.beachColour} />}
      <path d={m.land.path} fill={m.land.colour} />
      <path d={m.land.path} fill={`url(#${id}h)`} />
      {behind.map((t, i) => (
        <Tree key={`b${i}`} t={t} kind={m.treeKind} leaf={m.leaf} trunk={m.colours.woodDark} />
      ))}
      <g transform={`translate(${m.landmark.x} ${m.landmark.y}) scale(${m.landmark.scale})`}>
        <Landmark m={m} />
      </g>
      {front.map((t, i) => (
        <Tree key={`f${i}`} t={t} kind={m.treeKind} leaf={m.leaf} trunk={m.colours.woodDark} />
      ))}
      {m.dragon && (
        <g transform={`translate(${m.dragon.x} ${m.dragon.y}) scale(${m.dragon.flip ? -1.3 : 1.3} 1.3)`} fill={m.dragon.colour}>
          <path d="M-14 2 C-8 -1 -2 -2 6 -1 L13 -5 L11 -1 L15 0 L9 2 C2 4 -6 4 -14 2 Z" />
          <path d="M-3 -1 L-10 -14 L-1 -9 L2 -15 L4 -2 Z" />
          <path d="M-14 2 L-20 6 L-15 3 Z" />
        </g>
      )}
      {m.sparkle && (
        <g fill={m.colours.gold}>
          {[
            [m.landmark.x - 26, m.landmark.y - 30, 3],
            [m.landmark.x + 30, m.landmark.y - 22, 2.4],
            [m.landmark.x + 6, m.landmark.y - 44, 2],
          ].map(([x, y, r], i) => (
            <path key={i} d={`M${x} ${y! - r! * 2} L${x! + r! * 0.5} ${y! - r! * 0.5} L${x! + r! * 2} ${y} L${x! + r! * 0.5} ${y! + r! * 0.5} L${x} ${y! + r! * 2} L${x! - r! * 0.5} ${y! + r! * 0.5} L${x! - r! * 2} ${y} L${x! - r! * 0.5} ${y! - r! * 0.5} Z`} />
          ))}
        </g>
      )}
      <Weather m={m} />
      {m.tint.opacity > 0 && <rect width={ART_W} height={ART_H} fill={m.tint.colour} opacity={m.tint.opacity} />}
      {m.moon && (
        <g>
          {m.stars.map(([x, y, r], i) => (
            <circle key={i} cx={x} cy={y} r={r} fill="#FFFFFF" opacity={0.55 + (i % 3) * 0.15} />
          ))}
          <circle cx={m.moon.x} cy={m.moon.y} r={m.moon.r} fill={m.moon.colour} />
          <circle cx={m.moon.x + 4} cy={m.moon.y - 2} r={m.moon.r * 0.85} fill={m.sky.top} opacity="0.9" />
        </g>
      )}
    </svg>
  );
});

function Tree({ t, kind, leaf, trunk }: { t: ArtTree; kind: TreeKind; leaf: string; trunk: string }) {
  const tr = `translate(${t.x} ${t.y}) scale(${t.s})`;
  if (kind === "palm")
    return (
      <g transform={tr}>
        <path d="M0 0 Q2 -9 1 -18" stroke={trunk} strokeWidth="2" fill="none" />
        <path d="M1 -18 Q-7 -20 -11 -14 Q-6 -17 1 -17 Q8 -21 12 -15 Q6 -17 1 -18 Q-2 -25 -7 -26 Q0 -23 1 -18 Q5 -25 9 -25 Q4 -22 1 -18Z" fill={leaf} />
      </g>
    );
  if (kind === "crystal")
    return (
      <g transform={tr}>
        <path d="M0 0 L-4 -8 L0 -20 L4 -8 Z" fill={leaf} />
        <path d="M0 0 L0 -20 L4 -8 Z" fill="#FFFFFF" opacity="0.35" />
      </g>
    );
  if (kind === "kelp")
    return (
      <g transform={tr}>
        <path d="M0 0 Q-4 -6 0 -11 Q4 -16 0 -22" stroke={leaf} strokeWidth="2.4" fill="none" strokeLinecap="round" />
      </g>
    );
  return (
    <g transform={tr}>
      <rect x="-1" y="-3" width="2" height="3" fill={trunk} />
      <path d="M-7 -3 L0 -14 L7 -3 Z" fill={leaf} />
      <path d="M-5.5 -9 L0 -19 L5.5 -9 Z" fill={leaf} />
      <path d="M0 -19 L5.5 -9 L7 -3 L0 -3 Z" fill="#000000" opacity="0.12" />
      {kind === "snowPine" && <path d="M-2.4 -14.5 L0 -19 L2.4 -14.5 Z M-3 -7 L0 -12 L3 -7 Z" fill="#FFFFFF" />}
    </g>
  );
}

function Landmark({ m }: { m: CoverArtModel }): ReactElement | null {
  const c = m.colours;
  switch (m.landmark.motif) {
    case "castle":
      return (
        <g>
          <rect x="-24" y="-30" width="48" height="30" fill={c.stone} />
          <rect x="0" y="-30" width="24" height="30" fill={c.stoneShade} opacity="0.55" />
          {[-24, -14, -4, 6, 16].map((x) => (
            <rect key={x} x={x} y="-35" width="5" height="5" fill={c.stone} />
          ))}
          <rect x="-36" y="-46" width="14" height="46" fill={c.stone} />
          <rect x="22" y="-46" width="14" height="46" fill={c.stoneShade} />
          <path d="M-39 -46 L-29 -62 L-19 -46 Z" fill={c.roof} />
          <path d="M19 -46 L29 -62 L39 -46 Z" fill={c.roof} />
          <path d="M29 -62 L29 -74" stroke={c.woodDark} strokeWidth="1.2" />
          <path d="M29 -74 L39 -71 L29 -68 Z" fill={c.flag} />
          <path d="M-7 0 L-7 -11 Q0 -18 7 -11 L7 0 Z" fill={c.woodDark} />
          <rect x="-31" y="-36" width="4" height="6" rx="2" fill={c.window} />
          <rect x="27" y="-36" width="4" height="6" rx="2" fill={c.window} />
        </g>
      );
    case "tower":
      return (
        <g>
          <rect x="-9" y="-56" width="18" height="56" fill={c.stone} />
          <rect x="0" y="-56" width="9" height="56" fill={c.stoneShade} opacity="0.6" />
          <path d="M-12 -56 L0 -76 L12 -56 Z" fill={c.roof} />
          <rect x="-2.5" y="-46" width="5" height="8" rx="2.5" fill={c.window} />
          <rect x="-2.5" y="-28" width="5" height="8" rx="2.5" fill={c.window} />
        </g>
      );
    case "village":
      return (
        <g>
          {[
            [-30, 0.85, c.roofAlt],
            [0, 1.1, c.roof],
            [28, 0.8, c.roof],
          ].map(([x, s, roof]) => (
            <g key={x as number} transform={`translate(${x} ${Math.abs(x as number) * 0.12}) scale(${s})`}>
              <rect x="-10" y="-14" width="20" height="14" fill={c.stone} />
              <rect x="0" y="-14" width="10" height="14" fill={c.stoneShade} opacity="0.5" />
              <path d="M-13 -14 L0 -26 L13 -14 Z" fill={roof as string} />
              <rect x="-6" y="-9" width="4" height="4" fill={c.window} />
              <rect x="2" y="-8" width="4" height="8" fill={c.woodDark} />
            </g>
          ))}
        </g>
      );
    case "ship":
      return (
        <g>
          <path d="M-26 -8 L26 -8 L18 4 L-20 4 Z" fill={c.woodDark} />
          <path d="M-26 -8 L26 -8 L24 -5 L-24 -5 Z" fill={c.wood} />
          <path d="M0 -8 L0 -46" stroke={c.woodDark} strokeWidth="2" />
          <path d="M2 -44 Q20 -30 2 -14 Z" fill="#FFF6E9" />
          <path d="M-2 -40 Q-16 -28 -2 -16 Z" fill="#F2E6D4" />
          <path d="M0 -46 L10 -43 L0 -40 Z" fill={c.flag} />
        </g>
      );
    case "rocket":
      return (
        <g>
          <rect x="-16" y="-3" width="32" height="3" fill={c.metal} />
          <path d="M-8 -6 L-8 -40 Q0 -58 8 -40 L8 -6 Z" fill={c.stone} />
          <path d="M0 -55 Q8 -46 8 -40 L8 -6 L0 -6 Z" fill={c.stoneShade} opacity="0.6" />
          <path d="M-8 -16 L-15 -4 L-8 -8 Z M8 -16 L15 -4 L8 -8 Z" fill={c.roof} />
          <circle cx="0" cy="-32" r="4" fill={c.roofAlt} stroke={c.metal} strokeWidth="1.2" />
        </g>
      );
    case "farm":
      return (
        <g>
          {[0, 1, 2, 3].map((i) => (
            <path key={i} d={`M${14 + i * 3} ${-1 - i * 3} L${46 + i * 3} ${-1 - i * 3} L${44 + i * 3} ${-3 - i * 3} L${12 + i * 3} ${-3 - i * 3} Z`} fill={i % 2 ? "#E8C25A" : "#8EBF4A"} />
          ))}
          <rect x="-20" y="-20" width="26" height="20" fill="#C8463A" />
          <path d="M-23 -20 L-7 -32 L9 -20 Z" fill={c.woodDark} />
          <path d="M-12 0 L-12 -10 L-2 -10 L-2 0 Z M-12 -10 L-2 0 M-2 -10 L-12 0" stroke="#FFF6E9" strokeWidth="1.2" fill="none" />
        </g>
      );
    case "race":
      return (
        <g>
          <path d="M-60 6 Q-20 -10 0 -2 T60 -6" stroke="#5E5670" strokeWidth="7" fill="none" strokeLinecap="round" />
          <path d="M-60 6 Q-20 -10 0 -2 T60 -6" stroke="#FFF6E9" strokeWidth="1" strokeDasharray="4 4" fill="none" />
          <path d="M0 -2 L0 -40" stroke={c.woodDark} strokeWidth="1.6" />
          {[0, 1, 2, 3].map((col) =>
            [0, 1, 2].map((row) => <rect key={`${col}-${row}`} x={col * 4} y={-40 + row * 4} width="4" height="4" fill={(col + row) % 2 ? "#1E1430" : "#FFFFFF"} />),
          )}
        </g>
      );
    case "treasure":
      return (
        <g>
          <rect x="-12" y="-12" width="24" height="12" fill={c.wood} />
          <path d="M-12 -12 Q0 -22 12 -12 Z" fill={c.woodDark} />
          <rect x="-12" y="-13" width="24" height="2.4" fill={c.gold} />
          <rect x="-2" y="-11" width="4" height="5" fill={c.gold} />
          <circle cx="16" cy="-2" r="2.5" fill={c.gold} />
          <circle cx="20" cy="-1" r="2" fill={c.gold} />
        </g>
      );
    case "forest":
    case "none":
      return null;
  }
}

function Weather({ m }: { m: CoverArtModel }) {
  if (m.weather === "rain")
    return (
      <g stroke="#DDE6F8" strokeWidth="1" opacity="0.55" strokeLinecap="round">
        {Array.from({ length: 40 }, (_, i) => {
          const x = (i * 53) % ART_W, y = (i * 37) % ART_H;
          return <path key={i} d={`M${x} ${y} l-3 9`} />;
        })}
      </g>
    );
  if (m.weather === "snow")
    return (
      <g fill="#FFFFFF" opacity="0.85">
        {Array.from({ length: 46 }, (_, i) => (
          <circle key={i} cx={(i * 61) % ART_W} cy={(i * 29) % ART_H} r={0.8 + (i % 3) * 0.5} />
        ))}
      </g>
    );
  if (m.weather === "fog") return <rect y={ART_H * 0.45} width={ART_W} height={ART_H * 0.55} fill="#F4F2FA" opacity="0.38" />;
  return null;
}
