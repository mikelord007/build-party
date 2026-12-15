// Pure timeline maths shared by the compositions and the Node scripts (check-assets, render).
// Inputs: the config files + which media exist + measured voiceover lengths.

import { CLIPS, SHOTS, type ClipId, type ShotId } from "../config/media";
import { NARRATION, type VoLine } from "../config/narration";
import { FPS, SCENES, SCENE_ORDER, type SceneId } from "../config/timeline";

export type Manifest = {
  recordings: Record<string, { durationSec: number | null; width: number | null; height: number | null; error: string | null }>;
  voiceover: Record<string, { file: string; durationSec: number | null; error: string | null }>;
  music: { file: string; durationSec: number | null; bpm: number | null; error: string | null } | null;
  sfx: Record<string, string>;
};

export type ResolvedVo = VoLine & {
  present: boolean;
  file: string | null;
  /** Scene-local start frame. */
  from: number;
  durationInFrames: number;
};

export type ResolvedSegment = { id: string; from: number; durationInFrames: number };

export type ResolvedScene = {
  id: SceneId;
  title: string;
  /** Global start frame in the full film. */
  start: number;
  durationInFrames: number;
  segments: Record<string, ResolvedSegment>;
  vo: ResolvedVo[];
  /** Frames this scene overlaps the previous one (fade transitions only). */
  overlapIn: number;
};

export type ResolvedShot = {
  id: ShotId;
  clip: ClipId;
  scene: SceneId | null;
  /** Scene-local start frame (0 for infra shots, which place themselves). */
  from: number;
  durationInFrames: number;
  /** Source seconds actually used, after the clip's sync offset. */
  sourceInSec: number;
  sourceEndSec: number;
  present: boolean;
  file: string;
  /** Measured length of the recording, when present. */
  clipDurationSec: number | null;
};

export type Timeline = {
  fps: number;
  totalFrames: number;
  scenes: Record<SceneId, ResolvedScene>;
  shots: Record<ShotId, ResolvedShot>;
  missingClips: ClipId[];
  usedClips: ClipId[];
};

const GAP_SEC = 0.25;

const f = (sec: number) => Math.round(sec * FPS);

