import React from "react";
import { Video } from "@remotion/media";
import { Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { CLIPS, SHOTS, type ShotId } from "../config/media";
import { AUDIO, dbToGain } from "../config/timeline";
import { useSceneId, useShot, useTimeline } from "../timeline/context";
import { cameraAt, cameraTransform, SRC_H, SRC_W } from "./camera";
import { MissingFootage } from "./MissingFootage";
import { SpeedBadge } from "./SpeedBadge";

export type FootageProps = {
  shot: ShotId;
  /** Box size in px. The footage covers it (16:9 source, cover fit). */
  width: number;
  height: number;
  /** Corner radius of the box. */
  radius?: number;
  /** Apply the shot's zoom keyframes / drift (default true). */
  camera?: boolean;
  /** Show the automatic "sped up" badge (default true). Turn off in splits that show one shared badge. */
  speedBadge?: boolean;
  /** Mute regardless of config. */
  muted?: boolean;
  /** Optional overlay rendered in the footage's coordinate space (source px), e.g. click rings. */
  children?: React.ReactNode;
  style?: React.CSSProperties;
};

/**
 * A recording (or its placeholder) in a w x h box. Frame 0 of the enclosing Sequence is the
 * first frame of the shot. Safe to use from any component, including src/infra.
 */
export const Footage: React.FC<FootageProps> = ({ shot, width, height, radius = 0, camera = true, speedBadge = true, muted, children, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const r = useShot(shot);
  const t = useTimeline();
  const sceneId = useSceneId();
  const cfg = SHOTS[shot];
  const clip = CLIPS[cfg.clip];
  const tSec = frame / fps;
  const cam = cameraAt(camera ? cfg.zoom : undefined, tSec, r.durationInFrames / fps, Boolean(cfg.locked) || !camera);
  const tr = cameraTransform(cam, width, height, cfg.crop);

  // Game-audio bus: ducked while this scene's voiceover plays.
  let gain = 0;
  if (!muted && clip.gameAudio && cfg.volume > 0) {
    let underVo = false;
    if (sceneId) {
      const scene = t.scenes[sceneId];
      const sceneFrame = frame + r.from;
      underVo = scene.vo.some((v) => sceneFrame >= v.from - 6 && sceneFrame < v.from + v.durationInFrames + 12);
    }
    gain = cfg.volume * dbToGain(underVo ? AUDIO.gameDuckedDb : AUDIO.gameAloneDb);
  }

  const sceneLabel = r.scene ? `Scene ${r.scene.slice(1)}  ·  ${shot}` : shot;
  const globalFrom = r.scene ? t.scenes[r.scene].start + r.from : null;

  return (
    <div style={{ position: "relative", width, height, overflow: "hidden", borderRadius: radius, background: "#000", ...style }}>
      {r.present ? (
        <div style={{ position: "absolute", left: 0, top: 0, width: SRC_W, height: SRC_H, transformOrigin: "0 0", transform: tr.transform }}>
          <Video
            src={staticFile(`recordings/${clip.file}`)}
            trimBefore={Math.round(r.sourceInSec * fps)}
            playbackRate={cfg.rate}
            volume={gain}
            muted={gain === 0}
            style={{ width: SRC_W, height: SRC_H }}
            objectFit="cover"
          />
          {children}
        </div>
      ) : (
        <MissingFootage
          shot={shot}
          w={width}
          h={height}
          frame={frame}
          durationInFrames={r.durationInFrames}
          transform={tr.transform}
          globalFrom={globalFrom}
          sceneLabel={sceneLabel}
          sourceInSec={r.sourceInSec}
          sourceEndSec={r.sourceEndSec}
          radius={radius}
        />
      )}
      {!r.present && children ? (
        <div style={{ position: "absolute", left: 0, top: 0, width: SRC_W, height: SRC_H, transformOrigin: "0 0", transform: tr.transform }}>{children}</div>
      ) : null}
      {speedBadge && cfg.rate > 1.25 ? <SpeedBadge rate={cfg.rate} compact={width < 1400} /> : null}
    </div>
  );
};

/** Places a shot on the scene timeline using its resolved segments. */
export const ShotSequence: React.FC<Omit<FootageProps, "width" | "height"> & { width?: number; height?: number }> = (props) => {
  const r = useShot(props.shot);
  return (
    <Sequence from={r.from} durationInFrames={r.durationInFrames} name={props.shot} layout="none">
      <Footage width={1920} height={1080} {...props} />
    </Sequence>
  );
};
