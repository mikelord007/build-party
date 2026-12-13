import { existsSync } from "node:fs";
import { contentHash } from "@buildparty/archil";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { worldStateHash } from "../src/world/codec.js";
import { box, joinWorld, type Joined, opId, proposal, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

/** Send a proposal and wait for its outcome (committed / rejected / conflict). */
async function propose(j: Joined, p: { operationId: string } & Record<string, unknown>, type = "edit.propose"): Promise<{ type: string; payload: any }> {
  j.send(type, p);
  return outcome(j, p.operationId);
}

async function outcome(j: Joined, id: string, timeoutMs = 5_000): Promise<{ type: string; payload: any }> {
  let hit: { type: string; payload: any } | undefined;
  await waitFor(
    () =>
      (hit = j.msgs.find(
        (m) => (m.type === "edit.committed" && m.payload.operation.operationId === id) || ((m.type === "edit.rejected" || m.type === "edit.conflict") && m.payload.operationId === id),
      )) !== undefined,
    timeoutMs,
    `outcome of ${id}`,
  );
  return hit as { type: string; payload: any };
}

describe("edits through the room", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  });
  afterAll(async () => {
    await s?.stop();
  });

  const head = (worldId: string) => s.world.services.registry.get(worldId, "main")!.service;

  async function setup(role: "builder" | "player" | "spectator" = "builder") {
    const w = await sharedWorld(s.baseUrl, role, 1);
    const a = await joinWorld(s, w.owner, w.worldId);
    const b = await joinWorld(s, w.guests[0]!, w.worldId);
    await a.next("world.snapshot");
    await b.next("world.snapshot");
    return { ...w, a, b };
  }

  it("A's edit reaches B in order; DB head, manifest and blobs are durable and verify", async () => {
    const { worldId, a, b } = await setup();
    const p1 = proposal(worldId, 1, [{ op: "add", entity: box("crate", [4, 10, 4]) }]);
    const r1 = await propose(a, p1);
    expect(r1.type).toBe("edit.committed");
    const p2 = proposal(worldId, 2, [{ op: "move", id: "crate", transform: { position: [6, 10, 6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }]);
    await propose(a, p2);
    const onB = await b.next("edit.committed", (x) => x.operation.operationId === p2.operationId);
    const revs = b.msgs.filter((m) => m.type === "edit.committed").map((m) => m.payload.operation.revision);
    expect(revs).toEqual([2, 3]);
    expect(onB.operation.actor.userId).toBeDefined();
    expect(onB.manifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const branch = await s.db.query(`SELECT head_revision AS r, head_manifest_hash AS h, head_revision_id AS id FROM world_branches WHERE world_id = $1`, [worldId]);
    expect(branch.rows[0]).toMatchObject({ r: 3, h: onB.manifestHash, id: onB.revisionId });
    const svc = head(worldId);
    const v = await svc.disk.verifyRevision(onB.revisionId);
    expect(v.ok).toBe(true);
    const { manifest, manifestHash } = await svc.disk.readRevision(onB.revisionId);
    expect(manifestHash).toBe(onB.manifestHash);
    for (const c of manifest.snapshots.entities) {
      const bytes = await svc.disk.getBlob(c.hash, "object"); // hash-verified read
      expect(contentHash(bytes)).toBe(c.hash);
    }
    const heights = await svc.disk.getBlob(manifest.terrain.heights, "terrain");
    expect(heights.byteLength).toBeGreaterThan(1000);
    expect(existsSync(s.diskRoot)).toBe(true);
    const timing = svc.timings.at(-1)!;
    expect(timing.totalMs).toBeGreaterThan(0);
    expect(timing.dbMs).toBeGreaterThan(0);
  });

  it("a duplicate operationId returns the original result and creates a single revision", async () => {
    const { worldId, a } = await setup();
    const p = proposal(worldId, 1, [{ op: "add", entity: box("dup", [3, 10, 3]) }]);
    const first = await propose(a, p);
    a.msgs.length = 0;
    const again = await propose(a, p);
    expect(again.type).toBe("edit.committed");
    expect(again.payload.operation.revision).toBe(first.payload.operation.revision);
    expect(again.payload.manifestHash).toBe(first.payload.manifestHash);
    const n = await s.db.query(`SELECT count(*)::int AS n FROM revisions WHERE world_id = $1`, [worldId]);
    expect(n.rows[0]!.n).toBe(2);
  });

  it("castle red (A) + double height (B) from the same base both survive", async () => {
    const { worldId, a, b } = await setup();
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("castle", [5, 10, 5], "#AAAAAA") }]));
    const base = 2;
    const red = proposal(worldId, base, [{ op: "set", id: "castle", field: "material.baseColour", before: "#AAAAAA", value: "#FF0000" }]);
    const tall = proposal(worldId, base, [{ op: "set", id: "castle", field: "transform.scale", before: [1, 1, 1], value: [1, 2, 1] }]);
    a.send("edit.propose", red);
    b.send("edit.propose", tall);
    expect((await outcome(a, red.operationId)).type).toBe("edit.committed");
    expect((await outcome(b, tall.operationId)).type).toBe("edit.committed");
    const castle = head(worldId).state.entities.castle!;
    expect(castle.material.baseColour).toBe("#FF0000");
    expect(castle.transform.scale).toEqual([1, 2, 1]);
  });

  it("two different colours: edit.conflict with both swatches and authors; keepMine resolves", async () => {
    const { worldId, a, b, owner, guests } = await setup();
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("tower", [7, 10, 7], "#AAAAAA") }]));
    const red = proposal(worldId, 2, [{ op: "set", id: "tower", field: "material.baseColour", before: "#AAAAAA", value: "#FF0000" }]);
    expect((await propose(a, red)).type).toBe("edit.committed");
    const blue = proposal(worldId, 2, [{ op: "set", id: "tower", field: "material.baseColour", before: "#AAAAAA", value: "#0000FF" }]);
    const c = await propose(b, blue);
    expect(c.type).toBe("edit.conflict");
    const ch = c.payload.report.changes[0];
    expect(ch.class).toBe("conflict:value");
    expect(ch.current).toBe("#FF0000");
    expect(ch.proposed).toBe("#0000FF");
    expect(ch.currentAuthor.userId).toBe(owner.userId);
    expect(c.payload.choices).toEqual(["keepMine", "keepTheirs", "cancel"]);
    expect(c.payload.people[owner.userId]).toMatchObject({ displayName: "Ana", colour: expect.stringMatching(/^#[0-9A-F]{6}$/) });
    expect(c.payload.people[guests[0]!.userId]).toMatchObject({ displayName: "Ben" });
    const newId = opId("res");
    b.send("edit.resolve", { operationId: blue.operationId, choice: "keepMine", newOperationId: newId });
    expect((await outcome(b, newId)).type).toBe("edit.committed");
    expect(head(worldId).state.entities.tower!.material.baseColour).toBe("#0000FF");
  });

  it("editing a deleted target gives a safe conflict with retarget candidates", async () => {
    const { worldId, a, b } = await setup();
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("barrel", [8, 10, 8]) }, { op: "add", entity: box("barrel2", [9, 10, 8]) }]));
    await propose(a, proposal(worldId, 2, [{ op: "delete", id: "barrel" }]));
    const p = proposal(worldId, 2, [{ op: "set", id: "barrel", field: "material.baseColour", value: "#00FF00" }]);
    const c = await propose(b, p);
    expect(c.type, JSON.stringify(c.payload)).toBe("edit.conflict");
    const ch = c.payload.report.changes[0];
    expect(ch.class).toBe("conflict:deleted");
    expect(ch.retargetCandidates).toContain("barrel2");
    expect(c.payload.choices).toContain("retarget");
    const nid = opId("rt");
    b.send("edit.resolve", { operationId: p.operationId, choice: "retarget", retargetId: "barrel2", newOperationId: nid });
    expect((await outcome(b, nid)).type).toBe("edit.committed");
    expect(head(worldId).state.entities.barrel2!.material.baseColour).toBe("#00FF00");
    expect(head(worldId).state.entities.barrel).toBeUndefined();
  });

  it("undo by A preserves B's later change", async () => {
    const { worldId, a, b } = await setup();
    const nothing = opId("u");
    b.send("edit.undo", { operationId: nothing });
    expect((await outcome(b, nothing)).payload.code).toBe("nothingToUndo");
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("lamp", [2, 10, 9], "#AAAAAA") }]));
    await propose(a, proposal(worldId, 2, [{ op: "set", id: "lamp", field: "material.baseColour", before: "#AAAAAA", value: "#FF0000" }]));
    const moved = { position: [2, 12, 12], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
    await propose(b, proposal(worldId, 3, [{ op: "move", id: "lamp", transform: moved }]));
    const undoId = opId("undo");
    a.send("edit.undo", { operationId: undoId });
    expect((await outcome(a, undoId)).type).toBe("edit.committed");
    const lamp = head(worldId).state.entities.lamp!;
    expect(lamp.material.baseColour).toBe("#AAAAAA");
    expect(lamp.transform.position).toEqual([2, 12, 12]);
    const redoId = opId("redo");
    a.send("edit.redo", { operationId: redoId });
    expect((await outcome(a, redoId)).type).toBe("edit.committed");
    expect(head(worldId).state.entities.lamp!.material.baseColour).toBe("#FF0000");
  });

  it("a reservation blocks another user's edit, is visible in state, and expires", async () => {
    const { worldId, a, b, guests } = await setup();
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("cart", [1, 10, 6]) }]));
    b.send("reserve.acquire", { reservationId: "res_drag1", purpose: "drag", target: { kind: "entities", ids: ["cart"] }, ttlMs: 600 });
    const granted = await b.next("reserve.state", (x) => x.status === "granted");
    expect(granted.holder).toBe(guests[0]!.userId);
    await waitFor(() => a.room.state.reservations?.get("res_drag1") !== undefined, 3_000, "reservation in state");
    const blocked = await propose(a, proposal(worldId, 2, [{ op: "set", id: "cart", field: "material.baseColour", value: "#123456" }]));
    expect(blocked.type).toBe("edit.rejected");
    expect(blocked.payload.code).toBe("reserved");
    expect(blocked.payload.reservedBy).toMatchObject({ userId: guests[0]!.userId, reservationId: "res_drag1" });
    // Whole-world reservations are refused.
    b.send("reserve.acquire", { reservationId: "res_world", purpose: "terrain", target: { kind: "region", region: { min: [-1000, -100, -1000], max: [1000, 100, 1000] } }, ttlMs: 5000 });
    expect((await b.next("reserve.state", (x) => x.reservationId === "res_world")).status).toBe("denied");
    await b.next("reserve.state", (x) => x.reservationId === "res_drag1" && x.status === "expired", 3_000);
    await waitFor(() => a.room.state.reservations.get("res_drag1") === undefined, 3_000, "reservation removed");
    const ok = await propose(a, proposal(worldId, 2, [{ op: "set", id: "cart", field: "material.baseColour", value: "#123456" }]));
    expect(ok.type).toBe("edit.committed");
  });

  it("spectators and players cannot edit", async () => {
    for (const role of ["player", "spectator"] as const) {
      const { worldId, b } = await setup(role);
      const r = await propose(b, proposal(worldId, 1, [{ op: "add", entity: box("nope", [0, 10, 0]) }]));
      expect(r.type).toBe("edit.rejected");
      expect(r.payload.code).toBe("forbidden");
      expect(head(worldId).state.entities.nope).toBeUndefined();
    }
  });

  it("a role downgrade while connected stops edits immediately", async () => {
    const { worldId, a, b, owner, guests } = await setup("builder");
    const ok = await propose(b, proposal(worldId, 1, [{ op: "add", entity: box("before", [0, 10, 2]) }]));
    expect(ok.type).toBe("edit.committed");
    const r = await fetch(`${s.baseUrl}/api/worlds/${worldId}/members/${guests[0]!.userId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "player" }),
    });
    expect(r.status).toBe(200);
    // No wait: the bus delivers synchronously, so the very next edit is refused.
    const denied = await propose(b, proposal(worldId, 2, [{ op: "add", entity: box("after", [0, 10, 3]) }]));
    expect(denied.type).toBe("edit.rejected");
    expect(denied.payload.code).toBe("forbidden");
    expect((await b.next("role.update")).role).toBe("player");
    await waitFor(() => a.room.state.players.get(b.room.sessionId)?.role === "player", 3_000, "role in state");
  });

  it("late joiner gets a snapshot equal to the live state (hash) and the same round", async () => {
    const { worldId, a, owner } = await setup();
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("statue", [3, 10, 1], "#ABCDEF") }]));
    a.send("round.start", { countdownSec: 0 });
    await a.next("round.start");
    await waitFor(() => a.room.state.round?.phase === "running", 3_000, "round running");
    const late = await joinWorld(s, owner, worldId);
    const snap = await late.next("world.snapshot");
    const live = head(worldId).state;
    expect(snap.revision).toBe(live.revision);
    expect(worldStateHash(snap.state)).toBe(worldStateHash(live));
    await waitFor(() => late.room.state.round?.roundId === a.room.state.round.roundId, 3_000, "same round");
    expect(late.room.state.revision).toBe(live.revision);
  });

  it("a client that misses an op resyncs with ordered operations", async () => {
    const { worldId, a, b } = await setup();
    const { matchMaker } = await import("@colyseus/core");
    const room = matchMaker.getLocalRoomById(b.room.roomId) as unknown as { dropNextDeliveries: Map<string, number> };
    room.dropNextDeliveries.set(b.room.sessionId, 1);
    await propose(a, proposal(worldId, 1, [{ op: "add", entity: box("g1", [1, 10, 1]) }]));
    await propose(a, proposal(worldId, 2, [{ op: "add", entity: box("g2", [1, 10, 2]) }]));
    const got = await b.next("edit.committed");
    expect(got.operation.revision).toBe(3); // revision 2 was dropped
    b.send("world.resync", { knownRevision: 1 });
    const rs = await b.next("world.resync");
    expect(rs.mode).toBe("operations");
    expect(rs.operations.map((o: any) => o.revision)).toEqual([2, 3]);
  });
});
