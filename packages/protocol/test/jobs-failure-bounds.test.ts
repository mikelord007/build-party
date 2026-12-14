import { describe, expect, it } from "vitest";
import { JOB_FAILURE_CATEGORIES, JobError, JobProgress, JobRecord, JobResultBounds, SelectionContext, createJobRecord, jobResultBounds, transition } from "../src/index.js";

const selection: SelectionContext = {
  revision: 3,
  capturedAt: 1000,
  camera: { position: [0, 10, 20], rotation: [0, 0, 0, 1], fovDeg: 60 },
  ray: null,
  hit: null,
  selected: [],
  markedGround: null,
  paintedRegion: null,
  groupSelection: null,
  player: { position: [0, 1, 18], facingYawDeg: 180 },
};

describe("job failure payload (additive)", () => {
  it("still accepts the old { code, message, retryable } shape", () => {
    expect(JobError.safeParse({ code: "placementOverlap", message: "x", retryable: true }).success).toBe(true);
  });

  it("accepts category and details, rejects unknown categories and extra keys", () => {
    const e = { code: "outsideTerrain", message: "That spot is off the edge of the island.", retryable: true, category: "offIsland", details: { technical: "position (36.0, 609.1) is outside the island", stepId: "house", names: ["Castle"] } };
    expect(JobError.parse(e)).toEqual(e);
    expect(JobError.safeParse({ ...e, category: "nope" }).success).toBe(false);
    expect(JobError.safeParse({ ...e, details: { ...e.details, extra: 1 } }).success).toBe(false);
    expect(JOB_FAILURE_CATEGORIES).toContain("noRoom");
  });

  it("flows through the fail transition and the room's job progress message", () => {
    const job = createJobRecord({ jobId: "job_1", creatorId: "usr_a", worldId: "w", branchId: "main", baseRevision: 3, prompt: "build", selection, provider: { name: "fixture" }, costCategory: "cheap", now: 1000 });
    const error = { code: "check_entranceUsable", message: "I built it, but it didn't pass its check.", retryable: true, category: "checkFailed" as const, details: { technical: "blocked by tree_abc12345" } };
    const r = transition(job, { type: "fail", error }, 2000);
    expect(r.ok && r.job.error).toEqual(error);
    if (r.ok) expect(JobRecord.safeParse(r.job).success).toBe(true);
    expect(JobProgress.safeParse({ jobId: "job_1", creatorId: "usr_a", status: "failed", progress: 0, steps: [], error, operationIds: [] }).success).toBe(true);
  });
});

describe("selection context: other avatars (additive)", () => {
  it("is optional and validated", () => {
    expect(SelectionContext.safeParse(selection).success).toBe(true);
    expect(SelectionContext.safeParse({ ...selection, otherAvatars: [{ position: [4, 1, 4] }, { userId: "usr_b", position: [9, 1, 9] }] }).success).toBe(true);
    expect(SelectionContext.safeParse({ ...selection, otherAvatars: [{ position: [4, 1] }] }).success).toBe(false);
  });
});

describe("job result bounds", () => {
  it("unions boxes and reports centre and radius", () => {
    const b = jobResultBounds([
      { min: [0, 0, 0], max: [4, 2, 4] },
      { min: [-2, 1, 2], max: [2, 6, 10] },
    ])!;
    expect(b).toEqual({ min: [-2, 0, 0], max: [4, 6, 10], center: [1, 3, 5], radius: Math.round((Math.hypot(6, 6, 10) / 2) * 100) / 100 });
    expect(JobResultBounds.safeParse(b).success).toBe(true);
    expect(jobResultBounds([])).toBeNull();
  });
});
