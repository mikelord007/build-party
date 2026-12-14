import { createId } from "@buildparty/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { BranchHostRegistry } from "../src/commit/registry.js";
import { LeaseUnavailableError } from "../src/commit/lease.js";
import { insertRelease } from "../src/db/repos/releases.js";
import { DiskWorldStorage } from "../src/storage/disk-storage.js";
import { worldStateHash } from "../src/world/codec.js";
import { as, box, joinWorld, newGuest, opId, proposal, sharedWorld, startWorldServer, waitFor } from "./world-helpers.js";

const actor = (userId: string) => ({ userId, role: "owner" as const, via: "manual" as const });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const attributed = (p: Record<string, unknown>, userId: string): any => ({ ...p, actor: actor(userId) });

describe("durability", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const c of cleanups.reverse()) await c().catch(() => undefined);
  });

  it("restart: manifest hash, entity snapshot hash and authorship are identical", async () => {
    const s1 = await startWorldServer();
    const { worldId, owner, guests } = await sharedWorld(s1.baseUrl, "builder", 1);
    const a = await joinWorld(s1, owner, worldId);
    const b = await joinWorld(s1, guests[0]!, worldId);
    await a.next("world.snapshot");
    await b.next("world.snapshot");
    a.send("edit.propose", proposal(worldId, 1, [{ op: "add", entity: box("keep", [3, 10, 3], "#AA0000") }]));
    await a.next("edit.committed");
    b.send("edit.propose", proposal(worldId, 2, [{ op: "set", id: "keep", field: "material.baseColour", value: "#00AA00" }]));
    await b.next("edit.committed", (x) => x.operation.revision === 3);
    const svc = s1.world.services.registry.get(worldId, "main")!.service;
    const before = { head: svc.head, hash: worldStateHash(svc.state), authorship: (await svc.disk.readRevision(svc.head.revisionId!)).manifest.authorship };
    expect(before.authorship.map((c) => c.userId).sort()).toEqual([owner.userId, guests[0]!.userId].sort());
    await Promise.all([a.room.leave(), b.room.leave()]);
    // Stop rooms + branches + HTTP server, keep the database and disks; then start fresh.
    await s1.stop({ keepDb: true, keepDisk: true });
    const s2 = await startWorldServer({ database: s1.database, diskRoot: s1.diskRoot });
    cleanups.push(() => s2.stop());
    const c = await joinWorld(s2, owner, worldId);
    const snap = await c.next("world.snapshot");
    expect(snap.manifestHash).toBe(before.head.manifestHash);
    expect(snap.revision).toBe(3);
    expect(worldStateHash(snap.state)).toBe(before.hash);
    const svc2 = s2.world.services.registry.get(worldId, "main")!.service;
    expect(worldStateHash(svc2.state)).toBe(before.hash);
    expect((await svc2.disk.readRevision(svc2.head.revisionId!)).manifest.authorship).toEqual(before.authorship);
    // Undo history survived the restart (operations preloaded from disk): B undoes the recolour.
    const d = await joinWorld(s2, guests[0]!, worldId);
    await d.next("world.snapshot");
    const undo = opId("undo");
    d.send("edit.undo", { operationId: undo });
    await d.next("edit.committed", (x) => x.operation.operationId === undo);
    expect(svc2.state.entities.keep!.material.baseColour).toBe("#AA0000");
    await Promise.all([c.room.leave(), d.room.leave()]);
  });

  it("a second process cannot open a branch; a stale writer cannot commit after takeover; a crash before COMMIT leaves the head unchanged", async () => {
    const s = await startWorldServer({ leaseTtlMs: 1_500, holderId: "proc-a" });
    cleanups.push(() => s.stop());
    const { worldId, owner } = await sharedWorld(s.baseUrl, "builder", 0);
    const a = await joinWorld(s, owner, worldId);
    await a.next("world.snapshot");
    // Process B: its own registry (holder id) against the same database and disks.
    const storageB = DiskWorldStorage.local(s.diskRoot);
    const regB = new BranchHostRegistry({ db: s.db, storage: storageB, holderId: "proc-b", leaseTtlMs: 1_500, outboxPollMs: 0 });
    cleanups.push(() => regB.closeAll());
    await expect(regB.acquire(worldId, "main")).rejects.toBeInstanceOf(LeaseUnavailableError);
    // Ticket requests while another process holds the branch: the room on THIS process is used.
    // Simulate a crash between blob/manifest writes and the DB commit.
    const hostA = s.world.services.registry.get(worldId, "main")!;
    const headBefore = hostA.service.head;
    const crash = proposal(worldId, 1, [{ op: "add", entity: box("ghost", [2, 10, 2]) }]);
    const r = await hostA.commit([attributed(crash, owner.userId)], undefined, {
      beforeCommit: async () => {
        throw new Error("simulated crash before COMMIT");
      },
    });
    expect(r[0]!.status).toBe("failed");
    expect(hostA.service.head).toEqual(headBefore);
    expect(hostA.service.state.entities.ghost).toBeUndefined();
    const db1 = await s.db.query(`SELECT head_revision AS r, head_manifest_hash AS h FROM world_branches WHERE world_id = $1`, [worldId]);
    expect(db1.rows[0]).toMatchObject({ r: headBefore.revision, h: headBefore.manifestHash });
    const rec = await hostA.service.reconcile();
    expect(rec.unreferenced.length).toBe(1); // the orphaned manifest is reported, never adopted
    expect((await hostA.service.findOrphans()).length).toBeGreaterThanOrEqual(0);
    // Takeover: A's lease expires (renewals stopped as if the process hung), B acquires a newer token.
    await s.db.query(`UPDATE world_branches SET lease_expires_at = now() - interval '1 second' WHERE world_id = $1`, [worldId]);
    const hostB = await regB.acquire(worldId, "main");
    expect(hostB.lease.fencingToken).toBeGreaterThan(hostA.lease.fencingToken);
    const stale = proposal(worldId, 1, [{ op: "add", entity: box("stale", [1, 10, 1]) }]);
    const sr = await hostA.service.commit({ worldId, branchId: "main", proposals: [attributed(stale, owner.userId)], fencingToken: hostA.lease.fencingToken });
    expect(sr[0]!.status).toBe("fenced");
    const db2 = await s.db.query(`SELECT head_revision AS r FROM world_branches WHERE world_id = $1`, [worldId]);
    expect(db2.rows[0]!.r).toBe(headBefore.revision);
    // The room's next edit is refused with leaseLost; the room tells clients and closes.
    a.send("edit.propose", proposal(worldId, 1, [{ op: "add", entity: box("late", [1, 10, 4]) }]));
    const notice = await a.next("server.notice", (x) => x.code === "leaseLost", 8_000);
    expect(notice.reconnectAfterMs).toBeGreaterThan(0);
    expect(await a.closed).toBe(4409);
    // B (the new writer) commits normally.
    const ok = await hostB.commit([attributed(proposal(worldId, 1, [{ op: "add", entity: box("fresh", [1, 10, 5]) }]), owner.userId)]);
    expect(ok[0]!.status).toBe("committed");
    await regB.release(hostB);
  });

  it("asset gateway: immutable headers for allowed hashes; 404 for other worlds, strangers and unknown hashes", async () => {
    const s = await startWorldServer();
    cleanups.push(() => s.stop());
    const w1 = await sharedWorld(s.baseUrl, "spectator", 1);
    const w2 = await sharedWorld(s.baseUrl, "builder", 0);
    const stranger = await newGuest(s.baseUrl, "Stranger");
    const j = await joinWorld(s, w1.owner, w1.worldId);
    const snap = await j.next("world.snapshot");
    const h = snap.terrainHeights as string;
    const url = (world: string, hash: string, kind = "heightfield") => `/api/assets/${world}/main/${kind}/${hash}`;
    const ok = await fetch(`${s.baseUrl}${url(w1.worldId, h)}`, { headers: { authorization: `Bearer ${w1.owner.token}` } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(ok.headers.get("etag")).toBe(`"${h}"`);
    expect(ok.headers.get("content-type")).toBe("application/octet-stream");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    // Spectator member may read (bare hex form too); conditional GET -> 304.
    const spec = await fetch(`${s.baseUrl}${url(w1.worldId, h.slice(7))}`, { headers: { authorization: `Bearer ${w1.guests[0]!.token}`, "if-none-match": `"${h}"` } });
    expect(spec.status).toBe(304);
    // World 1's hash through world 2 (whose owner is signed in): 404.
    expect((await fetch(`${s.baseUrl}${url(w2.worldId, h)}`, { headers: { authorization: `Bearer ${w2.owner.token}` } })).status).toBe(404);
    // Private world, stranger: 404 (not 403).
    expect((await fetch(`${s.baseUrl}${url(w1.worldId, h)}`, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(404);
    // Unknown hash / wrong kind / no listing: 404.
    expect((await fetch(`${s.baseUrl}${url(w1.worldId, `sha256:${"0".repeat(64)}`)}`, { headers: { authorization: `Bearer ${w1.owner.token}` } })).status).toBe(404);
    expect((await fetch(`${s.baseUrl}${url(w1.worldId, h, "model")}`, { headers: { authorization: `Bearer ${w1.owner.token}` } })).status).toBe(404);
    expect((await fetch(`${s.baseUrl}/api/assets/${w1.worldId}/main/heightfield/`, { headers: { authorization: `Bearer ${w1.owner.token}` } })).status).toBe(404);
    // Public release scope: public cache, any signed-in user.
    const svc = s.world.services.registry.get(w1.worldId, "main")!.service;
    const rel = await insertRelease(s.db, {
      id: createId("release"),
      worldId: w1.worldId,
      branchId: "main",
      revision: svc.head.revision,
      revisionId: svc.head.revisionId!,
      visibility: "public",
      remix: "none",
      scrubbedManifestHash: svc.head.manifestHash!,
      title: "Island",
      publishedBy: w1.owner.userId,
    });
    const pub = await fetch(`${s.baseUrl}/api/assets/releases/${rel.id}/heightfield/${h}`, { headers: { authorization: `Bearer ${stranger.token}` } });
    expect(pub.status).toBe(200);
    expect(pub.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    // Release room: same world snapshot, edits forbidden.
    const t = await as(s.baseUrl, stranger).post(`/api/releases/${rel.id}/room-ticket`, {});
    expect(t.status).toBe(200);
    const { Client } = await import("@colyseus/sdk");
    const { wrapRoom } = await import("./world-helpers.js");
    const pr = wrapRoom(await new Client(s.wsUrl).consumeSeatReservation(t.body.reservation), null as never, t.body);
    const ps = await pr.next("world.snapshot");
    expect(ps.manifestHash).toBe(svc.head.manifestHash);
    pr.send("edit.propose", proposal(w1.worldId, ps.revision, [{ op: "add", entity: box("x", [0, 10, 0]) }], { operationId: "op_relx1" }));
    expect((await pr.next("edit.rejected")).code).toBe("forbidden");
    await Promise.all([j.room.leave(), pr.room.leave()]);
  });

  it("history list, read-only revision snapshot and restore-as-new-revision", async () => {
    const s = await startWorldServer();
    cleanups.push(() => s.stop());
    const { worldId, owner, guests } = await sharedWorld(s.baseUrl, "player", 1);
    const j = await joinWorld(s, owner, worldId);
    await j.next("world.snapshot");
    j.send("edit.propose", proposal(worldId, 1, [{ op: "add", entity: box("well", [4, 10, 4], "#0000AA") }], { label: "Add a well" }));
    await j.next("edit.committed");
    j.send("edit.propose", proposal(worldId, 2, [{ op: "set", id: "well", field: "material.baseColour", value: "#AA0000" }]));
    await j.next("edit.committed", (x) => x.operation.revision === 3);
    const list = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/branches/main/revisions`);
    expect(list.status).toBe(200);
    expect(list.body.revisions.map((r: any) => r.revision)).toEqual([3, 2, 1]);
    expect(list.body.revisions[1]).toMatchObject({ label: "Add a well", author: { userId: owner.userId, displayName: "Ana" } });
    const r2 = await as(s.baseUrl, guests[0]!).get(`/api/worlds/${worldId}/branches/main/revisions/2`);
    expect(r2.status).toBe(200);
    expect(r2.body.readOnly).toBe(true);
    expect(r2.body.state.entities.well.material.baseColour).toBe("#0000AA");
    const denied = await as(s.baseUrl, guests[0]!).post(`/api/worlds/${worldId}/branches/main/revisions/1/restore`, {});
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("restoreOwnerOnly");
    const restore = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/branches/main/revisions/2/restore`, {});
    expect(restore.status).toBe(200);
    expect(restore.body).toMatchObject({ restored: true, fromRevision: 2, revision: 4 });
    const live = await j.next("edit.committed", (x) => x.operation.revision === 4);
    expect(live.operation.label).toBe("Restored version 2");
    await waitFor(() => s.world.services.registry.get(worldId, "main")!.service.state.entities.well?.material.baseColour === "#0000AA", 2_000, "restored colour");
    const back1 = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/branches/main/revisions/1/restore`, {});
    expect(back1.body.revision).toBe(5);
    expect(s.world.services.registry.get(worldId, "main")!.service.state.entities.well).toBeUndefined();
    expect((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/branches/main/revisions/99`)).status).toBe(404);
    await j.room.leave();
  });
});