export const resolveTimeline = (manifest: Manifest, voDurations: Record<string, number> = {}): Timeline => {
  const scenes = {} as Record<SceneId, ResolvedScene>;
  let cursor = 0;

  for (const id of SCENE_ORDER) {
    const def = SCENES[id];
    // Voiceover layout
    const lines = NARRATION.filter((l) => l.scene === id);
    const vo: ResolvedVo[] = [];
    let prevEnd = 0;
    for (const line of lines) {
      const entry = manifest.voiceover[line.id];
      const measured = voDurations[line.id] ?? entry?.durationSec ?? null;
      const present = Boolean(entry && measured);
      const dur = present ? (measured as number) : line.estSec;
      const startSec = Math.max(line.atSec, prevEnd > 0 ? prevEnd + GAP_SEC : 0);
      vo.push({
        ...line,
        present,
        file: present ? entry!.file : null,
        from: f(startSec),
        durationInFrames: Math.max(1, Math.ceil(dur * FPS)),
      });
      prevEnd = startSec + dur;
    }
    // Segment layout with stretch
    const baseFrames = def.segments.map((s) => f(s.sec));
    const base = baseFrames.reduce((a, b) => a + b, 0);
    const required = vo.length ? f(prevEnd + def.tailSec) : 0;
    const extra = Math.max(0, required - base);
    const flexIdx = def.segments.map((s, i) => (s.flex ? i : -1)).filter((i) => i >= 0);
    const targets = flexIdx.length ? flexIdx : [def.segments.length - 1];
    const segFrames = [...baseFrames];
    targets.forEach((i, k) => {
      segFrames[i] += Math.floor(extra / targets.length) + (k < extra % targets.length ? 1 : 0);
    });
    const segments: Record<string, ResolvedSegment> = {};
    let acc = 0;
    def.segments.forEach((s, i) => {
      segments[s.id] = { id: s.id, from: acc, durationInFrames: segFrames[i] };
      acc += segFrames[i];
    });
    const overlapIn = def.transitionIn.kind === "fade" && id !== SCENE_ORDER[0] ? def.transitionIn.frames : 0;
    const start = cursor - overlapIn;
    scenes[id] = { id, title: def.title, start, durationInFrames: acc, segments, vo, overlapIn };
    cursor = start + acc;
  }

  // Shots
  const shots = {} as Record<ShotId, ResolvedShot>;
  const sceneOfShot = (sid: ShotId): SceneId | null => {
    for (const id of SCENE_ORDER) if (SCENES[id].shots[sid]) return id;
    return null;
  };
  const resolveShot = (sid: ShotId, depth = 0): ResolvedShot => {
    if (shots[sid]) return shots[sid];
    if (depth > 10) throw new Error(`Shot continuation loop at ${sid}`);
    const shot = SHOTS[sid];
    const clip = CLIPS[shot.clip];
    const scene = sceneOfShot(sid);
    let from = 0;
    let durationInFrames = f(shot.plannedSec ?? 3);
    if (scene) {
      const [a, b] = SCENES[scene].shots[sid]!;
      const sa = scenes[scene].segments[a];
      const sb = scenes[scene].segments[b];
      if (!sa || !sb) throw new Error(`Shot ${sid}: unknown segment ${a} or ${b} in ${scene}`);
      from = sa.from;
      durationInFrames = sb.from + sb.durationInFrames - sa.from;
    }
    let inSec = shot.inSec ?? 0;
    if (shot.continues) {
      const prev = resolveShot(shot.continues, depth + 1);
      inSec = prev.sourceEndSec - clip.syncOffsetSec + (shot.continuesGapSec ?? 0);
    }
    const sourceInSec = inSec + clip.syncOffsetSec;
    const sourceEndSec = sourceInSec + (durationInFrames / FPS) * shot.rate;
    const rec = manifest.recordings[clip.file];
    const resolved: ResolvedShot = {
      id: sid,
      clip: shot.clip,
      scene,
      from,
      durationInFrames,
      sourceInSec,
      sourceEndSec,
      present: Boolean(rec && rec.durationSec),
      file: clip.file,
      clipDurationSec: rec?.durationSec ?? null,
    };
    shots[sid] = resolved;
    return resolved;
  };
  (Object.keys(SHOTS) as ShotId[]).forEach((s) => resolveShot(s));

  const usedClips = [...new Set(Object.values(shots).map((s) => s.clip))];
  const missingClips = (Object.keys(CLIPS) as ClipId[]).filter((c) => !manifest.recordings[CLIPS[c].file]?.durationSec);

  return { fps: FPS, totalFrames: cursor, scenes, shots, missingClips, usedClips };
};

/** Global voiceover intervals [from, to) in frames, for ducking. */
export const globalVoIntervals = (t: Timeline): Array<[number, number]> =>
  SCENE_ORDER.flatMap((id) => t.scenes[id].vo.map((v) => [t.scenes[id].start + v.from, t.scenes[id].start + v.from + v.durationInFrames] as [number, number]));

/** Seconds of source footage each clip must have (max over the shots that use it). */
export const requiredClipSeconds = (t: Timeline): Record<ClipId, { requiredSec: number; shots: ShotId[] }> => {
  const out = {} as Record<ClipId, { requiredSec: number; shots: ShotId[] }>;
  for (const s of Object.values(t.shots)) {
    const cur = out[s.clip] ?? { requiredSec: 0, shots: [] };
    cur.requiredSec = Math.max(cur.requiredSec, s.sourceEndSec);
    cur.shots.push(s.id);
    out[s.clip] = cur;
  }
  return out;
};
