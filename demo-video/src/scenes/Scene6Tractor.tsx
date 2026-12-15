import React from "react";
import { Sequence, useCurrentFrame } from "remotion";
import { SHOTS } from "../config/media";
import { LABELS } from "../config/timeline";
import { focusBoxes, FULL, SPLIT_LEFT, SPLIT_RIGHT } from "../config/layout";
import { Sfx } from "../components/AudioMix";
import { BranchMini } from "../components/BranchMini";
import { ShotSequence } from "../components/Footage";
import { SpeedBadge } from "../components/SpeedBadge";
import { Pane, PaneTab, StageBg } from "../components/Stage";
import { PlayerChip, PromptHighlight } from "../components/Stickers";
import { ramp } from "../motion";
import { C, PLAYERS } from "../theme";
import { useSegment, useShot } from "../timeline/context";
import { SceneShell, useMarker, useSplitLayout } from "./common";
import { PaneSub } from "./Scene5Branch";

const SplitPart: React.FC<{ equalAt: number; mergeAt: number; appearAt: number }> = ({ equalAt, mergeAt, appearAt }) => {
  const frame = useCurrentFrame();
  const fr = focusBoxes("right");
  const { left, right } = useSplitLayout(
    [
      { at: 0, left: SPLIT_LEFT, right: SPLIT_RIGHT },
      { at: 2, left: fr.left, right: fr.right },
      { at: equalAt, left: SPLIT_LEFT, right: SPLIT_RIGHT },
      { at: mergeAt, left: { ...SPLIT_LEFT, x: -SPLIT_LEFT.w - 60 }, right: FULL },
    ],
    frame,
  );
  const merging = ramp(frame, mergeAt, mergeAt + 14);
  const chrome = 1 - ramp(frame, mergeAt + 6, mergeAt + 22);
  const diagram = 1 - ramp(frame, mergeAt, mergeAt + 8);
  return (
    <>
      <StageBg />
      <BranchMini at={-200} left={left} right={right} labelOutAt={0} opacity={diagram} />
      <Pane shot="s6_original" box={left} accent={C.coral} chrome={1}>
        <PaneTab text={LABELS.original} fill={C.coral} inAt={-30} outAt={mergeAt - 8} />
      </Pane>
      <Pane shot="s6_fork" box={right} accent={C.teal} chrome={chrome}>
        <PaneTab text={LABELS.fork} fill={C.teal} inAt={-30} outAt={mergeAt - 8} />
        <PlayerChip player="manu" inAt={-30} outAt={mergeAt - 8} scale={0.8} style={{ left: 24, top: 40 }} />
      </Pane>
      <PaneSub box={left} text="Manu's friend's screen" opacity={1 - merging} />
      <PaneSub box={right} text="Manu's screen" opacity={1 - merging} />
      <PromptHighlight
        kicker="Manu asks"
        text="Build a tractor in front of me."
        keyWords="tractor"
        dot={PLAYERS.manu.color}
        inAt={14}
        outAt={equalAt - 6}
        maxWidth={720}
        notch="none"
        style={{ left: fr.right.x + 40, top: fr.right.y + 100 }}
      />
      {SHOTS.s6_fork.rate > 1.25 ? (
        <Sequence from={equalAt} durationInFrames={mergeAt - equalAt} layout="none">
          <SpeedBadge rate={SHOTS.s6_fork.rate} style={{ right: 860, top: 120 }} />
        </Sequence>
      ) : null}
      <Sfx name="whoosh" at={2} db={-5} />
      <Sfx name="pop" at={appearAt} />
      <Sfx name="whoosh" at={mergeAt} db={-3} />
    </>
  );
};

const Inner: React.FC = () => {
  const arrive = useSegment("arrive");
  const fork = useShot("s6_fork");
  const m = useMarker();
  const appearAt = m("s6_fork", "tractorAppears") - fork.from;
  const equalAt = arrive.from - fork.from;
  const mergeAt = arrive.from + arrive.durationInFrames - fork.from - 22;
  return (
    <>
      <Sequence from={fork.from} durationInFrames={fork.durationInFrames} name="Split">
        <SplitPart equalAt={equalAt} mergeAt={mergeAt} appearAt={appearAt} />
      </Sequence>
      <ShotSequence shot="s6_getin" />
      <ShotSequence shot="s6_drive" />
    </>
  );
};

export const Scene6Tractor: React.FC = () => (
  <SceneShell scene="s6">
    <Inner />
  </SceneShell>
);
