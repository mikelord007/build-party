import { describe, expect, it } from "vitest";
import { InputClock } from "./inputClock";

const STEP = 1 / 30;

function run(clock: InputClock, frames: number[]): number {
  let n = 0;
  for (const dt of frames) n += clock.advance(dt);
  return n;
}

describe("InputClock", () => {
  it("sends 30 frames per second whatever the display refresh rate", () => {
    for (const hz of [30, 60, 75, 144, 165, 240, 360]) {
      const sent = run(new InputClock(STEP), new Array(hz * 10).fill(1 / hz));
      expect(sent, `${hz} Hz`).toBeGreaterThanOrEqual(299);
      expect(sent, `${hz} Hz`).toBeLessThanOrEqual(301);
    }
  });

  it("never exceeds the rate after hitches, stalls or a hidden tab", () => {
    const frames: number[] = [];
    for (let i = 0; i < 2000; i++) frames.push(i % 50 === 0 ? 0.25 : i % 7 === 0 ? 0.09 : 1 / 240);
    frames.push(30); // tab hidden for 30 s
    const realSeconds = frames.reduce((a, b) => a + b, 0);
    const sent = run(new InputClock(STEP), frames);
    expect(sent).toBeLessThanOrEqual(Math.ceil(realSeconds / STEP));
    // Over any one second of render frames, at most 30 frames (+1 carried step).
    const c = new InputClock(STEP);
    let window = 0;
    for (let i = 0; i < 240; i++) window += c.advance(1 / 240);
    expect(window).toBeLessThanOrEqual(31);
  });

  it("caps one frame's catch-up and ignores bad deltas", () => {
    const c = new InputClock(STEP);
    expect(c.advance(5)).toBe(3);
    expect(c.advance(Number.NaN)).toBe(0);
    expect(c.advance(-1)).toBe(0);
    expect(c.alpha).toBeLessThanOrEqual(1);
  });
});
