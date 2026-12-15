import React from "react";
import { Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { SHOTS } from "../config/media";
import { Sfx } from "../components/AudioMix";
import { cameraAt, cameraTransform, mapPoint } from "../components/camera";
import { Footage, ShotSequence } from "../components/Footage";
import { ClickRing, Kicker, PointerLabel } from "../components/Stickers";
import { C } from "../theme";
import { useShot } from "../timeline/context";
import { SceneShell, useMarker, usePunch } from "./common";

const Countdown: React.FC<{ beats: number[] }> = ({ beats }) => {
  const punch = usePunch(beats);
  return <Footage shot="s8_countdown" width={1920} height={1080} style={{ scale: String(punch) }} />;
};

/** "our castle" pointer, tracking the real castle position through the shot's zoom. */
const CastleLabel: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const r = useShot("s8_castle");
  const cfg = SHOTS.s8_castle;
  const cam = cameraAt(cfg.zoom, frame / fps, r.durationInFrames / fps, false);
  const tr = cameraTransform(cam, 1920, 1080, cfg.crop);
  const target = mapPoint(cfg.points!.castle, tr);
  const inAt = Math.round(cfg.markers!.labelIn * fps);
  const outAt = Math.round(cfg.markers!.labelOut * fps);
  const label = { x: Math.min(1500, target.x + 160), y: Math.max(170, target.y - 140) };
  return <PointerLabel text="our castle" inAt={inAt} outAt={outAt} target={target} label={label} />;
};

const Inner: React.FC = () => {
  const m = useMarker();
  const play = useShot("s8_play");
  const cd = useShot("s8_countdown");
  const castle = useShot("s8_castle");
  const build = useShot("s8_build");
  const p = SHOTS.s8_play.points!;
  const b = SHOTS.s8_build.points!;
  const beats = ["beep1", "beep2", "beep3"].map((k) => m("s8_countdown", k) - cd.from);
  return (
    <>
      <ShotSequence shot="s8_play">
        <Sequence from={m("s8_play", "playClick") - play.from} layout="none">
          <ClickRing at={0} x={p.playClick.x} y={p.playClick.y} />
        </Sequence>
      </ShotSequence>
      <Sfx name="tick" at={m("s8_play", "playClick")} />
      <Kicker text="Play" inAt={8} outAt={60} accent={C.gold} />
      <Sequence from={cd.from} durationInFrames={cd.durationInFrames} name="s8_countdown" layout="none">
        <Countdown beats={beats} />
      </Sequence>
      <ShotSequence shot="s8_race" />
      <ShotSequence shot="s8_castle" />
      <Sequence from={castle.from} durationInFrames={castle.durationInFrames} name="Castle label">
        <CastleLabel />
        <Sfx name="draw" at={Math.round(SHOTS.s8_castle.markers!.labelIn * 30)} db={-6} />
      </Sequence>
      <ShotSequence shot="s8_results" />
      <Sfx name="whoosh" at={useShot("s8_results").from} db={-4} />
      <ShotSequence shot="s8_build">
        <Sequence from={m("s8_build", "buildClick") - build.from} layout="none">
          <ClickRing at={0} x={b.buildClick.x} y={b.buildClick.y} />
        </Sequence>
      </ShotSequence>
      <Sfx name="tick" at={m("s8_build", "buildClick")} />
    </>
  );
};

export const Scene8Race: React.FC = () => (
  <SceneShell scene="s8">
    <Inner />
  </SceneShell>
);
