import { Easing, interpolate, spring, type SpringConfig } from "remotion";

// Named springs from the design spec (2.1). No component defines its own.
export const ENTER: Partial<SpringConfig> = { damping: 14, stiffness: 170, mass: 0.8 };
export const SNAP: Partial<SpringConfig> = { damping: 10, stiffness: 240, mass: 0.6 };
export const EMPHASIS: Partial<SpringConfig> = { damping: 8, stiffness: 300, mass: 0.5 };
export const LAYOUT: Partial<SpringConfig> = { damping: 200, stiffness: 120, mass: 1 };
export const EXIT: Partial<SpringConfig> = { damping: 200, stiffness: 260, mass: 0.6 };

export const EASE_MOVE = Easing.bezier(0.65, 0, 0.35, 1);
export const EASE_PUSH = Easing.bezier(0.22, 1, 0.36, 1);

export const DUR = { micro: 4, quick: 8, base: 12, layout: 24, zoomIn: 20, zoomOut: 16, holdLabel: 45, holdPrompt: 75 } as const;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

export const sp = (frame: number, fps: number, config: Partial<SpringConfig>, delay = 0, durationInFrames?: number) =>
  spring({ frame: frame - delay, fps, config, durationInFrames });

/** 0..1 linear ramp between two frames, clamped. */
export const ramp = (frame: number, from: number, to: number, easing?: (t: number) => number) =>
  interpolate(frame, [from, Math.max(from + 0.001, to)], [0, 1], { ...clamp, easing });

/**
 * Sticker presence: enter spring from `inAt`, exit from `outAt` (EXIT, 8 frames).
 * Returns {enter, exit, visible} where enter is the spring value and exit is 0..1 progress out.
 */
export const sticker = (frame: number, fps: number, inAt: number, outAt: number, cfg: Partial<SpringConfig> = ENTER) => {
  const enter = sp(frame, fps, cfg, inAt);
  const exit = ramp(frame, outAt, outAt + DUR.quick);
  return { enter, exit, visible: frame >= inAt && frame < outAt + DUR.quick };
};

export const stickerStyle = (frame: number, fps: number, inAt: number, outAt: number, cfg: Partial<SpringConfig> = ENTER) => {
  const { enter, exit, visible } = sticker(frame, fps, inAt, outAt, cfg);
  const fadeIn = ramp(frame, inAt, inAt + DUR.micro);
  return {
    display: visible ? undefined : ("none" as const),
    opacity: fadeIn * (1 - exit),
    scale: String(interpolate(enter, [0, 1], [0.6, 1])),
    rotate: `${interpolate(enter, [0, 1], [-4, 0])}deg`,
    translate: `0px ${interpolate(enter, [0, 1], [16, 0]) + exit * 12}px`,
  };
};
