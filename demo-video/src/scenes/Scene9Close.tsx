import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { LABELS } from "../config/timeline";
import { Sfx } from "../components/AudioMix";
import { ShotSequence } from "../components/Footage";
import { LogoSting } from "../components/LogoSting";
import { Scrim } from "../components/Stage";
import { PlateLabel } from "../components/Stickers";
import { ENTER, ramp, SNAP, sp } from "../motion";
import { C, FONT, LEDGE, TEXT_SHADOW } from "../theme";
import { useSegment } from "../timeline/context";
import { SceneShell } from "./common";

export const SHOW_HACKATHON_LINE = true;

/** Closing card (3.11). Local frames: logo at 2, tagline at 38, pill at 58. */
const ClosingCard: React.FC<{ durationInFrames: number }> = ({ durationInFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const tagWords = "Build worlds together".split(" ");
  const pill = sp(frame, fps, SNAP, 58);
  const fade = ramp(frame, durationInFrames - 10, durationInFrames);
  return (
    <>
      <Scrim at={0} to={0.45} frames={12} />
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", flexDirection: "column", paddingBottom: 80 }}>
        <div style={{ height: 180 }}>
          <LogoSting at={2} height={180} />
        </div>
        <div style={{ display: "flex", gap: 14, marginTop: 24, fontFamily: FONT.display, fontWeight: 500, fontSize: 40, color: C.cream, textShadow: TEXT_SHADOW }}>
          {tagWords.map((w, i) => {
            const s = sp(frame, fps, ENTER, 38 + i * 2);
            return (
              <span key={w} style={{ display: "inline-block", opacity: Math.min(1, s * 2), translate: `0px ${(1 - s) * 28}px` }}>
                {w}
              </span>
            );
          })}
        </div>
        <div
          style={{
            marginTop: 56,
            height: 56,
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "0 28px",
            borderRadius: 999,
            background: C.cream,
            border: `3px solid ${C.ink}`,
            boxShadow: LEDGE,
            opacity: frame >= 58 ? 1 : 0,
            scale: String(0.6 + 0.4 * pill),
          }}
        >
          <span style={{ fontFamily: FONT.text, fontWeight: 600, fontSize: 26, color: C.ink, opacity: 0.7 }}>Built on</span>
          <span style={{ fontFamily: FONT.display, fontWeight: 600, fontSize: 30, color: C.ink }}>Archil</span>
        </div>
      </AbsoluteFill>
      {SHOW_HACKATHON_LINE ? (
        <div style={{ position: "absolute", left: 0, right: 0, top: 1030, textAlign: "center", fontFamily: FONT.mono, fontSize: 22, color: C.textSecondary, opacity: ramp(frame, 70, 82) }}>
          Archil Holiday Hackathon
        </div>
      ) : null}
      <AbsoluteFill style={{ background: C.dusk950, opacity: fade }} />
      <Sfx name="snap" at={14} />
      <Sfx name="pop" at={58} db={-3} />
    </>
  );
};

const Inner: React.FC = () => {
  const stranger = useSegment("stranger");
  const closing = useSegment("closing");
  // Let the closing shot breathe ~18 frames before the card.
  const cardAt = closing.from + 18;
  return (
    <>
      <ShotSequence shot="s9_publish" />
      <ShotSequence shot="s9_gallery" />
      <ShotSequence shot="s9_stranger" />
      <PlateLabel text={LABELS.strangerPlate} inAt={stranger.from + 6} outAt={stranger.from + stranger.durationInFrames - 8} style={{ left: 96, top: 64 }} />
      <ShotSequence shot="s9_closing" />
      <Sfx name="thud" at={closing.from} db={-6} />
      <Sequence from={cardAt} durationInFrames={closing.durationInFrames - 18} name="Closing card">
        <ClosingCard durationInFrames={closing.durationInFrames - 18} />
      </Sequence>
    </>
  );
};

export const Scene9Close: React.FC = () => (
  <SceneShell scene="s9">
    <Inner />
  </SceneShell>
);
