import { describe, expect, it } from "vitest";
import { describeValue } from "./conflictValue";

const RAW = /[{}[\]]|\d{6,}/;

describe("describeValue (conflict card)", () => {
  // The values from the owner's bug report.
  const mine = { parent: null, transform: { position: [-42, 30, 12.5], rotation: [0, 0.9792557, 0, 0.2026166], scale: [1, 1, 1] } };
  const theirs = { parent: null, transform: { position: [-46.5, 30, 12.5], rotation: [0, 0.9792557, 0, 0.2026166], scale: [1, 1, 1] } };

  it("moves read as plain directions, relative to the other side first", () => {
    const m = describeValue("transform", mine, theirs, "Maya's");
    expect(m).toBe("4.5 m east of Maya's · at 42 m west, 12.5 m north, 30 m up · turned 157°");
    expect(describeValue("transform", theirs, mine, "yours")).toMatch(/^4\.5 m west of yours · at 46\.5 m west/);
    expect(m).not.toMatch(RAW);
  });

  it("rotation, scale, colours, unknown values", () => {
    const q30: [number, number, number, number] = [0, Math.sin(Math.PI / 12), 0, Math.cos(Math.PI / 12)];
    expect(describeValue("transform.rotation", q30, [0, 0, 0, 1], "theirs")).toBe("turned 30° left of theirs");
    expect(describeValue("transform.scale", [1.5, 1.5, 1.5])).toBe("scaled to 1.5×");
    expect(describeValue("material.baseColour", "#2E8B57")).toBe("Green");
    expect(describeValue("behaviours.spin", { kind: "spin", params: { periodS: 12 } })).toBe("a different value");
    expect(describeValue("name", "Tower three")).toBe("Tower three");
    expect(describeValue("whatever", 0.30000000000000004)).toBe("0.3");
    expect(describeValue("whatever", "[1,2,3]")).toBe("a different value");
  });
});
