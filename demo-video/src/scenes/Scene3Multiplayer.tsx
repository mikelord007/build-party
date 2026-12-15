import React from "react";
import { Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { SHOTS } from "../config/media";
import { FULL, focusBoxes, SPLIT_LEFT, SPLIT_RIGHT } from "../config/layout";
import { Sfx } from "../components/AudioMix";
import { ShotSequence } from "../components/Footage";
import { Pane, StageBg } from "../components/Stage";
import { ClickRing, Kicker, PlateLabel, PlayerChip, PromptHighlight } from "../components/Stickers";
import { ENTER, ramp, sp } from "../motion";
import { PLAYERS } from "../theme";
import { useSegment, useShot } from "../timeline/context";
import { SceneShell, useMarker, useSplitLayout, useVoAt } from "./common";

const Split: React.FC<{ swapAt: number; samOutAt: number; voB: number }> = ({ swapAt, samOutAt, voB }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const manu = useShot("s3_manu");
  const m = useMarker();
  const local = (shotMarker: number) => shotMarker - manu.from;
  const fl = focusBoxes("left");
  const fr = focusBoxes("right");
  const { left, right } = useSplitLayout(
    [
      { at: 0, left: FULL, right: { ...SPLIT_RIGHT, x: SPLIT_RIGHT.x + 240 } },
      { at: 4, left: SPLIT_LEFT, right: SPLIT_RIGHT },
      { at: 34, left: fl.left, right: fl.right },
      { at: swapAt, left: fr.left, right: fr.right },
    ],
    frame,
  );
  const chrome = ramp(frame, 4, 24);
  const rightIn = sp(frame, fps, ENTER, 10);
  const hill = SHOTS.s3_manu.points!.hillClick;
  const manuBuild = local(m("s3_manu", "jobStart"));
  const manuDone = local(m("s3_manu", "jobApplied"));
  const samBuild = local(m("s3_sam", "jobStart"));
  const samDone = local(m("s3_sam", "jobApplied"));
  return (
    <>
      <StageBg />
      <div style={{ opacity: Math.min(1, rightIn * 2) }}>
        <Pane shot="s3_sam" box={right} accent={PLAYERS.sam.color} chrome={chrome}>
          <PlayerChip player="sam" inAt={30} buildingAt={samBuild} addedAt={samDone} style={{ left: 24, top: 24 }} scale={right.w < 800 ? 0.8 : 1} />
        </Pane>
      </div>
      <Pane
        shot="s3_manu"
        box={left}
        accent={PLAYERS.manu.color}
        chrome={chrome}
        footageChildren={
          <Sequence from={local(m("s3_manu", "hillClick"))} layout="none">
            <ClickRing at={0} x={hill.x} y={hill.y} />
          </Sequence>
        }
      >
        <PlayerChip player="manu" inAt={24} buildingAt={manuBuild} addedAt={manuDone} style={{ left: 24, top: 24 }} scale={left.w < 800 ? 0.8 : 1} />
      </Pane>
      <PromptHighlight
        kicker="Manu asks"
        text="Build a castle here and give me 2 options to pick from."
        keyWords="2 options"
        dot={PLAYERS.manu.color}
        inAt={Math.max(40, voB - 4)}
        outAt={swapAt - 6}
        maxWidth={680}
        notch="none"
        style={{ left: fl.left.x + 40, top: fl.left.y + 110 }}
      />
      <PromptHighlight
        kicker="Manu's friend asks"
        text="Plant a forest behind the village."
        keyWords="forest"
        dot={PLAYERS.sam.color}
        inAt={swapAt + 20}
        outAt={samOutAt}
        maxWidth={680}
        notch="none"
        style={{ left: fr.right.x + 40, top: fr.right.y + 110 }}
      />
      <Sfx name="whoosh" at={4} db={-3} />
      <Sfx name="pop" at={24} />
      <Sfx name="pop" at={30} />
      <Sfx name="whoosh" at={swapAt} db={-5} />
      <Sfx name="pop" at={manuDone} db={-3} />
      <Sfx name="pop" at={samDone} db={-3} />
    </>
  );
};

/**
 * Alternatives pick: Manu's options tray ("2 options for your castle"). In Archil mode each option
 * is generated in its own `sandbox.fork()` of a clean tool template sandbox and held aside until
 * one is chosen (apps/server/src/alternatives/service.ts). Starts from the Sam-focused split, pushes
 * to Manu, and ends on the equal split that Scene 4 pulls back from.
 */
const Pick: React.FC<{ duration: number; voE: number }> = ({ duration, voE }) => {
  const frame = useCurrentFrame();
  const manu = useShot("s3_pick_manu");
  const m = useMarker();
  const local = (shotMarker: number) => shotMarker - manu.from;
  const fl = focusBoxes("left");
  const fr = focusBoxes("right");
  const equalAt = Math.max(60, duration - 22);
  const { left, right } = useSplitLayout(
    [
      { at: 0, left: fr.left, right: fr.right },
      { at: 2, left: fl.left, right: fl.right },
      { at: equalAt, left: SPLIT_LEFT, right: SPLIT_RIGHT },
    ],
    frame,
  );
  const pts = SHOTS.s3_pick_manu.points!;
  const preview = local(m("s3_pick_manu", "previewClick"));
  const choose = local(m("s3_pick_manu", "chooseClick"));
  const labelIn = Math.max(14, voE + 30);
  return (
    <>
      <StageBg />
      <Pane shot="s3_pick_sam" box={right} accent={PLAYERS.sam.color} chrome={1}>
        <PlayerChip player="sam" inAt={-30} style={{ left: 24, top: 24 }} scale={right.w < 800 ? 0.8 : 1} />
      </Pane>
      <Pane
        shot="s3_pick_manu"
        box={left}
        accent={PLAYERS.manu.color}
        chrome={1}
        footageChildren={
          <>
            <Sequence from={preview} layout="none">
              <ClickRing at={0} x={pts.previewClick.x} y={pts.previewClick.y} />
            </Sequence>
            <Sequence from={choose} layout="none">
              <ClickRing at={0} x={pts.chooseClick.x} y={pts.chooseClick.y} />
            </Sequence>
          </>
        }
      >
        <PlayerChip player="manu" inAt={-30} style={{ left: 24, top: 24 }} scale={left.w < 800 ? 0.8 : 1} />
      </Pane>
      <PlateLabel text="Each option: its own Archil sandbox fork" inAt={labelIn} outAt={equalAt - 4} style={{ left: fl.left.x + 24, top: fl.left.y - 78 }} />
      <Sfx name="whoosh" at={2} db={-5} />
      <Sfx name="tick" at={preview} />
      <Sfx name="pop" at={choose} db={-3} />
      <Sfx name="whoosh" at={equalAt} db={-6} />
    </>
  );
};

const Inner: React.FC = () => {
  const join = useSegment("join");
  const split = useSegment("split");
  const pick = useSegment("pick");
  const m = useMarker();
  const vo = useVoAt("s3");
  const pts = SHOTS.s3_invite.points!;
  const invite = useShot("s3_invite");
  // Focus swap on "While my agent works"; the split stays on Sam until the pick segment, which
  // pushes back to Manu's options tray and ends on equal panes (SPLIT_LEFT/RIGHT), where Scene 4
  // pulls back from.
  const swapAt = Math.max(60, vo("vo-03c", split.from + 200) - split.from - 6);
  return (
    <>
      <ShotSequence shot="s3_invite">
        <Sequence from={m("s3_invite", "shareClick") - invite.from} layout="none">
          <ClickRing at={0} x={pts.shareClick.x} y={pts.shareClick.y} />
        </Sequence>
        <Sequence from={m("s3_invite", "copyClick") - invite.from} layout="none">
          <ClickRing at={0} x={pts.copyClick.x} y={pts.copyClick.y} />
        </Sequence>
      </ShotSequence>
      <Sfx name="tick" at={m("s3_invite", "shareClick")} />
      <Sfx name="tick" at={m("s3_invite", "copyClick")} />
      <ShotSequence shot="s3_join" />
      <Sfx name="pop" at={m("s3_join", "samAppears")} />
      <Kicker text="Two players, two agents" inAt={join.from + 4} outAt={join.from + 66} />
      <Sequence from={split.from} durationInFrames={split.durationInFrames} name="Split">
        <Split swapAt={swapAt} samOutAt={split.durationInFrames - 4} voB={vo("vo-03b", split.from + 60) - split.from} />
      </Sequence>
      <Sequence from={pick.from} durationInFrames={pick.durationInFrames} name="Pick (alternatives)">
        <Pick duration={pick.durationInFrames} voE={vo("vo-03e", pick.from) - pick.from} />
      </Sequence>
    </>
  );
};

export const Scene3Multiplayer: React.FC = () => (
  <SceneShell scene="s3">
    <Inner />
  </SceneShell>
);
