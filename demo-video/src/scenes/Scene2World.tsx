import React from "react";
import { AbsoluteFill, Sequence } from "remotion";
import { SHOTS } from "../config/media";
import { Sfx } from "../components/AudioMix";
import { ShotSequence } from "../components/Footage";
import { LogoSting } from "../components/LogoSting";
import { BlockWipe, Scrim } from "../components/Stage";
import { ClickRing, PromptHighlight } from "../components/Stickers";
import { C } from "../theme";
import { useSegment, useShot } from "../timeline/context";
import { SceneShell, useMarker } from "./common";

const Inner: React.FC = () => {
  const logo = useSegment("logo");
  const home = useSegment("home");
  const homeShot = useShot("s2_home");
  const m = useMarker();
  const click = SHOTS.s2_home.points!.createClick;
  return (
    <>
      <ShotSequence shot="s2_tractor" />
      {/* Logo over the still-crawling tractor */}
      <Sequence from={logo.from} durationInFrames={logo.durationInFrames + 8} name="Logo sting">
        <Scrim at={0} to={0.55} />
        <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
          <LogoSting at={4} height={220} />
        </AbsoluteFill>
        <Sfx name="snap" at={16} />
        <Sfx name="pop" at={20} db={-4} />
      </Sequence>
      <ShotSequence shot="s2_home">
        <Sequence from={m("s2_home", "createClick") - homeShot.from} layout="none">
          <ClickRing at={0} x={click.x} y={click.y} />
        </Sequence>
      </ShotSequence>
      <Sfx name="tick" at={m("s2_home", "createClick")} />
      <PromptHighlight
        kicker="The prompt"
        text="A tropical island with a fishing village and a kart race."
        keyWords="kart race."
        dot={C.coral}
        inAt={m("s2_home", "promptIn")}
        outAt={m("s2_home", "promptOut")}
        style={{ left: 0, right: 0, top: 130, display: "flex", justifyContent: "center" }}
      />
      <ShotSequence shot="s2_generate" />
      <BlockWipe at={home.from - 7} />
      <Sfx name="whoosh" at={home.from - 7} />
    </>
  );
};

export const Scene2World: React.FC = () => (
  <SceneShell scene="s2">
    <Inner />
  </SceneShell>
);
