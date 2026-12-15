import React from "react";
import { interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { SNAP, sp } from "../motion";
import { C, FONT, LEDGE } from "../theme";

/** "8x sped up" pill. The number is the real playbackRate from config. */
export const SpeedBadge: React.FC<{ rate: number; compact?: boolean; style?: React.CSSProperties }> = ({ rate, compact, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = sp(frame, fps, SNAP);
  const nudge = frame % 15 < 4 ? 4 : 0;
  const label = rate >= 1.95 ? `${Math.round(rate)}x` : `${rate.toFixed(1)}x`;
  const k = compact ? 0.8 : 1;
  return (
    <div
      style={{
        position: "absolute",
        right: compact ? 24 : 96,
        top: compact ? 24 : 64,
        height: 48 * k,
        display: "flex",
        alignItems: "center",
        gap: 10 * k,
        padding: `0 ${18 * k}px`,
        background: C.gold,
        color: C.ink,
        border: `3px solid ${C.ink}`,
        borderRadius: 999,
        boxShadow: LEDGE,
        scale: String(interpolate(pop, [0, 1], [0.6, 1])),
        opacity: Math.min(1, frame / 4),
        transformOrigin: "100% 0%",
        zIndex: 5,
        ...style,
      }}
    >
      <svg width={30 * k} height={16 * k} viewBox="0 0 30 16" style={{ translate: `${nudge}px 0px` }}>
        <polygon points="0,0 14,8 0,16" fill={C.ink} />
        <polygon points="14,0 28,8 14,16" fill={C.ink} />
      </svg>
      <span style={{ fontFamily: FONT.mono, fontWeight: 500, fontSize: 22 * k }}>{label}</span>
      <span style={{ fontFamily: FONT.text, fontWeight: 600, fontSize: 22 * k }}>sped up</span>
    </div>
  );
};
