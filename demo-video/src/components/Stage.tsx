import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { ShotId } from "../config/media";
import { type Box, PANE_BORDER } from "../config/layout";
import { LAYOUT, ramp, SNAP, sp, stickerStyle } from "../motion";
import { C, FONT, LEDGE, LEDGE_LG, PANE_SHADOW, TYPE } from "../theme";
import { Footage } from "./Footage";

/** Flat dusk stage behind split screens. */
export const StageBg: React.FC = () => <AbsoluteFill style={{ background: C.dusk900 }} />;

/**
 * A footage pane at an (animated) box. `chrome` 0..1 fades in border/radius (0 = plain
 * full-frame footage, 1 = pane). The Footage inside starts at frame 0 of the enclosing Sequence.
 */
export const Pane: React.FC<{
  shot: ShotId;
  box: Box;
  accent: string;
  chrome: number;
  emphasisScale?: number;
  children?: React.ReactNode;
  footageChildren?: React.ReactNode;
}> = ({ shot, box, accent, chrome, emphasisScale = 1, children, footageChildren }) => {
  const radius = 24 * chrome;
  return (
    <div style={{ position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h, scale: String(emphasisScale) }}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          borderRadius: radius,
          boxShadow: chrome > 0.01 ? PANE_SHADOW : undefined,
          overflow: "hidden",
        }}
      >
        <Footage shot={shot} width={Math.round(box.w)} height={Math.round(box.h)} radius={radius} speedBadge={false}>
          {footageChildren}
        </Footage>
      </div>
      {chrome > 0.01 ? (
        <div style={{ position: "absolute", inset: 0, borderRadius: radius, border: `${PANE_BORDER}px solid ${accent}`, opacity: chrome, pointerEvents: "none" }} />
      ) : null}
      {children}
    </div>
  );
};

/** Coloured tab sitting on a pane's top edge, with an optional sub-line under the pane. */
export const PaneTab: React.FC<{ text: string; fill: string; inAt: number; outAt?: number; sub?: string; align?: "left" | "center" }> = ({
  text,
  fill,
  inAt,
  outAt = 1e9,
  sub,
  align = "center",
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const st = stickerStyle(frame, fps, inAt, outAt, SNAP);
  return (
    <div style={{ position: "absolute", top: -26, left: 0, right: 0, display: "flex", justifyContent: align === "center" ? "center" : "flex-start", paddingLeft: align === "left" ? 24 : 0 }}>
      <div style={{ ...st, transformOrigin: "50% 100%", display: st.display ?? "flex", flexDirection: "column", alignItems: "center" }}>
        <div
          style={{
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
        {sub ? <div style={{ fontFamily: FONT.text, fontWeight: 600, fontSize: 22, color: C.cream, marginTop: 8, opacity: 0.9, textShadow: "0 2px 0 rgba(20,12,34,0.6)" }}>{sub}</div> : null}
      </div>
    </div>
  );
};

/** LAYOUT spring progress 0..1 starting at `at`. */
export const useLayout = (at: number, frames = 24) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return sp(frame, fps, LAYOUT, at, frames);
};

// ---------------------------------------------------------------- Block wipe (2.5)
/** Coral then teal stepped blocks crossing left to right. `at` = first frame, 14 frames total. Reveal happens at the midpoint. */
export const BlockWipe: React.FC<{ at: number; frames?: number }> = ({ at, frames = 14 }) => {
  const frame = useCurrentFrame();
  const f = frame - at;
  if (f < 0 || f > frames + 6) return null;
  const block = (delay: number, color: string) => {
    const p = interpolate(f - delay, [0, frames - 5], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: (t) => t * t * (3 - 2 * t) });
    const x = interpolate(p, [0, 1], [-2700, 1920 + 400]);
    // Stepped leading edge: three 360px steps.
    const poly = `0,0 2400,0 2400,360 2460,360 2460,720 2520,720 2520,1080 0,1080`;
    return (
      <svg key={color} width={2560} height={1080} style={{ position: "absolute", left: x, top: 0 }}>
        <polygon points={poly} fill={color} />
      </svg>
    );
  };
  return (
    <AbsoluteFill style={{ pointerEvents: "none", zIndex: 80 }}>
      {block(0, C.coral)}
      {block(5, C.teal)}
    </AbsoluteFill>
  );
};

// ---------------------------------------------------------------- Preview strip (3.13)
export const PreviewStrip: React.FC<{ missing: number }> = ({ missing }) =>
  missing > 0 ? (
    <div
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        height: 40,
        background: C.coral,
        color: C.ink,
        fontFamily: FONT.mono,
        fontWeight: 500,
        fontSize: 22,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 100,
      }}
    >
      PREVIEW RENDER: {missing} {missing === 1 ? "clip" : "clips"} missing
    </div>
  ) : null;

