// Screen-space annotations (spec 1.8): TechLabel with a one-bend leader, and a list label.
// Labels are re-anchored every frame to their object's projected point, so they do not scale
// with the camera. They never enter the caption band (y 880-1008).

import React from "react";
import { interpolate } from "remotion";
import { CAPTION_BAND } from "../config/layout";
import { ENTER, LAYOUT, SNAP } from "../motion";
import { C, FONT, LEDGE } from "../theme";
import { clamp01, spr, tw, type Pt } from "./geom";

const TITLE = { fontFamily: FONT.display, fontWeight: 600, fontSize: 28, color: C.cream, lineHeight: 1.1, whiteSpace: "nowrap" as const };
const KICKER = { fontFamily: FONT.display, fontWeight: 600, fontSize: 22, letterSpacing: "0.12em", textTransform: "uppercase" as const, color: C.violet300, lineHeight: 1, whiteSpace: "nowrap" as const };

/** Rough text width so the leader's bend sits just outside the plate. */
const estW = (title: string, kicker?: string, hero = false) => Math.max(title.length * (hero ? 24 : 15.2), (kicker ?? "").length * (hero ? 18.1 : 16.6)) + 42;

export type TechLabelProps = {
  title: string;
  kicker?: string;
  /** Screen points on the object(s); the first gets the elbow, extras get straight leaders. */
  anchors: Pt[];
  /** Plate centre, screen px. */
  plate: Pt;
  frame: number;
  inAt: number;
  outAt: number;
  kickerColor?: string;
  dot?: string;
  /** Bend side: leader leaves the plate horizontally towards this side. Auto by default. */
  side?: 1 | -1;
  /** Hero size (title 44 px, kicker 24 px) for the one idea a beat is about. */
  hero?: boolean;
};

export const TechLabel: React.FC<TechLabelProps> = ({ title, kicker, anchors, plate, frame, inAt, outAt, kickerColor, dot = C.gold, side, hero = false }) => {
  if (frame < inAt || frame > outAt + 12) return null;
  const draw = tw(frame, inAt, inAt + 8) * (1 - tw(frame, outAt + 4, outAt + 10));
  const st = spr(frame, inAt + 5, ENTER);
  const out = tw(frame, outAt, outAt + 8);
  const fade = clamp01((frame - inAt - 5 + 1) / 4) * (1 - out);
  const w = estW(title, kicker, hero);
  const h = hero ? (kicker ? 114 : 76) : kicker ? 84 : 56;
  // keep the plate out of the caption band
  const py = Math.min(plate[1], CAPTION_BAND.top - 18 - h / 2);
  const pc: Pt = [plate[0], py];
  const leaders = anchors.map((a, i) => {
    const s = side ?? (a[0] < pc[0] ? -1 : 1);
    const bend: Pt = i === 0 ? [pc[0] + s * (w / 2 + 26), pc[1]] : [pc[0] + s * (w / 2 + 26), pc[1] + (i % 2 ? 1 : -1) * 0];
    const segs: Pt[] = [a, bend, pc];
    const l1 = Math.hypot(bend[0] - a[0], bend[1] - a[1]);
    const l2 = Math.hypot(pc[0] - bend[0], pc[1] - bend[1]);
    return { segs, total: l1 + l2 };
  });
  return (
    <>
      <svg style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }} width={1920} height={1080}>
        {leaders.map((l, i) => (
          <g key={i}>
            <path
              d={`M ${l.segs.map((p) => p.join(" ")).join(" L ")}`}
              fill="none"
              stroke={C.cream}
              strokeOpacity={0.6}
              strokeWidth={3}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={`${l.total * draw} ${l.total + 10}`}
            />
            {draw > 0 ? <circle cx={l.segs[0][0]} cy={l.segs[0][1]} r={5 + 3} fill={C.dusk950} /> : null}
            {draw > 0 ? <circle cx={l.segs[0][0]} cy={l.segs[0][1]} r={5 * Math.min(1, draw * 2)} fill={dot} /> : null}
          </g>
        ))}
      </svg>
      {frame >= inAt + 5 && out < 1 ? (
        <div
          style={{
            position: "absolute",
            left: pc[0],
            top: pc[1],
            translate: `-50% calc(-50% + ${interpolate(st, [0, 1], [16, 0]) + out * 12}px)`,
            scale: String(interpolate(st, [0, 1], [0.6, 1])),
            rotate: `${interpolate(st, [0, 1], [-4, 0])}deg`,
            opacity: fade,
            background: C.dusk900,
            border: `3px solid ${C.plateOutline}`,
            borderRadius: 12,
            boxShadow: `0 5px 0 ${C.dusk950}`,
            padding: "10px 18px",
            display: "flex",
            flexDirection: "column",
            gap: 8,
            alignItems: "flex-start",
          }}
        >
          {kicker ? <div style={{ ...KICKER, color: kickerColor ?? C.violet300, ...(hero ? { fontSize: 24 } : null) }}>{kicker}</div> : null}
          <div style={{ ...TITLE, ...(hero ? { fontSize: 44 } : null) }}>{title}</div>
        </div>
      ) : null}
    </>
  );
};

