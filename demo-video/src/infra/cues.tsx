// Voiceover cues for the infra sequences. Inside the film the scene passes `vo`; in the standalone
// preview compositions we derive the same cues from the resolved timeline and also play the
// narration, so previews can be judged with sound.

import React, { useMemo } from "react";
import { Audio } from "@remotion/media";
import { Sequence, staticFile } from "remotion";
import type { InfraVoCue } from "../components/infraContract";
import { AUDIO, dbToGain, type SceneId } from "../config/timeline";
import { useTimeline } from "../timeline/context";
import type { Cue } from "./geom";

export const useCues = (vo: InfraVoCue[] | undefined, scene: SceneId, segment: string | null): { cues: Cue[]; standalone: boolean } => {
  const t = useTimeline();
  return useMemo(() => {
    if (vo) return { cues: vo, standalone: false };
    const s = t.scenes[scene];
    const seg = segment ? s.segments[segment] : { from: 0, durationInFrames: s.durationInFrames };
    const cues = s.vo
      .filter((v) => v.from + v.durationInFrames > seg.from && v.from < seg.from + seg.durationInFrames)
      .map((v) => ({ id: v.id, text: v.text, from: v.from - seg.from, durationInFrames: v.durationInFrames, present: v.present, file: v.file }));
    return { cues, standalone: true };
  }, [vo, t, scene, segment]);
};

/** Narration for standalone previews only (the film's scenes play their own voiceover). */
export const StandaloneVo: React.FC<{ cues: Cue[]; enabled: boolean }> = ({ cues, enabled }) => {
  if (!enabled) return null;
  return (
    <>
      {cues
        .filter((c) => c.present && c.file)
        .map((c) => (
          <Sequence key={c.id} from={Math.max(0, c.from)} durationInFrames={c.durationInFrames + 15 + Math.min(0, c.from)} layout="none" name={`VO ${c.id}`}>
            <Audio src={staticFile(`voiceover/${c.file}`)} trimBefore={Math.max(0, -c.from)} volume={dbToGain(AUDIO.voDb)} />
          </Sequence>
        ))}
    </>
  );
};
