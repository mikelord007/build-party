import { describe, expect, it } from "vitest";
import { EDGE_INSET, edgePlacement } from "./edge";

describe("edgePlacement", () => {
  const w = 1000, h = 600;
  it("clamps a point off the right edge onto the right inset line, arrow pointing right", () => {
    const e = edgePlacement(1600, 300, false, w, h);
    expect(e.x).toBeCloseTo(w - EDGE_INSET);
    expect(e.y).toBeCloseTo(300);
    expect(e.angleDeg).toBeCloseTo(0);
  });
  it("slides along the top edge as the point moves sideways", () => {
    const a = edgePlacement(300, -900, false, w, h);
    const b = edgePlacement(700, -900, false, w, h);
    expect(a.y).toBeCloseTo(EDGE_INSET);
    expect(b.y).toBeCloseTo(EDGE_INSET);
    expect(b.x).toBeGreaterThan(a.x);
  });
  it("flips points behind the camera", () => {
    const e = edgePlacement(800, 300, true, w, h);
    expect(e.x).toBeCloseTo(EDGE_INSET);
    expect(Math.abs(e.angleDeg)).toBeCloseTo(180);
  });
  it("stays inside the HUD-safe rectangle", () => {
    const ins = { top: 70, right: 90, bottom: 170, left: 26 };
    const e = edgePlacement(500, 5000, false, w, h, ins);
    expect(e.y).toBeCloseTo(h - 170);
    const r = edgePlacement(5000, 220, false, w, h, ins);
    expect(r.x).toBeCloseTo(w - 90);
  });
});
