/**
 * Procedural animation clips as data: which part, which channel, keyframes or periodic function
 * parameters. Clients can evaluate them directly ({@link evaluateClip}) or use the baked glTF
 * keyframe channels written by `buildToGlb` ({@link sampleClip}). Deltas are applied on top of each
 * part's rest pose (rotation: rest * delta; translation: rest + delta; scale: rest * delta).
 */
import { z } from "zod";
import { DEG, sin } from "../util/dmath.js";
import { qAxisAngle, qClean, qMul, type Q } from "../mesh/matrix.js";
import type { V3 } from "../mesh/types.js";

const Axis = z.tuple([z.number(), z.number(), z.number()]);

export const AnimTrack = z.discriminatedUnion("type", [
  /** Keyframed angle (degrees) about `axis`. */
  z.strictObject({ part: z.string(), type: z.literal("rotate"), axis: Axis, times: z.array(z.number().min(0)), anglesDeg: z.array(z.number()) }),
  /** Periodic swing: angle = offset + amplitude * sin(2 pi (t / period + phase)). */
  z.strictObject({ part: z.string(), type: z.literal("swing"), axis: Axis, amplitudeDeg: z.number(), period: z.number().gt(0), phase: z.number().default(0), offsetDeg: z.number().default(0) }),
  /** Continuous rotation, one turn per period (direction by sign of period). */
  z.strictObject({ part: z.string(), type: z.literal("spin"), axis: Axis, period: z.number().refine((v) => v !== 0) }),
  /** Keyframed translation offsets. */
  z.strictObject({ part: z.string(), type: z.literal("move"), times: z.array(z.number().min(0)), offsets: z.array(Axis) }),
  /** Periodic translation: offset = amplitude * sin(2 pi (t / period + phase)). */
  z.strictObject({ part: z.string(), type: z.literal("bob"), amplitude: Axis, period: z.number().gt(0), phase: z.number().default(0) }),
  /** Periodic uniform scale: s = 1 + amplitude * sin(...). */
  z.strictObject({ part: z.string(), type: z.literal("pulse"), amplitude: z.number(), period: z.number().gt(0), phase: z.number().default(0) }),
]);
export type AnimTrack = z.input<typeof AnimTrack>;

export const AnimationClip = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  description: z.string().max(200).optional(),
  duration: z.number().gt(0),
  loop: z.boolean(),
  tracks: z.array(AnimTrack).min(1),
});
export type AnimationClip = z.input<typeof AnimationClip>;

export interface RestPose {
  translation: V3;
  rotation: Q;
  scale: V3;
}

export interface TrackSample {
  rotation?: Q;
  translation?: V3;
  scale?: V3;
}

const TWO_PI = 6.283185307179586;

function trackAngleDeg(tr: AnimTrack, t: number): number | null {
  switch (tr.type) {
    case "rotate":
      return interp1(tr.times, tr.anglesDeg, t);
    case "swing":
      return (tr.offsetDeg ?? 0) + tr.amplitudeDeg * sin(TWO_PI * (t / tr.period + (tr.phase ?? 0)));
    case "spin":
      return (360 * t) / tr.period;
    default:
      return null;
  }
}

function interp1(times: readonly number[], values: readonly number[], t: number): number {
  if (times.length === 0) return 0;
  if (t <= times[0]!) return values[0]!;
  for (let i = 1; i < times.length; i++) {
    if (t <= times[i]!) {
      const a = times[i - 1]!, b = times[i]!;
      const k = b > a ? (t - a) / (b - a) : 1;
      return values[i - 1]! + (values[i]! - values[i - 1]!) * k;
    }
  }
  return values[values.length - 1]!;
}

