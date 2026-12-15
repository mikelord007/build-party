import React from "react";
import { Sequence } from "remotion";
import type { InfraVoCue } from "../components/infraContract";
import { InfraSequence } from "../infra";
import { useScene, useSegment } from "../timeline/context";
import { SceneShell } from "./common";

/** Voiceover cues of a scene re-based to a segment's start (for the infra components). */
export const useInfraCues = (segment: string): InfraVoCue[] => {
  const s = useScene();
  const seg = useSegment(segment);
  return s.vo
    .filter((v) => v.from + v.durationInFrames > seg.from && v.from < seg.from + seg.durationInFrames)
    .map((v) => ({ id: v.id, text: v.text, from: v.from - seg.from, durationInFrames: v.durationInFrames, present: v.present }));
};

const Inner: React.FC = () => {
  const seg = useSegment("infra");
  const cues = useInfraCues("infra");
  return (
    <Sequence from={seg.from} durationInFrames={seg.durationInFrames} name="InfraSequence">
      <InfraSequence durationInFrames={seg.durationInFrames} vo={cues} />
    </Sequence>
  );
};

export const Scene4Infra: React.FC = () => (
  <SceneShell scene="s4">
    <Inner />
  </SceneShell>
);
