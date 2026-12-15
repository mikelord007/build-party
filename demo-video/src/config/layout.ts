// Shared geometry (1920x1080). The infra sequences use these so their first/last frames line
// up exactly with the split screens around them.

export type Box = { x: number; y: number; w: number; h: number };

/** Equal split: two 16:9 panes. Left = pane A, right = pane B. */
export const SPLIT_LEFT: Box = { x: 36, y: 250, w: 912, h: 513 };
export const SPLIT_RIGHT: Box = { x: 972, y: 250, w: 912, h: 513 };
export const PANE_RADIUS = 24;
export const PANE_BORDER = 4;

/** Focus variant: one pane large, the other small, vertically centred to it. */
export const focusBoxes = (focus: "left" | "right"): { left: Box; right: Box } => {
  const big = { w: 1160, h: 652 };
  const small = { w: 664, h: 374 };
  const gap = 24;
  const total = big.w + gap + small.w;
  const x0 = (1920 - total) / 2;
  const yBig = 180;
  const ySmall = yBig + (big.h - small.h) / 2;
  if (focus === "left") {
    return { left: { x: x0, y: yBig, ...big }, right: { x: x0 + big.w + gap, y: ySmall, ...small } };
  }
  return { left: { x: x0, y: ySmall, ...small }, right: { x: x0 + small.w + gap, y: yBig, ...big } };
};

export const FULL: Box = { x: 0, y: 0, w: 1920, h: 1080 };

export const lerpBox = (a: Box, b: Box, t: number): Box => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  w: a.w + (b.w - a.w) * t,
  h: a.h + (b.h - a.h) * t,
});

/** Caption band (subtitles) — keep infra labels out of y 880..1008. */
export const CAPTION_BAND = { top: 880, bottom: 1008 };
