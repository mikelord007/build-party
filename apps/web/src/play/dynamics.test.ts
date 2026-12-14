import { describe, expect, it } from "vitest";
import { movedBounds } from "./dynamics";

describe("movedBounds (live interaction bounds of a moved / swung thing)", () => {
  it("translates with the root", () => {
    const b = movedBounds({ min: [0, 0, 0], max: [2, 1, 4] }, { position: [0, 0, 0], rotation: [0, 0, 0, 1] as [number, number, number, number] }, { position: [10, 0, 0], rotation: [0, 0, 0, 1] });
    expect(b.min).toEqual([10, 0, 0]);
    expect(b.max).toEqual([12, 1, 4]);
  });
  it("swings a drawbridge deck up about its hinge (90 degrees about x)", () => {
    // Deck lying flat from the hinge at z=0 out to z=8; raised, it stands up from the hinge.
    const s = Math.SQRT1_2;
    const b = movedBounds({ min: [-2, 0, 0], max: [2, 0.4, 8] }, { position: [0, 0, 0], rotation: [0, 0, 0, 1] }, { position: [0, 0, 0], rotation: [-s, 0, 0, s] });
    expect(b.max[2]).toBeLessThan(0.5); // nothing left out over the moat
    expect(b.max[1]).toBeCloseTo(8, 5); // it reaches up 8 m
  });
});
