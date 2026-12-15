import React from "react";
import { interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { DUR, EMPHASIS, ENTER, LAYOUT, ramp, SNAP, sp, stickerStyle } from "../motion";
import { C, FONT, LEDGE, LEDGE_LG, PLAYERS, TEXT_SHADOW, TYPE, type PlayerId } from "../theme";

// ---------------------------------------------------------------- shared plate
export const plate = (fill: string = C.dusk900): React.CSSProperties => ({
  background: fill,
  border: `3px solid ${fill === C.dusk900 ? C.plateOutline : C.ink}`,
  boxShadow: LEDGE,
});

// ---------------------------------------------------------------- PlayerChip (3.1)
export type ChipState = "none" | "building" | "added";

export const PlayerChip: React.FC<{
  player: PlayerId;
  inAt: number;
  outAt?: number;
  /** Frames at which the tail switches to "agent building" and to "added". */
  buildingAt?: number;
  addedAt?: number;
  scale?: number;
  style?: React.CSSProperties;
}> = ({ player, inAt, outAt = 1e9, buildingAt, addedAt, scale = 1, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const p = PLAYERS[player];
  const st = stickerStyle(frame, fps, inAt, outAt, SNAP);
  const state: ChipState = addedAt !== undefined && frame >= addedAt ? "added" : buildingAt !== undefined && frame >= buildingAt ? "building" : "none";
  const tailIn = buildingAt !== undefined ? sp(frame, fps, LAYOUT, buildingAt) : 0;
  return (
    <div style={{ position: "absolute", transformOrigin: "0 0", scale: String(scale), ...style }}>
      <div style={{ ...st, display: st.display ?? "flex", alignItems: "stretch", transformOrigin: "0 0", rotate: `${parseFloat(st.rotate) - 1.5}deg` }}>
        <div
          style={{
            height: 60,
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "0 24px 0 10px",
            borderRadius: 999,
            background: p.color,
            color: p.on,
            border: `3px solid ${C.ink}`,
            boxShadow: LEDGE,
            position: "relative",
            zIndex: 2,
          }}
        >
          <div style={{ width: 40, height: 40, borderRadius: 999, background: C.dusk900, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg width={20} height={20} viewBox="0 0 20 20">
              {p.shape === "circle" ? <circle cx={10} cy={10} r={9} fill={p.color} /> : <polygon points="10,1 19,18 1,18" fill={p.color} />}
            </svg>
          </div>
          <span style={{ ...TYPE.label }}>{p.name}</span>
        </div>
        {buildingAt !== undefined && frame >= buildingAt ? (
          <div
            style={{
              marginLeft: -28,
              paddingLeft: 40,
              paddingRight: 22,
              height: 60,
              display: "flex",
              alignItems: "center",
              gap: 10,
              borderRadius: "0 999px 999px 0",
              background: C.dusk900,
              border: `3px solid ${C.plateOutline}`,
              boxShadow: LEDGE,
              color: C.cream,
              fontFamily: FONT.text,
              fontWeight: 600,
              fontSize: 24,
              whiteSpace: "nowrap",
              clipPath: `inset(0 ${(1 - tailIn) * 100}% 0 0)`,
            }}
          >
            {state === "added" ? (
              <>
                <svg width={22} height={22} viewBox="0 0 22 22">
                  <path d="M4 11.5l4.5 4.5L18 6" stroke={C.success} strokeWidth={4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                added
              </>
            ) : (
              <>
                agent building
                <span style={{ display: "flex", gap: 6, marginLeft: 4 }}>
                  {[0, 1, 2].map((i) => (
                    <span key={i} style={{ width: 8, height: 8, borderRadius: 99, background: C.violet300, opacity: 0.3 + 0.7 * (((frame - buildingAt - i * 6) % 18 + 18) % 18 < 9 ? 1 : 0) }} />
                  ))}
                </span>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- PromptHighlight (3.2)
export const PromptHighlight: React.FC<{
  kicker: string;
  text: string;
  /** Word (or phrase) to underline in gold. */
  keyWords: string;
  dot?: string;
  inAt: number;
  outAt: number;
  maxWidth?: number;
  /** Which edge the notch is on, pointing at the real prompt bar. */
  notch?: "bottom" | "top" | "none";
  style?: React.CSSProperties;
}> = ({ kicker, text, keyWords, dot = C.coral, inAt, outAt, maxWidth = 880, notch = "bottom", style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const st = stickerStyle(frame, fps, inAt, outAt, ENTER);
  const words = `“${text}”`.split(" ");
  const keyList = keyWords.split(" ");
  const keyStart = words.findIndex((w, i) => keyList.every((k, j) => (words[i + j] ?? "").replace(/[“”.,]/g, "") === k));
  const lastWordAt = inAt + 6 + words.length * 2;
  const underline = ramp(frame, lastWordAt + 4, lastWordAt + 16);
  return (
    <div style={{ position: "absolute", ...style }}>
      <div style={{ ...st, transformOrigin: notch === "bottom" ? "50% 100%" : "50% 0%" }}>
        <div
          style={{
            position: "relative",
            maxWidth,
            background: C.cream,
            border: `3px solid ${C.ink}`,
            borderRadius: 24,
            boxShadow: LEDGE_LG,
            padding: "24px 36px 28px",
            rotate: "-1.5deg",
            color: C.ink,
          }}
        >
          <div style={{ ...TYPE.kicker, color: C.ink, opacity: 0.7, display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
            <span style={{ width: 14, height: 14, borderRadius: 99, background: dot, opacity: 1 / 0.7 }} />
            {kicker}
          </div>
          <div style={{ ...TYPE.prompt }}>
            {words.map((w, i) => {
              const t = ramp(frame, inAt + 6 + i * 2, inAt + 6 + i * 2 + 6);
              const isKey = keyStart >= 0 && i >= keyStart && i < keyStart + keyList.length;
              return (
                <span key={i} style={{ display: "inline-block", position: "relative", opacity: t, translate: `0px ${(1 - t) * 10}px`, marginRight: "0.28em" }}>
                  {w}
                  {isKey ? (
                    <span
                      style={{
                        position: "absolute",
                        left: 0,
                        bottom: -2,
                        height: 6,
                        borderRadius: 3,
                        background: C.gold,
                        width: `${interpolate(underline, [(i - keyStart) / keyList.length, (i - keyStart + 1) / keyList.length], [0, 100], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}%`,
                      }}
                    />
                  ) : null}
                </span>
              );
            })}
          </div>
          {notch !== "none" ? (
            <svg
              width={40}
              height={28}
              viewBox="0 0 40 28"
              style={{ position: "absolute", left: "50%", marginLeft: -20, ...(notch === "bottom" ? { bottom: -27 } : { top: -27, rotate: "180deg" }) }}
            >
              <polygon points="0,0 40,0 20,26" fill={C.cream} />
              <polyline points="0,1.5 20,26 40,1.5" fill="none" stroke={C.ink} strokeWidth={3} strokeLinejoin="round" />
            </svg>
          ) : null}
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- Kicker (3.7)
export const Kicker: React.FC<{ text: string; inAt: number; outAt: number; accent?: string; style?: React.CSSProperties }> = ({ text, inAt, outAt, accent = C.coral, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const st = stickerStyle(frame, fps, inAt, outAt, ENTER);
  return (
    <div style={{ position: "absolute", left: 96, top: 64, ...style }}>
      <div
        style={{
          ...st,
          transformOrigin: "0 0",
          rotate: `${parseFloat(st.rotate) - 1.5}deg`,
          display: st.display ?? "flex",
          alignItems: "center",
          gap: 12,
          height: 44,
          padding: "0 20px",
          borderRadius: 999,
          ...plate(),
          ...TYPE.kicker,
          color: C.cream,
        }}
      >
        <span style={{ width: 12, height: 12, borderRadius: 3, background: accent }} />
        {text}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- ClickRing (3.12)
/** Place inside a Footage `children` layer (source pixel coordinates). */
export const ClickRing: React.FC<{ at: number; x: number; y: number; scale?: number }> = ({ at, x, y, scale = 1 }) => {
  const frame = useCurrentFrame();
  const t = frame - at;
  if (t < 0 || t > 12) return null;
  const p = t / 12;
  const d = (24 + (96 - 24) * p) * scale;
  return (
    <div style={{ position: "absolute", left: x, top: y, width: 0, height: 0 }}>
      <div
        style={{
          position: "absolute",
          left: -d / 2,
          top: -d / 2,
          width: d,
          height: d,
          borderRadius: 999,
          border: `${6 * scale}px solid ${C.gold}`,
          boxShadow: `inset 0 0 0 ${2 * scale}px #FFFFFF`,
          opacity: 1 - p,
        }}
      />
      {t < 4 ? <div style={{ position: "absolute", left: -7 * scale, top: -7 * scale, width: 14 * scale, height: 14 * scale, borderRadius: 99, background: C.gold }} /> : null}
    </div>
  );
};

// ---------------------------------------------------------------- Hero word ("No.")
export const HeroWord: React.FC<{ text: string; at: number; frames?: number; style?: React.CSSProperties }> = ({ text, at, frames = 14, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < at || frame >= at + frames) return null;
  const s = sp(frame, fps, SNAP, at);
  return (
    <div
      style={{
        position: "absolute",
        ...TYPE.hero,
        color: C.cream,
        textShadow: TEXT_SHADOW,
        rotate: "-3deg",
        zIndex: 60,
        scale: String(interpolate(s, [0, 1], [1.6, 1])),
        ...style,
      }}
    >
      {text}
    </div>
  );
};

// ---------------------------------------------------------------- Pointer label (Scene 8 "our castle")
export const PointerLabel: React.FC<{
  text: string;
  inAt: number;
  outAt: number;
  /** Target point and label anchor in frame px. */
  target: { x: number; y: number };
  label: { x: number; y: number };
}> = ({ text, inAt, outAt, target, label }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < inAt || frame > outAt + DUR.quick) return null;
  const draw = ramp(frame, inAt, inAt + 10);
  const out = ramp(frame, outAt, outAt + 6);
  const elbow = { x: label.x, y: target.y + (label.y - target.y) * 0.0 };
  const pts = [target, { x: target.x + (elbow.x - target.x) * 0.5, y: label.y }, label];
  const len = pts.slice(1).reduce((a, p, i) => a + Math.hypot(p.x - pts[i].x, p.y - pts[i].y), 0);
  const st = stickerStyle(frame, fps, inAt + 8, outAt, ENTER);
  return (
    <>
      <svg style={{ position: "absolute", inset: 0, overflow: "visible" }} width={1920} height={1080}>
        <polyline
          points={pts.map((p) => `${p.x},${p.y}`).join(" ")}
          fill="none"
          stroke={C.gold}
          strokeWidth={6}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={len}
          strokeDashoffset={len * (1 - draw * (1 - out))}
        />
        <circle cx={target.x} cy={target.y} r={7 + 2} fill={C.gold} stroke={C.dusk950} strokeWidth={4} opacity={1 - out} />
      </svg>
      <div style={{ position: "absolute", left: label.x, top: label.y, translate: "0 -50%" }}>
        <div style={{ ...st, transformOrigin: "0 50%", rotate: `${parseFloat(st.rotate) + 1.5}deg`, ...plate(), borderRadius: 16, padding: "12px 22px", ...TYPE.label, color: C.cream, whiteSpace: "nowrap" }}>
          {text}
        </div>
      </div>
    </>
  );
};

// ---------------------------------------------------------------- Small plate label
export const PlateLabel: React.FC<{ text: string; inAt: number; outAt: number; style?: React.CSSProperties }> = ({ text, inAt, outAt, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const st = stickerStyle(frame, fps, inAt, outAt, ENTER);
  return (
    <div style={{ position: "absolute", ...style }}>
      <div style={{ ...st, transformOrigin: "0 0", rotate: `${parseFloat(st.rotate) - 1.5}deg`, ...plate(), borderRadius: 16, padding: "12px 22px", ...TYPE.label, color: C.cream, whiteSpace: "nowrap" }}>
        {text}
      </div>
    </div>
  );
};

/** One EMPHASIS pulse 1 -> 1.08 -> 1 starting at `at`. */
export const pulse = (frame: number, fps: number, at: number) => {
  if (frame < at) return 1;
  const s = sp(frame, fps, EMPHASIS, at);
  const t = frame - at;
  return 1 + 0.08 * Math.max(0, 1 - Math.abs(s - 1) * 0 - t / 14) * Math.sin(Math.min(Math.PI, (t / 14) * Math.PI));
};
