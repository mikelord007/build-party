import { ALL_FORMATS, Input, UrlSource } from "mediabunny";
import { staticFile, type CalculateMetadataFunction } from "remotion";
import type { SceneId } from "../config/timeline";
import { manifest } from "./context";
import { resolveTimeline } from "./resolve";

export type FilmProps = { voDurations: Record<string, number> };
export type SceneProps = FilmProps;

// Per the Remotion skills (get-audio-duration): measure each voiceover file with Mediabunny so
// scene timing follows the real narration. Falls back to the manifest's Node-side measurement.
const getAudioDuration = async (src: string) => {
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(src) });
  try {
    return await input.computeDuration();
  } finally {
    input.dispose();
  }
};

export const measureVoiceover = async (): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  await Promise.all(
    Object.entries(manifest.voiceover).map(async ([id, v]) => {
      try {
        out[id] = await getAudioDuration(staticFile(`voiceover/${v.file}`));
      } catch {
        if (v.durationSec) out[id] = v.durationSec;
      }
    }),
  );
  return out;
};

export const calculateFilmMetadata: CalculateMetadataFunction<FilmProps> = async ({ props }) => {
  const voDurations = await measureVoiceover();
  const t = resolveTimeline(manifest, voDurations);
  return {
    durationInFrames: t.totalFrames,
    props: { ...props, voDurations },
    defaultOutName: "build-party-demo",
    defaultCodec: "h264",
  };
};

export const sceneMetadata =
  (scene: SceneId): CalculateMetadataFunction<SceneProps> =>
  async ({ props }) => {
    const voDurations = await measureVoiceover();
    const t = resolveTimeline(manifest, voDurations);
    return { durationInFrames: t.scenes[scene].durationInFrames, props: { ...props, voDurations } };
  };

export const infraMetadata =
  (scene: SceneId, segment: string | null): CalculateMetadataFunction<SceneProps> =>
  async ({ props }) => {
    const voDurations = await measureVoiceover();
    const t = resolveTimeline(manifest, voDurations);
    const s = t.scenes[scene];
    return { durationInFrames: segment ? s.segments[segment].durationInFrames : s.durationInFrames, props: { ...props, voDurations } };
  };
