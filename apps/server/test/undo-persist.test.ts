/**
 * Undo/redo history survives a refresh and a server restart: the per-user stack of a branch is
 * persisted (bounded) and its depth is part of the receiving user's `world.snapshot`. Operations
 * the restored stack references are read back from their revisions even when they fall outside the
 * commit service's in-memory preload window.
 */
import { planRedo, planUndo } from "@buildparty/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { CommitService } from "../src/commit/commit-service.js";
import { box, joinWorld, opId, proposal, sharedWorld, startWorldServer } from "./world-helpers.js";

describe("persisted undo stacks", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const c of cleanups.reverse()) await c().catch(() => undefined);
  });

  it("depth in world.snapshot after a refresh; stack + old operations restored after a restart", async () => {
    const s1 = await startWorldServer();
    cleanups.push(() => s1.database.drop());
    const { worldId, owner } = await sharedWorld(s1.baseUrl, "builder", 0);
    let a = await joinWorld(s1, owner, worldId);
    const first = await a.next("world.snapshot");
    // World creation (starter island) may already be on the owner's stack: count from there.
    expect(first.undo).toMatchObject({ redo: 0, redoLabel: null });
    const b = first.undo!.undo;
    const r0 = first.revision;

    const edits = [
      [{ op: "add", entity: box("u1", [3, 10, 3]) }],
      [{ op: "set", id: "u1", field: "material.baseColour", value: "#00AA00" }],
      [{ op: "add", entity: box("u2", [6, 10, 3]) }],
    ];
    for (let i = 0; i < edits.length; i++) {
      a.send("edit.propose", proposal(worldId, r0 + i, edits[i]!, { label: `edit ${i + 1}` }));
      await a.next("edit.committed", (x) => x.operation.revision === r0 + i + 1);
    }
    // Refresh: a new connection gets the depth with the snapshot.
    await a.room.leave();
    a = await joinWorld(s1, owner, worldId);
    expect((await a.next("world.snapshot")).undo).toMatchObject({ undo: b + 3, redo: 0, undoLabel: "edit 3" });
    const u = opId("undo");
    a.send("edit.undo", { operationId: u });
    await a.next("edit.committed", (x) => x.operation.operationId === u);
    await a.room.leave();
    a = await joinWorld(s1, owner, worldId);
    expect((await a.next("world.snapshot")).undo).toMatchObject({ undo: b + 2, redo: 1, undoLabel: "edit 2", redoLabel: "edit 3" });
    const svc1 = s1.world.services.registry.get(worldId, "main")!.service;
    await svc1.flushUndo();
    const disk = svc1.disk;
    await a.room.leave();

    const row = await s1.db.query<{ stack: { undo: unknown[]; redo: unknown[]; ops: Record<string, string> } }>(`SELECT stack FROM undo_stacks WHERE world_id = $1 AND user_id = $2`, [worldId, owner.userId]);
    expect(row.rows[0]!.stack.undo).toHaveLength(b + 2);
    expect(row.rows[0]!.stack.redo).toHaveLength(1);
    await s1.stop({ keepDb: true, keepDisk: true });

    // Restart with a 1-revision preload window: the stack comes from the table and the operations of
    // the older entries are read back from their revisions.
    const svc2 = await CommitService.open({ db: s1.db, disk, worldId, branchId: "main", preloadOperations: 1 });
    expect(svc2.undoDepth(owner.userId)).toMatchObject({ undo: b + 2, redo: 1, undoLabel: "edit 2", redoLabel: "edit 3" });
    expect(planUndo(svc2.undoStacks, owner.userId, svc2.state, svc2.operationLog, opId("u")).ok).toBe(true);
    expect(planRedo(svc2.undoStacks, owner.userId, svc2.state, svc2.operationLog, opId("r")).ok).toBe(true);
    svc2.close();

    // A full server restart on the same database: the snapshot carries the restored depth.
    const s2 = await startWorldServer({ database: s1.database, diskRoot: s1.diskRoot });
    cleanups.push(() => s2.stop({ keepDb: true }));
    const c = await joinWorld(s2, owner, worldId);
    expect((await c.next("world.snapshot")).undo).toMatchObject({ undo: b + 2, redo: 1 });
    const r = opId("redo");
    c.send("edit.redo", { operationId: r });
    await c.next("edit.committed", (x) => x.operation.operationId === r);
    expect(s2.world.services.registry.get(worldId, "main")!.service.state.entities.u2).toBeTruthy();
    await c.room.leave();
  }, 120_000);
});
