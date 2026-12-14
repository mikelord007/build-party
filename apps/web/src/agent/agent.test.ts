import { describe, expect, it } from "vitest";
import type { SelectionContext } from "@buildparty/protocol";
import { AgentApiError, kindOf, refusalCopy } from "./api";
import { freezeForSubmit, sanitiseBox, targetArea } from "./freeze";
import { PICK_LABEL, applyEvent, applyProgress, applyView, currentLabel, emptyModel, failureLine, failureView, labelSource, progressGroup, providerBadge, resultBoundsOf, settleRepair, uiState } from "./model";
import type { OwnJob } from "./types";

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
  it("falls back to ahead of the player, never on the player", () => {
    const b = targetArea({ ...base, hit: null }, () => null)!;
    // Player at z 2 facing +Z: half footprint (3) + 6 m ahead -> centre z 11.
    expect(b.min[2]).toBeGreaterThan(2);
    expect(b.max[2]).toBeGreaterThan(11);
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
    // Old record (no category): fixed copy by code, the raw message is not parsed or printed.
    expect(failureLine(m as never)).toMatch(/isn't here yet/);
    expect(failureLine(m as never)).not.toContain("tagged");
  });
  it("shows the server's player copy when the error has a category", () => {
    const copy = "There's no castle here yet and nobody is building one. Nothing in your world changed.";
    const m = { ...emptyModel("job_1", "u1", true), status: "failed" as const, error: { code: "dependencyMissing", category: "missingDependency", message: copy, retryable: false, details: { technical: "nothing tagged 'castle' exists and no job is building one" } } };
    expect(failureLine(m as never)).toBe(copy);
    expect(failureView(m as never)?.category).toBe("missingDependency");
  });
  it("never shows details.technical on the card", () => {
    const m = { ...emptyModel("job_1", "u1", true), status: "failed" as const, error: { code: "placementOverlap", category: "noRoom", message: "", retryable: true, details: { technical: "would overlap Castle (castle-1a2b3c4d) at (3, 4)" } } };
    expect(failureLine(m as never)).toBe("There isn't room there. Pick another spot and try again.");
  });
  it("keeps result bounds, displaced avatars and the pick state from `done`", () => {
    let m = applyProgress(emptyModel("job_1", "u1", true), { status: "applied", progress: 1, steps: [] });
    m = applyEvent(m, { id: 9, jobId: "job_1", at: "", kind: "done", payload: { revision: 4, roots: ["e1"], notes: [], bounds: { min: [0, 0, 0], max: [2, 2, 2], center: [1, 1, 1], radius: 1.73 }, displaced: [{ userId: "u2", position: [5, 0, 5] }], awaitingChoice: true } });
    expect(m.done?.bounds?.center).toEqual([1, 1, 1]);
    expect(m.done?.displaced).toEqual([{ userId: "u2", position: [5, 0, 5] }]);
    expect(uiState(m)).toBe("pick");
    expect(currentLabel(m)).toBe(PICK_LABEL);
    expect(progressGroup(m)).toBe("Waiting for review");
  });
  it("records a check that passed for this job only (someone else's build fails it)", () => {
    const note = "The castle entrance is blocked by Treasure chest, but not by what I just added.";
    let m = applyProgress(emptyModel("job_1", "u1", true), { status: "applied", progress: 1, steps: [{ key: "s2", label: "Checking the castle entrance", status: "done" }] });
    m = applyEvent(m, { id: 3, jobId: "job_1", at: "", kind: "step", payload: { stepId: "s2", status: "done", note, check: { test: "entranceUsable", pass: true, reason: "not caused by this job", metrics: { scope: "thisJob", unchangedByThisJob: true, worldPass: false } } } });
    expect(m.scopedChecks).toEqual([{ stepId: "s2", note }]);
    expect(uiState(m)).toBe("applied");
    // A plain pass of the same step clears it (a repaired run).
    m = applyEvent(m, { id: 4, jobId: "job_1", at: "", kind: "step", payload: { stepId: "s2", status: "done", check: { test: "entranceUsable", pass: true, metrics: {} } } });
    expect(m.scopedChecks).toEqual([]);
  });
  it("reads awaitingChoice / alternatives from the own job view", () => {
    const view = { jobId: "job_1", creatorId: "u1", worldId: "w", branchId: "b", status: "applied", progress: 1, label: "Making options", provider: { name: "fixture" }, costCategory: "cheap", operationIds: [], appliedRevision: 3, timings: { createdAt: 1, statusAt: 1 }, awaitingChoice: true, alternatives: { setId: "set_1", status: "ready" }, prompt: "p", selection: base, baseRevision: 1, steps: [], error: null, retryCount: 0, maxRetries: 2, fence: 0, groupId: null, kind: "prompt", waitingOn: null, plan: null, clarification: null, preview: null, result: { roots: [], notes: [], summary: "", revision: 3, firstVisibleMs: null, bounds: null, displaced: [] }, planner: null } as unknown as OwnJob;
    let m = applyView(emptyModel("job_1", "u1", true), view);
    expect(m.alternatives).toMatchObject({ setId: "set_1", status: "open" });
    expect(uiState(m)).toBe("pick");
    m = applyView(m, { ...view, awaitingChoice: false, alternatives: { setId: "set_1", status: "chosen" } } as OwnJob);
    expect(uiState(m)).toBe("applied");
  });
  it("settles repairs from repairOutcome events", () => {
    let m = applyEvent(emptyModel("job_1", "u1", true), { id: 1, jobId: "job_1", at: "", kind: "repair", payload: { stepId: "s1", code: "placementOverlap", action: "retry", target: "s1", reason: "moved it", outcome: "pending" } });
    expect(m.repairs[0]?.outcome).toBe("pending");
    m = applyEvent(m, { id: 2, jobId: "job_1", at: "", kind: "repairOutcome", payload: { stepId: "s1", target: "s1", outcome: "succeeded" } });
    expect(m.repairs[0]?.outcome).toBe("succeeded");
    expect(settleRepair(m.repairs, { stepId: "s9", outcome: "failed" })).toEqual(m.repairs);
  });
  it("validates result bounds", () => {
    expect(resultBoundsOf({ min: [0, 0, 0], max: [2, 0, 0] })).toEqual({ min: [0, 0, 0], max: [2, 0, 0], center: [1, 0, 0], radius: 1 });
    expect(resultBoundsOf({ min: [0, 0], max: [1, 1, 1] })).toBeNull();
    expect(resultBoundsOf(null)).toBeNull();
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
