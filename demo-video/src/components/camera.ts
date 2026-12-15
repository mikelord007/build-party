import { interpolate } from "remotion";
import type { Rect, ZoomKey } from "../config/media";
import { EASE_MOVE, EASE_PUSH } from "../motion";

export const SRC_W = 1920;
export const SRC_H = 1080;

export type Cam = { scale: number; cx: number; cy: number };

/** Camera at time t (seconds from shot start) from keyframes; eased between keys. */
export const cameraAt = (keys: ZoomKey[] | undefined, t: number, durSec: number, locked: boolean): Cam => {
  if (!keys || keys.length === 0) {
    const drift = locked ? 1 : interpolate(t, [0, Math.max(0.1, durSec)], [1, 1.03], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
    return { scale: drift, cx: SRC_W / 2, cy: SRC_H / 2 };
  }
  if (t <= keys[0].at) return { scale: keys[0].scale, cx: keys[0].cx, cy: keys[0].cy };
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (t >= a.at && t <= b.at) {
      const easing = b.ease === "push" ? EASE_PUSH : EASE_MOVE;
      const p = interpolate(t, [a.at, Math.max(a.at + 0.001, b.at)], [0, 1], { easing, extrapolateLeft: "clamp", extrapolateRight: "clamp" });
      return { scale: a.scale + (b.scale - a.scale) * p, cx: a.cx + (b.cx - a.cx) * p, cy: a.cy + (b.cy - a.cy) * p };
    }
  }
  const last = keys[keys.length - 1];
  return { scale: last.scale, cx: last.cx, cy: last.cy };
};

/**
 * CSS transform (translate + scale, origin top-left) mapping a 1920x1080 source layer into a
 * w x h box, showing the `view` rect (crop or full) zoomed by cam.scale around (cx, cy).
 * Edges are clamped so no empty space is ever exposed.
 */
export const cameraTransform = (cam: Cam, w: number, h: number, view: Rect = { x: 0, y: 0, w: SRC_W, h: SRC_H }) => {
  const k = Math.max(w / view.w, h / view.h);
  const S = k * Math.max(1, cam.scale);
  let tx = w / 2 - cam.cx * S;
  let ty = h / 2 - cam.cy * S;
  tx = Math.min(-view.x * S, Math.max(w - (view.x + view.w) * S, tx));
  ty = Math.min(-view.y * S, Math.max(h - (view.y + view.h) * S, ty));
  return { S, tx, ty, transform: `translate(${tx}px, ${ty}px) scale(${S})` };
};

/** Map a source point to box coordinates under a transform. */
export const mapPoint = (p: { x: number; y: number }, tr: { S: number; tx: number; ty: number }) => ({
  x: tr.tx + p.x * tr.S,
  y: tr.ty + p.y * tr.S,
});