/** A plate whose rows arrive one by one ("Next agent / Next session / Next player"). */
export const ListLabel: React.FC<{ kicker: string; rows: { text: string; at: number }[]; plate: Pt; frame: number; inAt: number; outAt: number; anchor?: Pt }> = ({
  kicker,
  rows,
  plate,
  frame,
  inAt,
  outAt,
  anchor,
}) => {
  if (frame < inAt || frame > outAt + 10) return null;
  const st = spr(frame, inAt, ENTER);
  const out = tw(frame, outAt, outAt + 8);
  const fade = clamp01((frame - inAt + 1) / 4) * (1 - out);
  const draw = anchor ? tw(frame, inAt, inAt + 8) * (1 - tw(frame, outAt + 2, outAt + 8)) : 0;
  return (
    <>
      {anchor ? (
        <svg style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }} width={1920} height={1080}>
          <path
            d={`M ${anchor[0]} ${anchor[1]} L ${plate[0] + 150} ${anchor[1]}`}
            fill="none"
            stroke={C.cream}
            strokeOpacity={0.6}
            strokeWidth={3}
            strokeLinecap="round"
            strokeDasharray={`${Math.abs(anchor[0] - plate[0] - 150) * draw} 4000`}
          />
          {draw > 0 ? <circle cx={anchor[0]} cy={anchor[1]} r={8} fill={C.dusk950} /> : null}
          {draw > 0 ? <circle cx={anchor[0]} cy={anchor[1]} r={5} fill={C.gold} /> : null}
        </svg>
      ) : null}
      <div
        style={{
          position: "absolute",
          left: plate[0],
          top: plate[1],
          translate: `0 calc(-50% + ${interpolate(st, [0, 1], [16, 0]) + out * 12}px)`,
          scale: String(interpolate(st, [0, 1], [0.6, 1])),
          rotate: `${interpolate(st, [0, 1], [-4, 0])}deg`,
          transformOrigin: "100% 50%",
          opacity: fade,
          background: C.dusk900,
          border: `3px solid ${C.plateOutline}`,
          borderRadius: 12,
          boxShadow: `0 5px 0 ${C.dusk950}`,
          padding: "12px 20px 14px",
          minWidth: 300,
        }}
      >
        <div style={{ ...KICKER, marginBottom: 6 }}>{kicker}</div>
        {rows.map((r) => {
          if (frame < r.at) return null;
          const e = spr(frame, r.at, LAYOUT, 10);
          const pop = spr(frame, r.at, SNAP);
          return (
            <div key={r.text} style={{ height: 40 * e, overflow: "hidden", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 12, height: 12, rotate: "45deg", borderRadius: 3, background: C.gold, scale: String(pop), flex: "none" }} />
              <div style={{ ...TITLE, translate: `0 ${(1 - e) * 10}px` }}>{r.text}</div>
            </div>
          );
        })}
      </div>
    </>
  );
};

/** Scene kicker pill (base spec 3.7), top-left, -1.5deg. */
export const InfraKicker: React.FC<{ text: string; frame: number; inAt: number; outAt: number; accent?: string }> = ({ text, frame, inAt, outAt, accent = C.violet }) => {
  if (frame < inAt || frame > outAt + 10) return null;
  const st = spr(frame, inAt, ENTER);
  const out = tw(frame, outAt, outAt + 8);
  return (
    <div
      style={{
        position: "absolute",
        left: 96,
        top: 64,
        height: 44,
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "0 20px",
        borderRadius: 999,
        background: C.dusk900,
        border: `3px solid ${C.plateOutline}`,
        boxShadow: LEDGE,
        transformOrigin: "0 50%",
        rotate: `${interpolate(st, [0, 1], [-4, 0]) - 1.5}deg`,
        scale: String(interpolate(st, [0, 1], [0.6, 1])),
        translate: `0 ${interpolate(st, [0, 1], [16, 0]) + out * 12}px`,
        opacity: clamp01((frame - inAt + 1) / 4) * (1 - out),
      }}
    >
      <div style={{ width: 12, height: 12, borderRadius: 3, background: accent }} />
      <div style={{ ...KICKER, color: C.cream }}>{text}</div>
    </div>
  );
};
