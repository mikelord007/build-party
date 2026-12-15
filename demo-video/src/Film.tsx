import React from "react";
import { AbsoluteFill } from "remotion";
import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { SCENE_ORDER, SCENES, SHOW_PREVIEW_STRIP, type SceneId } from "./config/timeline";
import { MusicBed, Sfx } from "./components/AudioMix";
import { BlockWipe, PreviewStrip } from "./components/Stage";
import { Scene1Hook } from "./scenes/Scene1Hook";
import { Scene2World } from "./scenes/Scene2World";
import { Scene3Multiplayer } from "./scenes/Scene3Multiplayer";
import { Scene4Infra } from "./scenes/Scene4Infra";
import { Scene5Branch } from "./scenes/Scene5Branch";
import { Scene6Tractor } from "./scenes/Scene6Tractor";
import { Scene7BringBack } from "./scenes/Scene7BringBack";
import { Scene8Race } from "./scenes/Scene8Race";
import { Scene9Close } from "./scenes/Scene9Close";
import { TimelineProvider, useTimeline } from "./timeline/context";
import type { FilmProps } from "./timeline/metadata";

export const SCENE_COMPONENTS: Record<SceneId, React.FC> = {
  s1: Scene1Hook,
  s2: Scene2World,
  s3: Scene3Multiplayer,
  s4: Scene4Infra,
  s5: Scene5Branch,
  s6: Scene6Tractor,
  s7: Scene7BringBack,
  s8: Scene8Race,
  s9: Scene9Close,
};

const FilmInner: React.FC = () => {
  const t = useTimeline();
  const items: React.ReactNode[] = [];
  SCENE_ORDER.forEach((id, i) => {
    const def = SCENES[id];
    const Comp = SCENE_COMPONENTS[id];
    if (i > 0 && def.transitionIn.kind === "fade") {
      items.push(<TransitionSeries.Transition key={`t-${id}`} presentation={fade()} timing={linearTiming({ durationInFrames: def.transitionIn.frames })} />);
    }
    if (i > 0 && def.transitionIn.kind === "blockWipe") {
      items.push(
        <TransitionSeries.Overlay key={`o-${id}`} durationInFrames={def.transitionIn.frames + 6}>
          <BlockWipe at={0} frames={def.transitionIn.frames} />
          <Sfx name="whoosh" at={0} />
        </TransitionSeries.Overlay>,
      );
    }
    items.push(
      <TransitionSeries.Sequence key={id} durationInFrames={t.scenes[id].durationInFrames} name={`${id}: ${def.title}`}>
        <Comp />
      </TransitionSeries.Sequence>,
    );
  });
  const missingUsed = t.missingClips.filter((c) => t.usedClips.includes(c));
  return (
    <AbsoluteFill style={{ background: "#140C22" }}>
      <TransitionSeries>{items}</TransitionSeries>
      <MusicBed timeline={t} />
      {SHOW_PREVIEW_STRIP ? <PreviewStrip missing={missingUsed.length} /> : null}
    </AbsoluteFill>
  );
};

export const Film: React.FC<FilmProps> = ({ voDurations }) => (
  <TimelineProvider voDurations={voDurations}>
    <FilmInner />
  </TimelineProvider>
);

/** One scene on its own (for previewing a single scene in Studio or `preview:*`). */
export const makeSceneComp = (id: SceneId) => {
  const Comp = SCENE_COMPONENTS[id];
  const Standalone: React.FC<FilmProps> = ({ voDurations }) => (
    <TimelineProvider voDurations={voDurations}>
      <Comp />
      <SceneStrip id={id} />
    </TimelineProvider>
  );
  return Standalone;
};

const SceneStrip: React.FC<{ id: SceneId }> = ({ id }) => {
  const t = useTimeline();
  const clips = new Set(Object.values(t.shots).filter((s) => s.scene === id || (id === "s4" && s.id.startsWith("s4_"))).map((s) => s.clip));
  const missing = [...clips].filter((c) => t.missingClips.includes(c)).length;
  return SHOW_PREVIEW_STRIP ? (
    <AbsoluteFill style={{ zIndex: 100, pointerEvents: "none" }}>
      <PreviewStrip missing={missing} />
    </AbsoluteFill>
  ) : null;
};

