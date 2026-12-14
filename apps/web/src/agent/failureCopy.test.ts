import { describe, expect, it } from "vitest";
import { CATEGORY_COPY, GENERIC_FAILURE, NO_ROOM, OFF_ISLAND, categoryFromCode, describeFailure, failureEstimate, failureNames, humanFailure, pastTense, repairLine, stripIdsAndCoords, uniqueRepairs } from "./failureCopy";

describe("failure copy (review P0-01)", () => {
  it("maps off-island failures to a fixed sentence without coordinates", () => {
    const s = humanFailure("outsideTerrain", "position (36.0, 609.1) is outside the island");
    expect(s).toBe(OFF_ISLAND);
    expect(s).not.toMatch(/\d/);
  });

  it("no longer parses old overlap messages for names", () => {
    const s = humanFailure("placementOverlap", "the house would overlap Castle (castle-43138f8ff9)");
    expect(s).toBe(NO_ROOM);
    expect(s).not.toContain("castle-");
  });

  it("never prints unknown server messages", () => {
    expect(humanFailure("internal", "Something exploded at (1, 2, 3) in ent_abcdef123456")).toBe(GENERIC_FAILURE);
    expect(humanFailure("", "")).toBe(GENERIC_FAILURE);
  });

  it("strips ids and coordinate tuples", () => {
    expect(stripIdsAndCoords("Castle (castle-43138f8ff9) at (1.5, -2, 3)")).toBe("Castle at");
    expect(stripIdsAndCoords("made ent_0123456789ab here")).toBe("made here");
  });

  it("old high-cost records get fixed copy without parsing the message", () => {
    const one = humanFailure("highCostConfirmationRequired", "This plan would start 1 expensive generation (about $0.35). Retry with confirmHighCost to go ahead.");
    expect(one).toBe(CATEGORY_COPY.needsConfirmation);
    expect(one).not.toContain("confirmHighCost");
    expect(one).not.toContain("$0.35");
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

describe("categorised failures (server copy)", () => {
  it("shows the server's message and never details.technical", () => {
    const v = describeFailure({ code: "placementOverlap", category: "noRoom", message: "There isn't room there: it would overlap Castle.", details: { technical: "box at (1, 2, 3) overlaps Castle (castle-43138f8ff9)", names: ["Castle"] } });
    expect(v.text).toBe("There isn't room there: it would overlap Castle.");
    expect(v.text).not.toContain("castle-");
    expect(v.category).toBe("noRoom");
    expect(v.names).toEqual(["Castle"]);
    expect(v.action).toBe("retry");
  });

  it("falls back to fixed copy per category when the message is empty", () => {
    expect(describeFailure({ code: "x", category: "offIsland", message: "" }).text).toBe(OFF_ISLAND);
    expect(describeFailure({ code: "x", category: "internal", message: "  " }).text).toBe(GENERIC_FAILURE);
  });

  it("chooses actions by category", () => {
    expect(describeFailure({ code: "highCostConfirmationRequired", category: "needsConfirmation", message: "This needs 3 costly generations." }).action).toBe("confirmCost");
    expect(describeFailure({ code: "permissionDenied", category: "permission", message: "No." }).action).toBe("none");
    expect(describeFailure({ code: "nothingToUndo", category: "nothingToUndo", message: "Nothing." }).action).toBe("none");
    expect(describeFailure({ code: "dailySpendUser", category: "budget", message: "Used up." }).action).toBe("none");
    expect(describeFailure({ code: "dependencyMissing", category: "missingDependency", message: "No castle." }).action).toBe("retry");
  });

  it("old records without a category: code mapping, inferred category, no raw text", () => {
    const v = describeFailure({ code: "internal", message: "Something exploded at (1, 2, 3) in ent_abcdef123456" });
    expect(v.text).toBe(GENERIC_FAILURE);
    expect(v.category).toBeNull();
    expect(v.action).toBe("retry");
    expect(describeFailure({ code: "highCostConfirmationRequired", message: "This plan would start 6 expensive generations" }).action).toBe("confirmCost");
    expect(categoryFromCode("check_entranceUsable")).toBe("checkFailed");
    expect(categoryFromCode("outsideTerrain")).toBe("offIsland");
    expect(categoryFromCode("whatever")).toBeNull();
  });

  it("joins up to three names", () => {
    expect(failureNames({ names: ["Castle", "Tower", "Bridge", "Well"] })).toBe("Castle, Tower and Bridge");
    expect(failureNames({ names: [] })).toBe("");
  });

  it("takes the estimate from the highCost event, else details.estimate", () => {
    const details = { technical: "", estimate: { costCategory: "expensive" as const, generations: 4, estimatedUsd: 1.6, thresholdUsd: 1, thresholdGenerations: 3 } };
    expect(failureEstimate({ details }, null)).toMatchObject({ generations: 4, estimatedUsd: 1.6 });
    expect(failureEstimate({ details }, { generations: 2, estimatedUsd: 0.5 })).toMatchObject({ generations: 2, estimatedUsd: 0.5 });
    expect(failureEstimate({}, null)).toBeNull();
  });

  it("reads repair outcomes", () => {
    expect(repairLine({ action: "retry", outcome: "pending" })).toBe("Trying a fix");
    expect(repairLine({ action: "retry", outcome: "succeeded" })).toBe("Fixed it");
    expect(repairLine({ action: "retry", outcome: "failed" })).toBe("Couldn't fix it");
    expect(repairLine({ action: "skip", outcome: "skipped" })).toBe("Skipped a check");
    expect(repairLine({ action: "retry" })).toBe("Fixed it");
  });
});
