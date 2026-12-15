import React from "react";
import { Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { SHOTS } from "../config/media";
import { LABELS } from "../config/timeline";
import { SPLIT_LEFT, SPLIT_RIGHT, type Box } from "../config/layout";
import { Sfx } from "../components/AudioMix";
import { BranchMini } from "../components/BranchMini";
import { ShotSequence } from "../components/Footage";
import { Pane, PaneTab, StageBg } from "../components/Stage";
import { ClickRing, Kicker, PlateLabel, PlayerChip, pulse } from "../components/Stickers";
import { CheckpointBranchSequence } from "../infra";
import { C, FONT } from "../theme";
import { useSegment, useShot } from "../timeline/context";
import { SceneShell, useMarker, useVoAt } from "./common";
import { useInfraCues } from "./Scene4Infra";

/** Who is looking at which pane, written under the pane on the stage. */
export const PaneSub: React.FC<{ box: Box; text: string; opacity?: number }> = ({ box, text, opacity = 1 }) => (
  <div
    style={{
      position: "absolute",
      left: box.x,
      width: box.w,
      top: box.y + box.h + 18,
      textAlign: "center",
      fontFamily: FONT.text,
      fontWeight: 600,
      fontSize: 24,
      color: C.textSecondary,
      opacity,
    }}
  >
    {text}
  </div>
);

const SplitPart: React.FC<{ samLineAt: number }> = ({ samLineAt }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const leftPulse = pulse(frame, fps, samLineAt);
  return (
    <>
      <StageBg />
      <BranchMini at={-30} left={SPLIT_LEFT} right={SPLIT_RIGHT} />
      <Pane shot="s5_original" box={SPLIT_LEFT} accent={C.coral} chrome={1} emphasisScale={leftPulse}>
        <PaneTab text={LABELS.original} fill={C.coral} inAt={-30} />
        <PlayerChip player="sam" inAt={samLineAt} scale={0.8} style={{ left: 24, top: 40 }} />
      </Pane>
      <Pane shot="s5_fork" box={SPLIT_RIGHT} accent={C.teal} chrome={1}>
        <PaneTab text={LABELS.fork} fill={C.teal} inAt={-30} />
        <PlayerChip player="manu" inAt={samLineAt + 6} scale={0.8} style={{ left: 24, top: 40 }} />
      </Pane>
      <PaneSub box={SPLIT_LEFT} text="Manu's friend's screen" />
      <PaneSub box={SPLIT_RIGHT} text="Manu's screen" />
    </>
  );
};

const Inner: React.FC = () => {
  const save = useSegment("save");
  const branch = useSegment("branch");
  const split = useSegment("split");
  const saveShot = useShot("s5_save");
  const m = useMarker();
  const vo = useVoAt("s5");
  const cues = useInfraCues("branch");
  const fork = SHOTS.s5_save.points!.forkClick;
  // "...while my friend continues playing in the original": pulse the original pane late in vo-05b.
  const b = vo("vo-05b", split.from);
  const samLineAt = Math.max(30, b + 90 - split.from);
  return (
    <>
      <ShotSequence shot="s5_save">
        <Sequence from={m("s5_save", "forkClick") - saveShot.from} layout="none">
          <ClickRing at={0} x={fork.x} y={fork.y} />
        </Sequence>
      </ShotSequence>
      <Kicker text="Fork the world" inAt={save.from + 10} outAt={save.from + 80} accent={C.teal} />
      <PlateLabel text={`Named save: ${LABELS.checkpointName}`} inAt={m("s5_save", "saveEntry")} outAt={m("s5_save", "forkClick") - 4} style={{ left: 120, top: 760 }} />
      <Sfx name="tick" at={m("s5_save", "forkClick")} />
      <Sequence from={branch.from} durationInFrames={branch.durationInFrames} name="CheckpointBranchSequence">
        <CheckpointBranchSequence durationInFrames={branch.durationInFrames} vo={cues} />
      </Sequence>
      <Sequence from={split.from} durationInFrames={split.durationInFrames} name="Split">
        <SplitPart samLineAt={samLineAt} />
      </Sequence>
    </>
  );
};

export const Scene5Branch: React.FC = () => (
  <SceneShell scene="s5">
    <Inner />
  </SceneShell>
);
