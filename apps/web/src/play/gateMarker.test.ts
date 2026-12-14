import { describe, expect, it } from "vitest";
import { gateMarkerY } from "./PlayLayer";

describe("race gate marker vs objective bar", () => {
  const bar = { left: 400, right: 800, bottom: 120 };
  it("drops below the bar when it would overlap it", () => {
    expect(gateMarkerY(600, 100, bar)).toBe(120 + 8 + 64);
  });
  it("stays put when clear of the bar", () => {
    expect(gateMarkerY(600, 400, bar)).toBe(400);
    expect(gateMarkerY(100, 100, bar)).toBe(100);
    expect(gateMarkerY(600, 100, null)).toBe(100);
  });
});
