import { describe, expect, it } from "vitest";
import type { SelectionContext } from "@buildparty/protocol";
import { AgentApiError, kindOf, refusalCopy } from "./api";
import { freezeForSubmit, sanitiseBox, targetArea } from "./freeze";
import { applyEvent, applyProgress, currentLabel, emptyModel, failureLine, labelSource, progressGroup, providerBadge, uiState } from "./model";

const base: SelectionContext = {
  revision: 3,
  capturedAt: 1,
  camera: { position: [0, 5, 10], rotation: [0, 0, 0, 1], fovDeg: 60 },
  ray: { origin: [0, 5, 10], direction: [0, 0, -1] },
  hit: { point: [40, 0, 40], normal: [0, 1, 0], kind: "terrain", entityId: null },
  selected: [],
  markedGround: null,
  paintedRegion: null,
  groupSelection: null,
  player: { position: [1, 0, 2], facingYawDeg: 0 },
};

describe("freezeForSubmit", () => {
  it("uses the marked spot, not the transient hover, as the hit point", () => {
    const sel = freezeForSubmit(base, [{ kind: "spot", id: "t1", point: [10, 2, -4], normal: [0, 1, 0], facingDeg: null, label: "Here" }]);
    expect(sel.hit?.point).toEqual([10, 2, -4]);
    expect(sel.markedGround).toEqual([10, 2, -4]);
    expect(Object.isFrozen(sel)).toBe(true);
  });
  it("drops the hover hit when no spot is marked", () => {
    const sel = freezeForSubmit(base, []);
    expect(sel.hit).toBeNull();
    expect(sel.player?.position).toEqual([1, 0, 2]);
  });
});

describe("targetArea / sanitiseBox", () => {
  it("boxes the marked spot", () => {
    const b = targetArea({ ...base, hit: null, markedGround: [10, 0, 10] }, () => null)!;
    expect(b.min[0]).toBeLessThan(10);
    expect(b.max[0]).toBeGreaterThan(10);
  });
  it("falls back to ahead of the player", () => {
    const b = targetArea({ ...base, hit: null }, () => null)!;
    expect(b.min[2]).toBeLessThan(5);
    expect(b.max[2]).toBeGreaterThan(5);
  });
  it("produces a valid AABB or null", () => {
    expect(sanitiseBox({ min: [2, 2, 2], max: [1, 1, 1] })).toEqual({ min: [1, 1, 1], max: [2, 2, 2] });
    expect(sanitiseBox({ min: [Number.NaN, 0, 0], max: [1, 1, 1] })).toBeNull();
  });
});

describe("job model", () => {
  const steps = [
    { key: "s1", label: "Lay the walls", status: "active" as const },
    { key: "s2", label: "Raise the towers", status: "pending" as const },
  ];
  it("labels only from server text and records the source", () => {
    let m = applyProgress(emptyModel("job_1", "u1", true), { status: "generating", progress: 0.2, steps });
    expect(currentLabel(m)).toBe("Lay the walls");
    expect(labelSource(m)).toBe("step");
    m = applyEvent(m, { id: 4, jobId: "job_1", at: "", kind: "waiting", payload: { stepId: "s1", label: "Waiting for the castle entrance" } });
    expect(currentLabel(m)).toBe("Waiting for the castle entrance");
    expect(labelSource(m)).toBe("waiting");
  });
  it("ignores duplicate events", () => {
    const m = applyEvent(emptyModel("job_1", "u1", true), { id: 2, jobId: "job_1", at: "", kind: "repair", payload: { stepId: "s1", code: "x", action: "retry", reason: "r" } });
    const again = applyEvent(m, { id: 2, jobId: "job_1", at: "", kind: "repair", payload: { stepId: "s1", code: "x", action: "retry", reason: "r" } });
    expect(again).toBe(m);
  });
  it("needs input while a clarification is open", () => {
    let m = applyProgress(emptyModel("job_1", "u1", true), { status: "planning", progress: 0, steps: [] });
    m = applyEvent(m, { id: 1, jobId: "job_1", at: "", kind: "clarification", payload: { question: "Which one?" } });
    expect(uiState(m)).toBe("needs-input");
    expect(progressGroup(m)).toBe("Waiting for review");
  });
  it("explains failures plainly", () => {
    const m = { ...emptyModel("job_1", "u1", true), status: "failed" as const, error: { code: "dependencyMissing", message: "nothing tagged 'castle' exists and no job is building one", retryable: false } };
    expect(failureLine(m as never)).toMatch(/no castle here yet/);
  });
  it("labels fixture providers honestly", () => {
    expect(providerBadge({ name: "fixture" }).kind).toBe("fixture");
    expect(providerBadge({ name: "anthropic", model: "claude" }).kind).toBe("cloud");
    expect(providerBadge({ name: "ollama", model: "llama" }).kind).toBe("local");
  });
});

describe("refusals", () => {
  it("maps status and reason", () => {
    expect(kindOf(503, "providerNotConfigured")).toBe("notConfigured");
    expect(kindOf(429, "concurrencyUser")).toBe("rateLimited");
    expect(kindOf(403, null)).toBe("forbidden");
  });
  it("keeps the server's quota message", () => {
    const e = new AgentApiError("rateLimited", "You already have 2 agent jobs running.", 429, "rateLimited", "concurrencyUser", 5, null);
    expect(refusalCopy(e)).toBe("You already have 2 agent jobs running. Try again in 5 seconds.");
  });
});
