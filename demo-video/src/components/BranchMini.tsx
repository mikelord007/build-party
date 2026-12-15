import React from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";
import { LABELS } from "../config/timeline";
import { type Box } from "../config/layout";
import { ramp, SNAP, sp, stickerStyle } from "../motion";
import { C, FONT, LEDGE, TYPE } from "../theme";

/**
 * The checkpoint/branch line diagram over the split stage (3.5, simplified): a cream trunk, the
 * gold checkpoint diamond, the original continuing coral into the left pane, the fork peeling off
 * teal into the right pane. Continues the visual of the animated branch sequence.
 */
export const BranchMini: React.FC<{ at: number; left: Box; right: Box; labelOutAt?: number; scale?: number; opacity?: number }> = ({
  at,
  left,
  right,
  labelOutAt = 1e9,
  scale = 1,
  opacity = 1,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const node = { x: 960, y: 150 };
  const trunk = ramp(frame, at, at + 16);
  const pop = sp(frame, fps, SNAP, at + 12);
  const coral = ramp(frame, at + 16, at + 30);
  const teal = ramp(frame, at + 20, at + 38);
  const lt = { x: left.x + left.w / 2, y: left.y - 26 };
  const rt = { x: right.x + right.w / 2, y: right.y - 26 };
  const path = (to: { x: number; y: number }) => `M ${node.x} ${node.y} C ${node.x + (to.x - node.x) * 0.55} ${node.y}, ${to.x} ${node.y}, ${to.x} ${to.y}`;
  const st = stickerStyle(frame, fps, at + 18, labelOutAt);
  const flow = -frame;
  return (
    <div style={{ position: "absolute", inset: 0, opacity, scale: String(scale), transformOrigin: "960px 150px", pointerEvents: "none" }}>
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
        <line x1={240} y1={node.y} x2={240 + (node.x - 240) * trunk} y2={node.y} stroke={C.cream} strokeWidth={6} strokeLinecap="round" />
        {[400, 560, 720].map((x) => (x < 240 + (node.x - 240) * trunk ? <circle key={x} cx={x} cy={node.y} r={10} fill={C.cream} /> : null))}
        <path d={path(lt)} pathLength={1} stroke={C.coral} strokeWidth={6} fill="none" strokeLinecap="round" strokeDasharray="1 1" strokeDashoffset={1 - coral} />
        <path d={path(rt)} pathLength={1} stroke={C.teal} strokeWidth={6} fill="none" strokeLinecap="round" strokeDasharray="1 1" strokeDashoffset={1 - teal} />
        {teal >= 1 ? <path d={path(rt)} stroke={C.teal300} strokeWidth={6} fill="none" strokeLinecap="round" strokeDasharray="2 18" strokeDashoffset={flow} opacity={0.8} /> : null}
        {coral >= 1 ? <path d={path(lt)} stroke={C.coral300} strokeWidth={6} fill="none" strokeLinecap="round" strokeDasharray="2 18" strokeDashoffset={flow} opacity={0.8} /> : null}
        <g transform={`translate(${node.x} ${node.y + 4}) rotate(45) scale(${pop})`}>
          <rect x={-18} y={-18} width={36} height={36} rx={4} fill={C.dusk950} />
        </g>
        <g transform={`translate(${node.x} ${node.y}) rotate(45) scale(${pop})`}>
          <rect x={-18} y={-18} width={36} height={36} rx={4} fill={C.gold} stroke={C.ink} strokeWidth={3} />
        </g>
      </svg>
      <div style={{ position: "absolute", right: 1920 - node.x - 24, top: node.y - 92 }}>
        <div
          style={{
            ...st,
            transformOrigin: "0 50%",
            background: C.dusk900,
            border: `3px solid ${C.plateOutline}`,
            boxShadow: LEDGE,
            borderRadius: 16,
            padding: "8px 18px",
            display: st.display ?? "flex",
            alignItems: "baseline",
            gap: 14,
          }}
        >
          <span style={{ ...TYPE.label, fontSize: 26, color: C.cream }}>Archil checkpoint</span>
          <span style={{ fontFamily: FONT.mono, fontSize: 22, color: C.gold }}>{LABELS.checkpointName}</span>
        </div>
      </div>
    </div>
  );
};
