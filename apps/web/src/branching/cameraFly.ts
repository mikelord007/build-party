/**
 * "Show me": glide the follow camera so a result's bounds are framed (yaw towards it, a tilt that
 * aims through it, and enough distance for it to fit). The engine exposes only relative look/zoom
 * on its orbit camera, so this animates those deltas frame by frame; under reduced motion it jumps.
 *
 * The camera orbits the player (it is a follow camera): very large or far results are framed as
 * well as the camera's own distance limit allows.
 */
import type { WorldView } from "../engine/worldView";
import { angleDelta, easeInOut, framingFor, type Framing } from "./model";

/** touch.look multipliers in WorldView (degrees per "pixel"). */
const YAW_PER_PX = 0.3;
const PITCH_PER_PX = 0.22;

let running: { cancel(): void } | null = null;

export interface FlyOptions {
  reducedMotion: boolean;
  /** Milliseconds; scaled by how far the camera has to turn. */
  durationMs?: number;
  /** Frame at `fit` x the bounding radius (see framingFor); default: the "Show me" framing. */
  fit?: number;
}

export function flyToBounds(view: WorldView, box: { min: readonly number[]; max: readonly number[] }, opts: FlyOptions): Framing | null {
  running?.cancel();
  running = null;
  const st = view.debugState();
  const cam = st.camera;
  const pose = st.pose;
  if (!cam || !pose) {
    // Not ready yet: fall back to the engine's own framing.
    view.camera.frame([(box.min[0]! + box.max[0]!) / 2, (box.min[1]! + box.max[1]!) / 2, (box.min[2]! + box.max[2]!) / 2]);
    return null;
  }
  const pivot = [pose.position[0], pose.position[1] + 1.45, pose.position[2]];
  const goal = framingFor(box, pivot, undefined, opts.fit);
  const from = { yaw: cam.yawDeg, pitch: cam.pitchDeg, dist: Math.max(0.1, cam.distance) };
  const dYaw = angleDelta(from.yaw, goal.yawDeg);
  const dPitch = goal.pitchDeg - from.pitch;
  const apply = (yaw: number, pitch: number, dist: number, prev: { yaw: number; pitch: number; dist: number }) => {
    view.touch.look((yaw - prev.yaw) / YAW_PER_PX, (pitch - prev.pitch) / PITCH_PER_PX);
    if (dist > 0 && prev.dist > 0) view.camera.zoom(dist / prev.dist);
  };
  if (opts.reducedMotion || typeof requestAnimationFrame !== "function") {
    apply(from.yaw + dYaw, goal.pitchDeg, goal.distance, from);
    return goal;
  }
  const dur = Math.max(350, Math.min(1100, opts.durationMs ?? 450 + Math.abs(dYaw) * 2.5));
  const t0 = performance.now();
  let prev = { ...from };
  let raf = 0;
  let stopped = false;
  const tick = (now: number) => {
    if (stopped) return;
    const k = easeInOut((now - t0) / dur);
    const next = { yaw: from.yaw + dYaw * k, pitch: from.pitch + dPitch * k, dist: from.dist * Math.pow(goal.distance / from.dist, k) };
    apply(next.yaw, next.pitch, next.dist, prev);
    prev = next;
    if (k < 1) raf = requestAnimationFrame(tick);
    else running = null;
  };
  raf = requestAnimationFrame(tick);
  const handle = {
    cancel() {
      stopped = true;
      cancelAnimationFrame(raf);
    },
  };
  running = handle;
  return goal;
}
