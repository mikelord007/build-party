import { createId, createJobRecord, type SelectionContext } from "@buildparty/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/db.js";
import { acquireWriterLease, advanceHead, type AdvanceHeadInput, listPendingOutbox, markOutboxDelivered, releaseWriterLease, renewWriterLease } from "../src/db/repos/heads.js";
import { applyJobEvent, claimNextJob, getJob, heartbeatJob, insertJob, listJobEvents, recoverExpiredJobLeases } from "../src/db/repos/jobs.js";
import { dailyUsage, recordUsage } from "../src/db/repos/usage.js";
import { insertUser } from "../src/db/repos/users.js";
import { insertBranch, insertMembership, insertWorld } from "../src/db/repos/worlds.js";
import { createTestDatabase } from "./helpers.js";

const h = (c: string) => `sha256:${c.repeat(64)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
const USER = "usr_heads";

async function newWorld(): Promise<string> {
  const worldId = createId("world");
  await insertWorld(db, { id: worldId, title: "W", description: "", ownerId: USER, createdFromPrompt: null, startEmpty: true, terrain: undefined, storage: { provider: "memory", diskId: worldId, region: null } });
  await insertBranch(db, { worldId, id: "main", name: "Main", createdBy: USER });
  await insertMembership(db, { worldId, userId: USER, role: "owner", grantedBy: USER });
  return worldId;
}

function adv(worldId: string, token: number, expected: number, opId = createId("operation"), hash = h("b")): AdvanceHeadInput {
  return {
    worldId,
    branchId: "main",
    expectedRevision: expected,
    newRevision: expected + 1,
    manifestHash: hash,
    operation: { operationId: opId, authorId: USER, label: "Moved the castle", result: { opId, applied: true } },
    outboxEvent: { topic: "revision.published", payload: { revision: expected + 1 } },
    fencingToken: token,
  };
}

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await insertUser(db, { id: USER, displayName: "Heads", avatarColour: "#F04C12", avatar: { body: "bean", hat: "none", face: "dots" } });
});
afterAll(async () => {
  await t.drop();
});

describe("writer lease", () => {
  it("is exclusive while valid; handover after expiry increments the fencing token", async () => {
    const worldId = await newWorld();
    const a = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-a", ttlMs: 300 });
    expect(a).toMatchObject({ acquired: true, fencingToken: 1 });
    const b1 = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-b", ttlMs: 10_000 });
    expect(b1).toMatchObject({ acquired: false, holderId: "room-a", reason: "held" });
    await sleep(400);
    const b2 = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-b", ttlMs: 10_000 });
    expect(b2).toMatchObject({ acquired: true, fencingToken: 2 });
    // The old holder can no longer renew or release.
    expect(await renewWriterLease(db, { worldId, branchId: "main", holderId: "room-a", fencingToken: 1, ttlMs: 10_000 })).toEqual({ renewed: false });
    expect(await releaseWriterLease(db, { worldId, branchId: "main", holderId: "room-a", fencingToken: 1 })).toBe(false);
    expect((await renewWriterLease(db, { worldId, branchId: "main", holderId: "room-b", fencingToken: 2, ttlMs: 10_000 })).renewed).toBe(true);
    expect(await releaseWriterLease(db, { worldId, branchId: "main", holderId: "room-b", fencingToken: 2 })).toBe(true);
    const c = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-c", ttlMs: 10_000 });
    expect(c).toMatchObject({ acquired: true, fencingToken: 3 });
    expect(await acquireWriterLease(db, { worldId, branchId: "nope", holderId: "x", ttlMs: 1000 })).toMatchObject({ acquired: false, reason: "branchNotFound" });
  });
});

describe("advanceHead", () => {
  let worldId: string;
  let token: number;
  beforeEach(async () => {
    worldId = await newWorld();
    const l = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-1", ttlMs: 60_000 });
    if (!l.acquired) throw new Error("lease");
    token = l.fencingToken;
  });

  it("concurrent advances from the same expected revision: exactly one wins", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => advanceHead(db, adv(worldId, token, 0))));
    const ok = results.filter((r) => r.status === "ok");
    const conflicts = results.filter((r) => r.status === "conflict");
    expect(ok.length).toBe(1);
    expect(conflicts.length).toBe(11);
    for (const c of conflicts) if (c.status === "conflict") expect(c.currentHead.revision).toBe(1);
    const head = await db.query(`SELECT head_revision, head_manifest_hash FROM world_branches WHERE world_id = $1`, [worldId]);
    expect(head.rows[0]).toEqual({ head_revision: 1, head_manifest_hash: h("b") });
    expect((await db.query(`SELECT count(*)::int AS n FROM revisions WHERE world_id = $1`, [worldId])).rows[0]!.n).toBe(1);
    expect((await db.query(`SELECT count(*)::int AS n FROM outbox WHERE world_id = $1`, [worldId])).rows[0]!.n).toBe(1);
  });

  it("a duplicate operation id returns the original result (even from a stale base)", async () => {
    const first = await advanceHead(db, adv(worldId, token, 0, "op_same"));
    expect(first.status).toBe("ok");
    await advanceHead(db, adv(worldId, token, 1));
    const again = await advanceHead(db, adv(worldId, token, 0, "op_same", h("c")));
    expect(again).toEqual({ status: "duplicate", revision: 1, originalResult: { opId: "op_same", applied: true } });
    expect((await db.query(`SELECT head_revision FROM world_branches WHERE world_id = $1`, [worldId])).rows[0]!.head_revision).toBe(2);
  });

  it("a stale fencing token is rejected after failover; the new holder commits", async () => {
    expect((await advanceHead(db, adv(worldId, token, 0))).status).toBe("ok");
    await db.query(`UPDATE world_branches SET lease_expires_at = now() - interval '1 second' WHERE world_id = $1`, [worldId]);
    // Expired lease: even the right token is fenced.
    const expired = await advanceHead(db, adv(worldId, token, 1));
    expect(expired).toMatchObject({ status: "fenced", leaseExpired: true });
    const takeover = await acquireWriterLease(db, { worldId, branchId: "main", holderId: "room-2", ttlMs: 60_000 });
    if (!takeover.acquired) throw new Error("takeover");
    expect(takeover.fencingToken).toBe(token + 1);
    const stale = await advanceHead(db, adv(worldId, token, 1));
    expect(stale).toEqual({ status: "fenced", currentFencingToken: token + 1, leaseHolder: "room-2", leaseExpired: false });
    expect((await advanceHead(db, adv(worldId, takeover.fencingToken, 1))).status).toBe("ok");
  });

  it("is atomic: a failure mid-transaction leaves no revision, operation, outbox row or head move", async () => {
    await expect(
      advanceHead(db, adv(worldId, token, 0, "op_crash"), {
        beforeCommit: async () => {
          throw new Error("simulated crash before commit");
        },
      }),
    ).rejects.toThrow(/simulated crash/);
    const counts = await db.query(
      `SELECT (SELECT count(*)::int FROM revisions WHERE world_id = $1) AS r, (SELECT count(*)::int FROM operations WHERE world_id = $1) AS o,
              (SELECT count(*)::int FROM outbox WHERE world_id = $1) AS x, (SELECT head_revision FROM world_branches WHERE world_id = $1) AS head`,
      [worldId],
    );
    expect(counts.rows[0]).toEqual({ r: 0, o: 0, x: 0, head: 0 });
    // The same operation can then be applied for real.
    expect((await advanceHead(db, adv(worldId, token, 0, "op_crash"))).status).toBe("ok");
  });

  it("writes the outbox row in the same transaction; delivery is tracked", async () => {
    const r = await advanceHead(db, adv(worldId, token, 0));
    if (r.status !== "ok") throw new Error(r.status);
    const pending = (await listPendingOutbox(db, 1000)).filter((o) => o.worldId === worldId);
    expect(pending).toEqual([expect.objectContaining({ id: r.outboxId, topic: "revision.published", payload: { revision: 1 }, revisionNumber: 1 })]);
    await markOutboxDelivered(db, [r.outboxId]);
    expect((await listPendingOutbox(db, 1000)).some((o) => o.id === r.outboxId)).toBe(false);
  });

  it("validates its inputs", async () => {
    await expect(advanceHead(db, { ...adv(worldId, token, 0), newRevision: 5 })).rejects.toThrow(/expectedRevision \+ 1/);
    await expect(advanceHead(db, { ...adv(worldId, token, 0), manifestHash: "nope" })).rejects.toThrow();
    expect(await advanceHead(db, { ...adv(worldId, token, 0), branchId: "ghost" })).toEqual({ status: "branchNotFound" });
  });
});

describe("job leases", () => {
  const selection: SelectionContext = {
    revision: 0,
    capturedAt: 1,
    camera: { position: [0, 2, 5], rotation: [0, 0, 0, 1], fovDeg: 60 },
    ray: null,
    hit: null,
    selected: [],
    markedGround: null,
    paintedRegion: null,
    groupSelection: null,
    player: null,
  };
  const newJob = (worldId: string, jobId = createId("job")) =>
    createJobRecord({ jobId, creatorId: USER, worldId, branchId: "main", baseRevision: 0, prompt: "add trees", selection, provider: { name: "fixture" }, costCategory: "cheap", now: Date.now() });

  it("submission is idempotent per user + key", async () => {
    const worldId = await newWorld();
    const job = newJob(worldId);
    const a = await insertJob(db, { record: job, idempotencyKey: "k1" });
    const b = await insertJob(db, { record: newJob(worldId), idempotencyKey: "k1" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.job.jobId).toBe(job.jobId);
  });

  it("concurrent workers never claim the same job; expired leases are recovered and the old worker is fenced", async () => {
    await db.query(`DELETE FROM jobs`);
    const worldId = await newWorld();
    const j1 = newJob(worldId);
    const j2 = newJob(worldId);
    await insertJob(db, { record: j1, idempotencyKey: j1.jobId });
    await insertJob(db, { record: j2, idempotencyKey: j2.jobId });
    const [c1, c2, c3] = await Promise.all([
      claimNextJob(db, { workerId: "w1", ttlMs: 300 }),
      claimNextJob(db, { workerId: "w2", ttlMs: 60_000 }),
      claimNextJob(db, { workerId: "w3", ttlMs: 60_000 }),
    ]);
    const claimed = [c1, c2, c3].filter(Boolean);
    expect(claimed.length).toBe(2);
    expect(new Set(claimed.map((c) => c!.job.jobId)).size).toBe(2);

    // Make sure w1 holds a short lease; find its job and start it.
    const mine = c1 ?? c3!;
    const lease = { workerId: mine.workerId, leaseToken: mine.leaseToken };
    expect(await applyJobEvent(db, { jobId: mine.job.jobId, event: { type: "start", fence: 0 }, lease })).toMatchObject({ ok: true, job: { status: "planning" } });
    expect(await heartbeatJob(db, { jobId: mine.job.jobId, ...lease, ttlMs: 200 })).toBe(true);

    await db.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1`, [mine.job.jobId]);
    expect(await heartbeatJob(db, { jobId: mine.job.jobId, ...lease, ttlMs: 60_000 })).toBe(false);
    const recovered = await recoverExpiredJobLeases(db);
    expect(recovered).toEqual([{ jobId: mine.job.jobId, action: "requeued" }]);
    const after = await getJob(db, mine.job.jobId);
    expect(after).toMatchObject({ status: "queued", retryCount: 1, fence: 1 });

    // The lost worker can no longer report anything.
    expect(await applyJobEvent(db, { jobId: mine.job.jobId, event: { type: "planned", fence: 0, steps: [] }, lease })).toEqual({ ok: false, error: { code: "leaseLost" } });
    // Another worker picks it up with a higher lease token and the new fence.
    const re = await claimNextJob(db, { workerId: "w9", ttlMs: 60_000 });
    expect(re?.job.jobId).toBe(mine.job.jobId);
    expect(re!.leaseToken).toBeGreaterThan(mine.leaseToken);
    const stale = await applyJobEvent(db, { jobId: mine.job.jobId, event: { type: "start", fence: 0 }, lease: { workerId: "w9", leaseToken: re!.leaseToken } });
    expect(stale).toMatchObject({ ok: false, error: { code: "staleFence" } });
    expect(await applyJobEvent(db, { jobId: mine.job.jobId, event: { type: "start", fence: 1 }, lease: { workerId: "w9", leaseToken: re!.leaseToken } })).toMatchObject({ ok: true });
    const events = await listJobEvents(db, mine.job.jobId);
    expect(events.map((e) => `${e.type}:${e.status}`)).toEqual(["start:planning", "fail:failed", "retry:queued", "start:planning"]);
  });

  it("jobs out of retries stay failed on recovery", async () => {
    const worldId = await newWorld();
    const job = { ...newJob(worldId), maxRetries: 0 };
    await insertJob(db, { record: job, idempotencyKey: job.jobId });
    await db.query(`UPDATE jobs SET created_at = now() - interval '1 day' WHERE job_id = $1`, [job.jobId]);
    const c = await claimNextJob(db, { workerId: "wx", ttlMs: 60_000 });
    expect(c?.job.jobId).toBe(job.jobId);
    await applyJobEvent(db, { jobId: job.jobId, event: { type: "start", fence: 0 }, lease: { workerId: "wx", leaseToken: c!.leaseToken } });
    await db.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1`, [job.jobId]);
    expect(await recoverExpiredJobLeases(db)).toContainEqual({ jobId: job.jobId, action: "failed" });
    expect((await getJob(db, job.jobId))?.status).toBe("failed");
  });
});

describe("usage ledger", () => {
  it("is idempotent per job (and category)", async () => {
    const worldId = await newWorld();
    const entry = { jobId: "job_bill_1", userId: USER, worldId, provider: "anthropic", inputTokens: 1000, outputTokens: 200, estimatedCostMicros: 5000, day: "2026-12-13" };
    expect(await recordUsage(db, entry)).toEqual({ recorded: true });
    expect(await recordUsage(db, entry)).toEqual({ recorded: false });
    expect(await recordUsage(db, { ...entry, category: "meshy", provider: "meshy", inputTokens: 0, outputTokens: 0, estimatedCostMicros: 20_000 })).toEqual({ recorded: true });
    const totals = await dailyUsage(db, { userId: USER, day: "2026-12-13" });
    expect(totals).toEqual({ jobs: 1, inputTokens: 1000, outputTokens: 200, estimatedCostMicros: 25_000 });
  });
});
