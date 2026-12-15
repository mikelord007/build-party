import React from "react";
import { Audio } from "@remotion/media";
import { Sequence, staticFile, useCurrentFrame } from "remotion";
import { AUDIO, dbToGain, SCENE_ORDER, type SceneId } from "../config/timeline";
import { manifest, useScene } from "../timeline/context";
import { globalVoIntervals, type Timeline } from "../timeline/resolve";

// ---------------------------------------------------------------- voiceover (per scene)
export const SceneVoiceover: React.FC<{ scene: SceneId }> = ({ scene }) => {
  const s = useScene(scene);
  return (
    <>
      {s.vo
        .filter((v) => v.present && v.file)
        .map((v) => (
          <Sequence key={v.id} from={v.from} durationInFrames={v.durationInFrames + 15} name={`VO ${v.id}`} layout="none">
            <Audio src={staticFile(`voiceover/${v.file}`)} volume={dbToGain(AUDIO.voDb)} />
          </Sequence>
        ))}
    </>
  );
};

// ---------------------------------------------------------------- SFX
export type SfxName = "tick" | "pop" | "snap" | "whoosh" | "thud" | "draw" | "tape-stop";

/** A one-shot sound effect at a scene-local frame. Silent if the file is missing. */
export const Sfx: React.FC<{ name: SfxName; at: number; db?: number }> = ({ name, at, db = 0 }) => {
  const file = manifest.sfx[name];
  if (!file) return null;
  return (
    <Sequence from={Math.round(at)} durationInFrames={20} name={`SFX ${name}`} layout="none">
      <Audio src={staticFile(`sfx/${file}`)} volume={dbToGain(AUDIO.sfxDb + db)} />
    </Sequence>
  );
};

// ---------------------------------------------------------------- music bed with ducking
const musicTargetDb = (t: Timeline, frame: number, vo: Array<[number, number]>) => {
  const fps = t.fps;
  const sceneAt = (id: SceneId) => t.scenes[id];
  for (const [id, a, b] of AUDIO.musicStops) {
    const s = sceneAt(id);
    if (frame >= s.start + a * fps && frame < s.start + Math.min(b * fps, s.durationInFrames)) return -120;
  }
  const attack = AUDIO.duckAttackSec * fps;
  const release = AUDIO.duckReleaseSec * fps;
  const underVo = vo.some(([a, b]) => frame >= a - attack && frame < b + release);
  const full = AUDIO.musicFull.some(([id, a, b]) => {
    const s = sceneAt(id);
    return frame >= s.start + a * fps && frame < s.start + b * fps;
  });
  if (full) return underVo ? AUDIO.musicDuckedDb + 8 : -1;
  return underVo ? AUDIO.musicDuckedDb : AUDIO.musicAloneDb;
};

const mergeIntervals = (iv: Array<[number, number]>, gap: number) => {
  const sorted = [...iv].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const cur of sorted) {
    const last = out[out.length - 1];
    if (last && cur[0] - last[1] <= gap) last[1] = Math.max(last[1], cur[1]);
    else out.push([...cur] as [number, number]);
  }
  return out;
};

export const MusicBed: React.FC<{ timeline: Timeline }> = ({ timeline }) => {
  const frame = useCurrentFrame();
  if (!manifest.music) return null;
  const vo = mergeIntervals(globalVoIntervals(timeline), AUDIO.mergeGapSec * timeline.fps);
  // Smooth the target over the previous 6 frames (attack/release without zipper noise).
  let sum = 0;
  const win = 6;
  for (let i = 0; i < win; i++) sum += dbToGain(musicTargetDb(timeline, frame - i, vo));
  let gain = sum / win;
  const fadeOut = AUDIO.musicFadeOutSec * timeline.fps;
  const end = timeline.totalFrames;
  if (frame > end - fadeOut) gain *= Math.max(0, (end - frame) / fadeOut);
  return (
    <Audio
      src={staticFile(`music/${manifest.music.file}`)}
      trimBefore={Math.round(AUDIO.musicStartSec * timeline.fps)}
      volume={gain}
      loop
      name="Music"
    />
  );
};

export const sceneIds = SCENE_ORDER;
