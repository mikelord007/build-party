import { describe, expect, it } from "vitest";
import { GENERIC_FAILURE, OFF_ISLAND, estimateFromMessage, humanFailure, overlapNames, pastTense, stripIdsAndCoords, uniqueRepairs } from "./failureCopy";

describe("failure copy (review P0-01)", () => {
  it("maps off-island failures to a fixed sentence without coordinates", () => {
    const s = humanFailure("outsideTerrain", "position (36.0, 609.1) is outside the island");
    expect(s).toBe(OFF_ISLAND);
    expect(s).not.toMatch(/\d/);
  });

  it("names overlapped things without ids", () => {
    const s = humanFailure("placementOverlap", "the house would overlap Castle (castle-43138f8ff9)");
    expect(s).toBe("There isn't room there: it would overlap Castle. Pick another spot or move Castle.");
    expect(overlapNames("the tower would overlap Castle (castle-1a2b3c4d), Blue tower (tower-9f8e7d6c)")).toEqual(["Castle", "Blue tower"]);
  });

  it("never prints unknown server messages", () => {
    expect(humanFailure("internal", "Something exploded at (1, 2, 3) in ent_abcdef123456")).toBe(GENERIC_FAILURE);
    expect(humanFailure("", "")).toBe(GENERIC_FAILURE);
  });

  it("strips ids and coordinate tuples", () => {
    expect(stripIdsAndCoords("Castle (castle-43138f8ff9) at (1.5, -2, 3)")).toBe("Castle at");
    expect(stripIdsAndCoords("made ent_0123456789ab here")).toBe("made here");
  });

  it("reads the high-cost estimate from the gate message", () => {
    expect(estimateFromMessage("This plan would start 6 expensive generations (about $1.20). Retry with confirmHighCost to go ahead.")).toEqual({ generations: 6, estimatedUsd: 1.2 });
    expect(estimateFromMessage("nope")).toBeNull();
  });

  it("states the high-cost gate's count and cost without the API flag", () => {
    const one = humanFailure("highCostConfirmationRequired", "This plan would start 1 expensive generation (about $0.35). Retry with confirmHighCost to go ahead.");
    expect(one).toBe("This needs a costly generation (about $0.35), so I stopped to ask first. Choose Retry to confirm. Nothing was spent.");
    expect(humanFailure("highCostConfirmationRequired", "")).toContain("several costly generations");
    expect(one).not.toContain("confirmHighCost");
  });

  it("tells a missing text-to-3D service apart from a missing AI provider", () => {
    expect(humanFailure("providerNotConfigured", "text-to-3D is not available: ASSET_PROVIDER=procedural (no text-to-3D provider configured)")).toBe("This server can't make custom 3D models right now. Nothing in your world changed.");
    expect(humanFailure("providerNotConfigured", "")).toContain("No AI provider");
  });

  it("de-duplicates repair lines", () => {
    const r = { stepId: "s1", code: "x", action: "retry", reason: "moved it a little to find a clear spot" };
    expect(uniqueRepairs([r, { ...r }, { ...r, stepId: "s2" }])).toHaveLength(1);
  });

  it("turns job labels into past tense", () => {
    expect(pastTense("Placing a dragon")).toBe("Placed a dragon");
    expect(pastTense("Building a castle")).toBe("Built a castle");
    expect(pastTense("Painting the roof")).toBe("Painted the roof");
    expect(pastTense("Planting a forest")).toBe("Planted a forest");
    expect(pastTense("Moving the tower")).toBe("Moved the tower");
    expect(pastTense("Adding a bridge")).toBe("Added a bridge");
    expect(pastTense("A castle")).toBe("A castle");
  });
});