/** Evaluate one track at time t as a delta from rest. */
export function evaluateTrack(tr: AnimTrack, t: number): TrackSample {
  const ang = trackAngleDeg(tr, t);
  if (ang !== null && "axis" in tr) return { rotation: qAxisAngle(tr.axis, ang * DEG) };
  switch (tr.type) {
    case "move": {
      const xs = tr.offsets.map((o) => o[0]), ys = tr.offsets.map((o) => o[1]), zs = tr.offsets.map((o) => o[2]);
      return { translation: [interp1(tr.times, xs, t), interp1(tr.times, ys, t), interp1(tr.times, zs, t)] };
    }
    case "bob": {
      const s = sin(TWO_PI * (t / tr.period + (tr.phase ?? 0)));
      return { translation: [tr.amplitude[0] * s, tr.amplitude[1] * s, tr.amplitude[2] * s] };
    }
    case "pulse": {
      const s = 1 + tr.amplitude * sin(TWO_PI * (t / tr.period + (tr.phase ?? 0)));
      return { scale: [s, s, s] };
    }
    default:
      return {};
  }
}

/** Pose of every animated part at time t (rest pose composed with all its tracks). */
export function evaluateClip(clip: AnimationClip, rest: Readonly<Record<string, RestPose>>, t: number): Record<string, RestPose> {
  const time = clip.loop ? t - Math.floor(t / clip.duration) * clip.duration : Math.min(t, clip.duration);
  const out: Record<string, RestPose> = {};
  for (const tr of clip.tracks) {
    const base = out[tr.part] ?? clonePose(rest[tr.part] ?? { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
    const d = evaluateTrack(tr, time);
    if (d.rotation) base.rotation = qClean(qMul(base.rotation, d.rotation));
    if (d.translation) base.translation = [base.translation[0] + d.translation[0], base.translation[1] + d.translation[1], base.translation[2] + d.translation[2]];
    if (d.scale) base.scale = [base.scale[0] * d.scale[0], base.scale[1] * d.scale[1], base.scale[2] * d.scale[2]];
    out[tr.part] = base;
  }
  return out;
}

function clonePose(p: RestPose): RestPose {
  return { translation: [...p.translation] as V3, rotation: [...p.rotation] as Q, scale: [...p.scale] as V3 };
}

export interface SampledChannel {
  part: string;
  path: "translation" | "rotation" | "scale";
  times: number[];
  values: number[];
}

/** Bake a clip to absolute keyframe channels (glTF LINEAR), one channel per part and path. */
export function sampleClip(clip: AnimationClip, rest: Readonly<Record<string, RestPose>>): SampledChannel[] {
  // Key count: enough for smooth sines and <= 45 degree steps for spins.
  let steps = 8;
  for (const tr of clip.tracks) {
    if (tr.type === "rotate" || tr.type === "move") steps = Math.max(steps, tr.times.length * 4);
    else steps = Math.max(steps, Math.ceil((clip.duration / Math.abs(tr.period)) * (tr.type === "spin" ? 8 : 12)));
  }
  steps = Math.min(steps, 240);
  const times: number[] = [];
  for (let i = 0; i <= steps; i++) times.push(Math.round(((clip.duration * i) / steps) * 1e5) / 1e5);
  const parts = new Map<string, Set<SampledChannel["path"]>>();
  for (const tr of clip.tracks) {
    const set = parts.get(tr.part) ?? new Set();
    if (tr.type === "rotate" || tr.type === "swing" || tr.type === "spin") set.add("rotation");
    else if (tr.type === "pulse") set.add("scale");
    else set.add("translation");
    parts.set(tr.part, set);
  }
  const frames = times.map((t) => evaluateClip({ ...clip, loop: false }, rest, t));
  const out: SampledChannel[] = [];
  for (const [part, paths] of [...parts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    for (const path of ["translation", "rotation", "scale"] as const) {
      if (!paths.has(path)) continue;
      const values: number[] = [];
      for (const f of frames) {
        const p = f[part]!;
        values.push(...(path === "rotation" ? p.rotation : path === "translation" ? p.translation : p.scale));
      }
      out.push({ part, path, times, values });
    }
  }
  return out;
}
