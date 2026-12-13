import { describe, expect, it } from "vitest";
import { API_ERROR_CODES, HighCostEstimate, JobSubmitRequest, parseServerMessage, SERVER_MESSAGE_MAX_BYTES } from "../src/index.js";

describe("additive: player.profile, agent.focus, API error codes, confirmHighCost", () => {
  it("parses player.profile and agent.focus strictly", () => {
    const profile = { userId: "usr_a", displayName: "Zed", avatarColour: "#2fb4f8", avatar: { body: "orb", hat: "crown", face: "wide" } };
    const p = parseServerMessage("player.profile", profile);
    expect(p.ok && p.payload.avatarColour).toBe("#2FB4F8");
    expect(parseServerMessage("player.profile", { ...profile, extra: 1 }).ok).toBe(false);
    const focus = { jobId: "job_1", stepId: "castle", entityIds: ["ent_a"], bounds: { min: [0, 0, 0], max: [1, 2, 3] }, at: 1 };
    expect(parseServerMessage("agent.focus", focus).ok).toBe(true);
    expect(parseServerMessage("agent.focus", { ...focus, bounds: { min: [2, 0, 0], max: [1, 2, 3] } }).ok).toBe(false);
    expect(parseServerMessage("agent.focus", { ...focus, entityIds: Array.from({ length: 33 }, (_, i) => `e${i}`) }).ok).toBe(false);
    expect(SERVER_MESSAGE_MAX_BYTES["agent.focus"]).toBeGreaterThan(0);
  });

  it("lists agentUnavailable and highCostConfirmationRequired; submit accepts confirmHighCost", () => {
    expect(API_ERROR_CODES).toContain("agentUnavailable");
    expect(API_ERROR_CODES).toContain("highCostConfirmationRequired");
    expect(HighCostEstimate.safeParse({ costCategory: "expensive", generations: 6, estimatedUsd: 1.6, thresholdUsd: 1, thresholdGenerations: 2 }).success).toBe(true);
    const shape = JobSubmitRequest.shape;
    expect(shape.confirmHighCost.safeParse(true).success).toBe(true);
    expect(shape.confirmHighCost.safeParse(undefined).success).toBe(true);
  });
});
