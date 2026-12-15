// CameraRig (spec 3): world-to-screen = (W - c) * z + (960, 470). Never rotates.
// Moves ease between keyframes; holds drift slowly downward (c.y + drift px/frame) unless locked.

import { interpolate } from "remotion";
import { EASE_INOUT, type Pt } from "./geom";

export type Cam = { c: Pt; z: number };
export type CamKey = { at: number; dur: number; c: Pt; z: number; ease?: (t: number) => number; lockAfter?: boolean };

export const CAM = {
  ABOVE: { c: [960, -200] as Pt, z: 1 },
  A: { c: [960, 470] as Pt, z: 1 },
  B: { c: [960, 530] as Pt, z: 1 },
  C: { c: [960, 672] as Pt, z: 0.8 },
  D: { c: [960, 900] as Pt, z: 1.4 },
  S5: { c: [960, 880] as Pt, z: 1.1 },
  FORK: { c: [960, 900] as Pt, z: 0.95 },
  INSERT: { c: [960, 770] as Pt, z: 0.85 },
};

/**
 * Evaluate the camera. `start` is the initial pose; each key moves from the pose at its start
 * (including accumulated drift) to its target. `lock` ranges have no drift.
 */
export const camAt = (frame: number, start: Cam, keys: CamKey[], drift = 0.12, lock: [number, number][] = []): Cam => {
  let c: Pt = [...start.c] as Pt;
  let z = start.z;
  let t = 0;
  const driftBetween = (a: number, b: number) => {
    let d = 0;
    for (let f = a; f < b; f++) if (!lock.some(([l0, l1]) => f >= l0 && f < l1)) d += drift;
    return d;
  };
  for (const k of keys) {
    if (frame < k.at) {
      return { c: [c[0], c[1] + driftBetween(t, frame)], z };
    }
    const from: Pt = [c[0], c[1] + driftBetween(t, k.at)];
    const fz = z;
    const p = interpolate(frame, [k.at, k.at + k.dur], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: k.ease ?? EASE_INOUT });
    if (frame < k.at + k.dur) {
      return { c: [from[0] + (k.c[0] - from[0]) * p, from[1] + (k.c[1] - from[1]) * p], z: fz + (k.z - fz) * p };
    }
    c = [...k.c] as Pt;
    z = k.z;
    t = k.at + k.dur;
  }
  return { c: [c[0], c[1] + driftBetween(t, frame)], z };
};

export const project = (cam: Cam, p: Pt): Pt => [(p[0] - cam.c[0]) * cam.z + 960, (p[1] - cam.c[1]) * cam.z + 470];
export const camTransform = (cam: Cam) => `translate(960 470) scale(${cam.z}) translate(${-cam.c[0]} ${-cam.c[1]})`;
