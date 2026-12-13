/**
 * Procedural clip evaluation on the client (procgen `AnimationClip` data: rotate / swing / spin /
 * move / bob / pulse tracks applied as deltas on each part's rest pose). Kept dependency-free so the
 * engine bundle does not pull in the procgen generators. Mirrors `evaluateClip` in procgen.
 */
import type { AnimationClipData, AnimationSet, Vec3 } from "./sources";

export type Quat = [number, number, number, number];

export interface PartPose {
  translation: Vec3;
  rotation: Quat;
  scale: Vec3;
}

interface Track {
  part: string;
  type: "rotate" | "swing" | "spin" | "move" | "bob" | "pulse";
  axis?: Vec3;
  times?: number[];
  anglesDeg?: number[];
  offsets?: Vec3[];
  amplitudeDeg?: number;
  amplitude?: number | Vec3;
  period?: number;
  phase?: number;
  offsetDeg?: number;
}

const TWO_PI = Math.PI * 2;

function interp1(times: readonly number[], values: readonly number[], t: number): number {
  if (!times.length) return 0;
  if (t <= (times[0] as number)) return values[0] as number;
  for (let i = 1; i < times.length; i++) {
    const b = times[i] as number;
    if (t <= b) {
      const a = times[i - 1] as number;
      const k = b > a ? (t - a) / (b - a) : 1;
      return (values[i - 1] as number) + ((values[i] as number) - (values[i - 1] as number)) * k;
    }
  }
  return values[values.length - 1] as number;
}

export function axisAngle(axis: Vec3, rad: number): Quat {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const s = Math.sin(rad / 2) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(rad / 2)];
}

export function qmul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function angleDeg(tr: Track, t: number): number | null {
  switch (tr.type) {
    case "rotate":
      return interp1(tr.times ?? [], tr.anglesDeg ?? [], t);
    case "swing":
      return (tr.offsetDeg ?? 0) + (tr.amplitudeDeg ?? 0) * Math.sin(TWO_PI * (t / (tr.period ?? 1) + (tr.phase ?? 0)));
    case "spin":
      return (360 * t) / (tr.period ?? 1);
    default:
      return null;
  }
}

/** Clip time for `t` seconds of playback (loops wrap, one-shots clamp). */
export function clipTime(clip: AnimationClipData, t: number): number {
  return clip.loop ? t - Math.floor(t / clip.duration) * clip.duration : Math.max(0, Math.min(t, clip.duration));
}

/** Pose of every part the clip touches at playback time `t`. */
export function evaluateClip(clip: AnimationClipData, rest: AnimationSet["rest"], t: number): Map<string, PartPose> {
  const time = clipTime(clip, t);
  const out = new Map<string, PartPose>();
  for (const raw of clip.tracks) {
    const tr = raw as Track;
    let base = out.get(tr.part);
    if (!base) {
      const r = rest[tr.part];
      base = r ? { translation: [...r.translation] as Vec3, rotation: [...r.rotation] as Quat, scale: [...r.scale] as Vec3 } : { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
      out.set(tr.part, base);
    }
    const ang = angleDeg(tr, time);
    if (ang !== null && tr.axis) {
      base.rotation = qmul(base.rotation, axisAngle(tr.axis, (ang * Math.PI) / 180));
      continue;
    }
    if (tr.type === "move") {
      const offs = tr.offsets ?? [];
      const times = tr.times ?? [];
      for (let d = 0; d < 3; d++) base.translation[d] = (base.translation[d] as number) + interp1(times, offs.map((o) => o[d] as number), time);
    } else if (tr.type === "bob") {
      const s = Math.sin(TWO_PI * (time / (tr.period ?? 1) + (tr.phase ?? 0)));
      const a = (tr.amplitude ?? [0, 0, 0]) as Vec3;
      for (let d = 0; d < 3; d++) base.translation[d] = (base.translation[d] as number) + (a[d] as number) * s;
    } else if (tr.type === "pulse") {
      const s = 1 + ((tr.amplitude as number) ?? 0) * Math.sin(TWO_PI * (time / (tr.period ?? 1) + (tr.phase ?? 0)));
      base.scale = [base.scale[0] * s, base.scale[1] * s, base.scale[2] * s];
    }
  }
  return out;
}

/** Parts touched by any clip of the set (they are reset to rest when a clip stops). */
export function animatedParts(set: AnimationSet): Set<string> {
  const s = new Set<string>();
  for (const c of set.clips) for (const t of c.tracks) s.add((t as Track).part);
  return s;
}