// ---------------------------------------------------------------- Dusk scrim
export const Scrim: React.FC<{ at: number; to: number; frames?: number; outAt?: number }> = ({ at, to, frames = 8, outAt }) => {
  const frame = useCurrentFrame();
  const o = ramp(frame, at, at + frames) * (outAt !== undefined ? 1 - ramp(frame, outAt, outAt + 8) : 1);
  return <AbsoluteFill style={{ background: C.dusk950, opacity: o * to }} />;
};

// ---------------------------------------------------------------- Object transfer token (3.6)
export const TransferToken: React.FC<{
  launchAt: number;
  landAt: number;
  from: { x: number; y: number };
  to: { x: number; y: number };
  apexY: number;
  label?: string;
}> = ({ launchAt, landAt, from, to, apexY, label }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const flight = Math.min(40, Math.max(14, landAt - launchAt));
  const start = landAt - flight;
  if (frame < launchAt || frame > landAt + 12) return null;
  const hovering = frame < start;
  const t = hovering ? 0 : ramp(frame, start, landAt, (x) => x * x * (3 - 2 * x));
  const ctrl = { x: (from.x + to.x) / 2, y: apexY };
  const q = (a: number, b: number, c: number, s: number) => (1 - s) * (1 - s) * a + 2 * (1 - s) * s * b + s * s * c;
  const pos = { x: q(from.x, ctrl.x, to.x, t), y: q(from.y, ctrl.y, to.y, t) + (hovering ? Math.sin(frame / 4) * 3 : 0) };
  const landed = frame >= landAt;
  const ring = ramp(frame, landAt, landAt + 10);
  const trailFrom = Math.max(0, t - 0.35);
  const pts: string[] = [];
  for (let i = 0; i <= 20; i++) {
    const s = trailFrom + ((t - trailFrom) * i) / 20;
    pts.push(`${q(from.x, ctrl.x, to.x, s)},${q(from.y, ctrl.y, to.y, s)}`);
  }
  const tokenScale = landed ? Math.max(0, 1 - (frame - landAt) / 4) : sp(frame, fps, SNAP, launchAt);
  const labelSt = stickerStyle(frame, fps, start + Math.round(flight * 0.25), start + Math.round(flight * 0.75));
  return (
    <AbsoluteFill style={{ pointerEvents: "none", zIndex: 40 }}>
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
        {!landed && t > 0 ? <polyline points={pts.join(" ")} fill="none" stroke={C.gold} strokeWidth={6} strokeDasharray="4 16" strokeLinecap="round" /> : null}
        {landed ? <circle cx={to.x} cy={to.y} r={ring * 60} fill="none" stroke={C.gold} strokeWidth={4} opacity={1 - ring} /> : null}
        <g transform={`translate(${pos.x} ${pos.y}) rotate(45) scale(${tokenScale})`}>
          <rect x={-14} y={-14} width={28} height={28} fill={C.gold} stroke={C.ink} strokeWidth={3} rx={3} />
        </g>
      </svg>
      {label ? (
        <div style={{ position: "absolute", left: ctrl.x, top: apexY - 20, translate: "-50% -100%" }}>
          <div style={{ ...labelSt, background: C.dusk900, border: `3px solid ${C.plateOutline}`, boxShadow: LEDGE, borderRadius: 16, padding: "10px 20px", ...TYPE.label, color: C.cream, whiteSpace: "nowrap" }}>
            {label}
          </div>
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

export const PaperCard: React.CSSProperties = { background: C.cream, border: `3px solid ${C.ink}`, borderRadius: 24, boxShadow: LEDGE_LG };
