// Shared pieces for the Scene 5 / Scene 7 Y-stack: the stage, footage windows that open on a
// tray and morph into the split panes, and the world tabs.

import React from "react";
import { Freeze, interpolate } from "remotion";
import type { ShotId } from "../config/media";
import { type Box } from "../config/layout";
import { C, LEDGE, PANE_SHADOW, TYPE } from "../theme";
import { Footage } from "../components/Footage";
import { clamp01, lerp, spr, type Pt } from "./geom";
import { ENTER } from "../motion";

/** A tray's water ellipse that opens into footage and morphs into a pane. */
export const TrayWindow: React.FC<{
  shot: ShotId;
  /** Projected water centre and radius (screen px). */
  c: Pt;
  rx: number;
  open: number; // 0..1 ellipse scale
  morph: number; // 0..1 towards the pane rect
  to: Box;
  accent: string;
}> = ({ shot, c, rx, open, morph, to, accent }) => {
  if (open <= 0.001) return null;
  const ry = rx / 2;
  const from: Box = { x: c[0] - rx * open, y: c[1] - ry * open, w: 2 * rx * open, h: 2 * ry * open };
  const b: Box = { x: lerp(from.x, to.x, morph), y: lerp(from.y, to.y, morph), w: lerp(from.w, to.w, morph), h: lerp(from.h, to.h, morph) };
  const radius = morph < 0.001 ? "50%" : `${lerp(Math.min(b.w, b.h) / 2, 24, clamp01(morph * 1.3))}px`;
  return (
    <div style={{ position: "absolute", left: b.x, top: b.y, width: b.w, height: b.h, borderRadius: radius, overflow: "hidden", boxShadow: morph > 0.5 ? PANE_SHADOW : undefined }}>
      <div style={{ position: "absolute", left: (b.w - to.w) / 2, top: (b.h - to.h) / 2, width: to.w, height: to.h, scale: String(Math.max(b.w / to.w, b.h / to.h)) }}>
        <Freeze frame={0}>
          <Footage shot={shot} width={to.w} height={to.h} radius={0} speedBadge={false} camera={false} />
        </Freeze>
      </div>
      <div style={{ position: "absolute", inset: 0, borderRadius: radius, border: `${4 * morph}px solid ${accent}` }} />
    </div>
  );
};

/** World tab (base 3.4 pane-tab style), centred on a screen point. */
export const WorldTab: React.FC<{ text: string; fill: string; at: Pt; frame: number; inAt: number }> = ({ text, fill, at, frame, inAt }) => {
  if (frame < inAt) return null;
  const s = spr(frame, inAt, ENTER);
  return (
    <div
      style={{
        position: "absolute",
        left: at[0],
        top: at[1],
        translate: "-50% -50%",
        scale: String(interpolate(s, [0, 1], [0.6, 1])),
        rotate: `${interpolate(s, [0, 1], [-4, 0])}deg`,
        opacity: clamp01((frame - inAt + 1) / 4),
        height: 52,
        display: "flex",
        alignItems: "center",
        padding: "0 22px",
        borderRadius: 16,
        background: fill,
        border: `3px solid ${C.ink}`,
        boxShadow: LEDGE,
        ...TYPE.label,
        color: C.ink,
        whiteSpace: "nowrap",
      }}
    >
      {text}
    </div>
  );
};
