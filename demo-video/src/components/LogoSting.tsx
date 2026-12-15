import React from "react";
import { interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { EMPHASIS, LAYOUT, ramp, SNAP, sp } from "../motion";

// The real Build Party logo (public/brand/logo-dark.svg), inlined unmodified so its groups can
// be animated. Brand rules: no recolouring, rotation or effects; pieces end snapped together.

const POLY = { strokeLinejoin: "round" as const };

const LETTERS: Array<{ id: string; tx: number; d: string }> = [
  { id: "w1-1-B", tx: 0, d: "M0 0V60M0 0H13a15 15 0 0 1 0 30H0M0 30H16a15 15 0 0 1 0 30H0" },
  { id: "w1-2-u", tx: 50.5, d: "M0 20V45a15 15 0 0 0 30 0V20M30 20V60" },
  { id: "w1-3-i", tx: 101, d: "M0 22V60" },
  { id: "w1-4-l", tx: 121.5, d: "M0 0V51a9 9 0 0 0 9 9" },
  { id: "w1-5-d", tx: 150, d: "M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0M34 0V60" },
  { id: "w2-1-P", tx: 221, d: "M0 60V0H13a17 17 0 0 1 0 34H0" },
  { id: "w2-2-a", tx: 268.5, d: "M34 40a17 20 0 1 0-34 0a17 20 0 1 0 34 0M34 20V60" },
  { id: "w2-3-r", tx: 322, d: "M0 20V60M0 37a17 17 0 0 1 17-17" },
  { id: "w2-4-t", tx: 353.5, d: "M9 5V49a11 11 0 0 0 11 11h2M0 20H21" },
  { id: "w2-5-y", tx: 393, d: "M0 20V43a15 15 0 0 0 30 0V20M30 20V64a14 14 0 0 1-14 14H9" },
];

/** Logo sting (3.10). `at` = first frame of the 36-frame animation. Height in px (width = 4x). */
export const LogoSting: React.FC<{ at: number; height: number; style?: React.CSSProperties }> = ({ at, height, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const f = frame - at;
  if (f < 0) return null;
  const rock = sp(frame, fps, LAYOUT, at, 8);
  const pieces = sp(frame, fps, SNAP, at + 4);
  const squash = f >= 12 ? 1 - 0.06 * (1 - sp(frame, fps, EMPHASIS, at + 12)) : 1;
  const pole = ramp(frame, at + 14, at + 19);
  const flag = sp(frame, fps, SNAP, at + 17);
  const flutter = interpolate(flag, [0, 1], [6, 0]);
  const dotIn = sp(frame, fps, SNAP, at + 34);
  return (
    <svg viewBox="0 0 384 96" width={height * 4} height={height} style={{ overflow: "visible", ...style }}>
      <g style={{ transformOrigin: "48px 94px", transformBox: "view-box", scale: `1 ${squash}` }}>
        <g style={{ opacity: rock, translate: `0px ${(1 - rock) * 40}px` }}>
          <polygon points="48,81 39,94 63,88.15" fill="#4D3497" stroke="#4D3497" strokeWidth={1} {...POLY} />
          <polygon points="13.56,63.78 48,81 39,94" fill="#8263D9" stroke="#8263D9" strokeWidth={1} {...POLY} />
          <polygon points="48,81 82.44,63.78 63,88.15" fill="#6A4CC2" stroke="#6A4CC2" strokeWidth={1} {...POLY} />
        </g>
        <g style={{ opacity: Math.min(1, pieces * 3), translate: `${(1 - pieces) * 48}px ${(1 - pieces) * 24}px` }}>
          <polygon points="89,47.5 64.19,59.9 64.19,69.9 89,57.5" fill="#0A7269" stroke="#0A7269" strokeWidth={1.6} {...POLY} />
          <polygon points="48,27 89,47.5 64.19,59.9 45.13,50.37 56.61,44.63 34.68,33.66" fill="#16B8A6" stroke="#16B8A6" strokeWidth={1.6} {...POLY} />
        </g>
        <g style={{ opacity: Math.min(1, pieces * 3), translate: `${(1 - pieces) * -48}px ${(1 - pieces) * -24}px` }}>
          <polygon points="7,47.5 48,68 48,78 7,57.5" fill="#E04E2E" stroke="#E04E2E" strokeWidth={1.6} {...POLY} />
          <polygon points="61.33,61.34 48,68 48,78 61.33,71.34" fill="#B93A20" stroke="#B93A20" strokeWidth={1.6} {...POLY} />
          <polygon points="31.81,35.1 50.87,44.63 39.39,50.37 61.33,61.34 48,68 7,47.5" fill="#FF6B4A" stroke="#FF6B4A" strokeWidth={1.6} {...POLY} />
        </g>
        <rect x={53.18} y={9.61 + 27 * (1 - pole)} width={4.4} height={27 * pole} rx={2.2} fill="#FFC24B" />
        <g style={{ transformOrigin: "59px 18px", transformBox: "view-box", scale: String(flag), transform: `skewY(${flutter}deg)` }}>
          <polygon points="59.08,10.11 80.08,18.11 59.08,26.11" fill="#FFC24B" stroke="#FFC24B" strokeWidth={1.6} {...POLY} />
        </g>
      </g>
      <g transform="translate(112 30) scale(0.62)" fill="none" stroke="#FFF6E9" strokeWidth={11} strokeLinecap="round" strokeLinejoin="round">
        {LETTERS.map((l, i) => {
          const p = ramp(frame, at + 16 + i * 2, at + 24 + i * 2);
          return <path key={l.id} transform={`translate(${l.tx} 0)`} d={l.d} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - p} opacity={p > 0 ? 1 : 0} />;
        })}
        <path
          transform="translate(101 0)"
          d="M0 -4.1L7.6 3.5L0 11.1L-7.6 3.5Z"
          fill="#FF6B4A"
          stroke="#FF6B4A"
          strokeWidth={2.4}
          style={{ opacity: f >= 34 ? 1 : 0, translate: `0px ${(1 - dotIn) * -30}px` }}
        />
      </g>
    </svg>
  );
};
