/** Off-screen edge indicator placement (spec 3.7), kept DOM- and engine-free for tests. */

/** Inset of edge indicators from the canvas border (px). */
export const EDGE_INSET = 26;

/**
 * Where an off-screen point's edge indicator sits: the ray from the screen centre towards the
 * projected point (flipped when the point is behind the camera), clamped to the inset rectangle.
 * `angleDeg` is the arrow direction in screen space (0 = right, 90 = down).
 */
export interface EdgeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Keep indicators clear of the resting HUD groups (top bar, tool rail, conversation region) so they
 * slide along those groups' edges instead of hiding under them (spec 3.7). Compact screens get
 * smaller side insets.
 */
export function hudEdgeInsets(w: number, h: number): EdgeInsets {
  const compact = w < 700;
  return { top: Math.min(76, h * 0.12), right: compact ? EDGE_INSET : Math.min(88, w * 0.1), bottom: Math.min(compact ? 230 : 172, h * 0.3), left: EDGE_INSET };
}

export function edgePlacement(sx: number, sy: number, behind: boolean, w: number, h: number, inset: number | EdgeInsets = EDGE_INSET): { x: number; y: number; angleDeg: number } {
  const ins = typeof inset === "number" ? { top: inset, right: inset, bottom: inset, left: inset } : inset;
  // Rays start at the centre of the safe rectangle and stop at its border.
  const x0 = ins.left, x1 = Math.max(x0 + 2, w - ins.right), y0 = ins.top, y1 = Math.max(y0 + 2, h - ins.bottom);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  let dx = sx - cx, dy = sy - cy;
  if (behind) {
    dx = -dx;
    dy = -dy;
  }
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) dy = 1;
  const hw = (x1 - x0) / 2, hh = (y1 - y0) / 2;
  const k = Math.min(hw / Math.max(1e-6, Math.abs(dx)), hh / Math.max(1e-6, Math.abs(dy)));
  return { x: cx + dx * k, y: cy + dy * k, angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI };
}
