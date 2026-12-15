import React from "react";
import { Img, staticFile } from "remotion";
import { CLIPS, SHOTS, type ShotId } from "../config/media";
import { C, FONT, LEDGE, LEDGE_LG } from "../theme";
import { SRC_H, SRC_W } from "./camera";

type Props = {
  shot: ShotId;
  w: number;
  h: number;
  /** Shot-local frame and duration. */
  frame: number;
  durationInFrames: number;
  /** Camera transform applied to the striped layer so zooms read in preview. */
  transform: string;
  /** Global frame range of this shot, for the footer. */
  globalFrom: number | null;
  sceneLabel: string;
  sourceInSec: number;
  sourceEndSec: number;
  radius: number;
};

const kick: React.CSSProperties = {
  fontFamily: FONT.display,
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.12em",
  color: C.violet700,
};

export const MissingFootage: React.FC<Props> = (p) => {
  const shot = SHOTS[p.shot];
  const clip = CLIPS[shot.clip];
  const variant = p.w >= 1400 ? "full" : p.w >= 600 ? "pane" : "mini";
  // Everything in the card is laid out at "full" size then scaled to the box.
  const cardScale = variant === "full" ? 1 : variant === "pane" ? Math.min(1, p.w / 1180) : Math.min(1, p.w / 900);
  const usedSec = (p.durationInFrames / 30) * shot.rate;
  const progress = Math.min(1, Math.max(0, p.frame / Math.max(1, p.durationInFrames - 1)));
  const zoomRects = (shot.zoom ?? []).filter((k) => k.name);
  const stripeShift = p.frame % 128;

  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", borderRadius: p.radius, background: C.dusk800, isolation: "isolate" }}>
      {/* Striped "set" layer: receives the camera move like real footage would. */}
      <div style={{ position: "absolute", left: 0, top: 0, width: SRC_W, height: SRC_H, transformOrigin: "0 0", transform: p.transform }}>
        <div
          style={{
            position: "absolute",
            inset: -256,
            backgroundImage: `repeating-linear-gradient(45deg, ${C.dusk800} 0 64px, ${C.dusk700} 64px 128px)`,
            translate: `${stripeShift}px 0px`,
          }}
        />
        {zoomRects.map((k, i) => {
          const rw = SRC_W / k.scale;
          const rh = SRC_H / k.scale;
          return (
            <div
              key={i}
              style={{
                position: "absolute",
                left: k.cx - rw / 2,
                top: k.cy - rh / 2,
                width: rw,
                height: rh,
                border: `4px dashed ${C.gold}`,
                borderRadius: 12,
              }}
            >
              <div style={{ position: "absolute", left: 12, bottom: 8, fontFamily: FONT.mono, fontSize: 22, color: C.gold }}>
                zoom target: {k.name}
              </div>
            </div>
          );
        })}
      </div>
      {/* Dashed inset border */}
      <div
        style={{
          position: "absolute",
          inset: variant === "mini" ? 6 : 12,
          border: `${variant === "mini" ? 3 : 4}px dashed ${C.coral}`,
          borderRadius: Math.max(8, p.radius - 8),
        }}
      />
      {/* Tag */}
      <div
        style={{
          position: "absolute",
          ...(variant === "full" ? { left: "50%", top: 58, translate: "-50% 0" } : { right: variant === "mini" ? 14 : 28, top: variant === "mini" ? 14 : 28 }),
          background: C.coral,
          color: C.ink,
          fontFamily: FONT.display,
          fontWeight: 700,
          fontSize: variant === "full" ? 34 : 24,
          letterSpacing: "0.06em",
          padding: variant === "full" ? "10px 20px" : "6px 14px",
          borderRadius: 8,
          boxShadow: LEDGE,
          rotate: "-2deg",
          zIndex: 2,
        }}
      >
        MISSING FOOTAGE
      </div>
      {/* Centre card */}
      <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div
          style={{
            width: 1040,
            flex: "none",
            scale: String(cardScale),
            background: C.cream,
            border: `3px solid ${C.ink}`,
            borderRadius: 24,
            boxShadow: LEDGE_LG,
            padding: "36px 48px",
            color: C.ink,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
            {variant === "full" ? <Img src={staticFile("brand/mascot-asleep.svg")} style={{ width: 120, height: 117 }} /> : null}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontFamily: FONT.mono, fontWeight: 500, fontSize: variant === "full" ? 44 : 48, lineHeight: 1.15, wordBreak: "break-all" }}>{clip.file}</div>
              <div style={{ fontFamily: FONT.mono, fontSize: 22, opacity: 0.7, marginTop: 6 }}>demo-video/public/recordings/</div>
            </div>
          </div>
          <div style={{ height: 3, background: "rgba(43, 26, 63, 0.14)", margin: "24px 0 18px" }} />
          <Row k="Shows" v={clip.description} big={variant !== "full"} />
          {variant === "full" ? <Row k="Action" v={shot.action} /> : <Row k="Action" v={shot.action} big />}
          <Row
            k="Needs"
            big={variant !== "full"}
            v={`${clip.usableSec} s usable (here: source ${p.sourceInSec.toFixed(1)}–${p.sourceEndSec.toFixed(1)} s, ${usedSec.toFixed(1)} s${shot.rate !== 1 ? ` at ${shot.rate}x` : ""})  ·  ${clip.who}  ·  game audio: ${clip.gameAudio ? "yes" : "no"}`}
          />
        </div>
      </div>
      {p.w >= 800 ? (
        <>
          <div
            style={{
              position: "absolute",
              left: 36,
              bottom: 30,
              fontFamily: FONT.mono,
              fontSize: 22,
              color: C.cream,
              background: C.dusk900,
              padding: "4px 12px",
              borderRadius: 8,
            }}
          >
            {p.sceneLabel}
            {p.globalFrom !== null ? `  ·  frames ${p.globalFrom}–${p.globalFrom + p.durationInFrames}` : ""}
          </div>
          <div style={{ position: "absolute", right: 40, bottom: 40, width: variant === "full" ? 320 : 200, height: 10, borderRadius: 999, background: C.dusk950 }}>
            <div style={{ width: `${progress * 100}%`, height: "100%", borderRadius: 999, background: C.cream }} />
          </div>
        </>
      ) : null}
    </div>
  );
};

const Row: React.FC<{ k: string; v: string; big?: boolean }> = ({ k, v, big }) => (
  <div style={{ display: "flex", gap: 20, marginTop: 10, alignItems: "baseline" }}>
    <div style={{ ...kick, fontSize: big ? 28 : 22, width: big ? 150 : 120, flex: "none" }}>{k}</div>
    <div style={{ fontFamily: FONT.text, fontWeight: 500, fontSize: big ? 34 : 26, lineHeight: 1.35 }}>{v}</div>
  </div>
);
