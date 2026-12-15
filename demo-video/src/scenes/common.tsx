import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { SHOTS, type ShotId } from "../config/media";
import type { SceneId } from "../config/timeline";
import { type Box, lerpBox } from "../config/layout";
import { Captions } from "../components/Captions";
import { SceneVoiceover } from "../components/AudioMix";
import { LAYOUT, sp } from "../motion";
import { C } from "../theme";
import { SceneProvider, useScene, useTimeline } from "../timeline/context";

/** Wraps a scene: provides its id, draws subtitles and plays its voiceover. */
export const SceneShell: React.FC<{ scene: SceneId; children: React.ReactNode; background?: string }> = ({ scene, children, background = C.dusk950 }) => (
  <SceneProvider scene={scene}>
    <AbsoluteFill style={{ background, overflow: "hidden" }}>
      {children}
      <SceneCaptions scene={scene} />
      <SceneVoiceover scene={scene} />
    </AbsoluteFill>
  </SceneProvider>
);

const SceneCaptions: React.FC<{ scene: SceneId }> = ({ scene }) => {
  const s = useScene(scene);
  return <Captions vo={s.vo} />;
};

/** Scene-local frame of a shot marker (marker seconds are shot-relative output time). */
export const useMarker = () => {
  const t = useTimeline();
  return (shot: ShotId, marker: string): number => {
    const m = SHOTS[shot].markers?.[marker];
    if (m === undefined) throw new Error(`Missing marker ${marker} on ${shot}`);
    return t.shots[shot].from + Math.round(m * t.fps);
  };
};

/** Scene-local start frame of a voiceover line (falls back to `fallback` if absent). */
export const useVoAt = (scene: SceneId) => {
  const s = useScene(scene);
  return (id: string, fallback = 0) => s.vo.find((v) => v.id === id)?.from ?? fallback;
};

export type LayoutKey = { at: number; left: Box; right: Box };

/** Pane boxes at `frame` given layout keyframes; each change runs a LAYOUT spring (24 f). */
export const useSplitLayout = (keys: LayoutKey[], frame: number) => {
  const { fps } = useVideoConfig();
  let left = keys[0].left;
  let right = keys[0].right;
  for (let i = 1; i < keys.length; i++) {
    const k = keys[i];
    if (frame < k.at) break;
    const p = sp(frame, fps, LAYOUT, k.at, 24);
    left = lerpBox(left, k.left, p);
    right = lerpBox(right, k.right, p);
  }
  return { left, right };
};

/** Map a source-pixel point to stage coordinates inside a pane box (no zoom). */
export const inBox = (box: Box, p: { x: number; y: number }) => ({ x: box.x + (p.x / 1920) * box.w, y: box.y + (p.y / 1080) * box.h });

/** Frame-punch scale for beats (1 -> 1.04 in 4 f, back in 8 f). */
export const usePunch = (beats: number[]) => {
  const frame = useCurrentFrame();
  let s = 1;
  for (const b of beats) {
    const d = frame - b;
    if (d >= 0 && d < 12) s = Math.max(s, d < 4 ? interpolate(d, [0, 4], [1, 1.04]) : interpolate(d, [4, 12], [1.04, 1]));
  }
  return s;
};
