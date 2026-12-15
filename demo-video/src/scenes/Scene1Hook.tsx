import React from "react";
import { Sfx } from "../components/AudioMix";
import { ShotSequence } from "../components/Footage";
import { useSegment } from "../timeline/context";
import { SceneShell } from "./common";

// Kart at full tilt, SMASH CUT to the tractor crawling past the castle (music stops dead).
const Inner: React.FC = () => {
  const tractor = useSegment("tractor");
  return (
    <>
      <ShotSequence shot="s1_kart" />
      <ShotSequence shot="s1_tractor" />
      <Sfx name="tape-stop" at={tractor.from - 2} db={-2} />
      <Sfx name="thud" at={tractor.from} />
      <Sfx name="tick" at={tractor.from + tractor.durationInFrames - 14} db={-4} />
    </>
  );
};

export const Scene1Hook: React.FC = () => (
  <SceneShell scene="s1">
    <Inner />
  </SceneShell>
);
