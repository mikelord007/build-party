import React from "react";
import { Sequence, useCurrentFrame } from "remotion";
import { SHOTS } from "../config/media";
import { LABELS } from "../config/timeline";
import { focusBoxes, SPLIT_LEFT, SPLIT_RIGHT } from "../config/layout";
import { Sfx } from "../components/AudioMix";
import { ShotSequence } from "../components/Footage";
import { Pane, PaneTab, StageBg } from "../components/Stage";
import { ClickRing, HeroWord, Kicker, PlayerChip } from "../components/Stickers";
import { AssetTransferInsert } from "../infra";
import { C } from "../theme";
import { useSegment, useShot } from "../timeline/context";
import { SceneShell, useMarker, useSplitLayout, useVoAt } from "./common";
import { useInfraCues } from "./Scene4Infra";

const SplitPart: React.FC<{ applyAt: number; landAt: number }> = ({ applyAt, landAt }) => {
  const frame = useCurrentFrame();
  const fl = focusBoxes("left");
  const fr = focusBoxes("right");
  const swapAt = Math.max(applyAt + 10, landAt - 30);
  // Opens exactly where AssetTransferInsert ends: equal split, Sam (original) left, Manu right.
  // Focus Manu while he applies the tractor, then Sam's screen as it appears there.
  const { left, right } = useSplitLayout(
    [
      { at: 0, left: SPLIT_LEFT, right: SPLIT_RIGHT },
      { at: 6, left: fr.left, right: fr.right },
      { at: swapAt, left: fl.left, right: fl.right },
    ],
    frame,
  );
  const apply = SHOTS.s7_manu.points!.applyClick;
  return (
    <>
      <StageBg />
      <Pane shot="s7_sam" box={left} accent={C.coral} chrome={1}>
        <PaneTab text={LABELS.original} fill={C.coral} inAt={-30} />
        <PlayerChip player="manu" inAt={14} scale={left.w > 900 ? 1 : 0.8} style={{ left: 24, top: 40 }} />
      </Pane>
      <Pane
        shot="s7_manu"
        box={right}
        accent={C.coral}
        chrome={1}
        footageChildren={
          <Sequence from={applyAt} layout="none">
            <ClickRing at={0} x={apply.x} y={apply.y} />
          </Sequence>
        }
      >
        <PaneTab text={LABELS.original} fill={C.coral} inAt={-30} />
        <PlayerChip player="manu" inAt={12} scale={right.w > 900 ? 1 : 0.8} style={{ left: 24, top: 40 }} />
      </Pane>
      <Sfx name="tick" at={applyAt} />
      <Sfx name="whoosh" at={swapAt} db={-5} />
      <Sfx name="pop" at={landAt} />
      <Sfx name="thud" at={landAt} db={-6} />
    </>
  );
};

const Inner: React.FC = () => {
  const bring = useSegment("bring");
  const insert = useSegment("insert");
  const manu = useShot("s7_manu");
  const m = useMarker();
  const vo = useVoAt("s7");
  const cues = useInfraCues("insert");
  const noAt = vo("vo-07a", 4);
  return (
    <>
      <ShotSequence shot="s7_tractor" />
      <HeroWord text="No." at={noAt} style={{ left: 260, top: 380 }} />
      <Sfx name="thud" at={noAt} />
      <ShotSequence shot="s7_bring" />
      <Kicker text="Bring it back" inAt={bring.from + 4} outAt={bring.from + 70} accent={C.gold} />
      <Sequence from={insert.from} durationInFrames={insert.durationInFrames} name="AssetTransferInsert">
        <AssetTransferInsert durationInFrames={insert.durationInFrames} vo={cues} />
      </Sequence>
      <Sequence from={manu.from} durationInFrames={manu.durationInFrames} name="Split">
        <SplitPart applyAt={m("s7_manu", "applyClick") - manu.from} landAt={m("s7_sam", "tractorAppears") - manu.from} />
      </Sequence>
    </>
  );
};

export const Scene7BringBack: React.FC = () => (
  <SceneShell scene="s7">
    <Inner />
  </SceneShell>
);
