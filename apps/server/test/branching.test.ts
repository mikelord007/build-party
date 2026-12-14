/**
 * Saves, forks, compare, import, publish, remix, lineage and isolation, against real PostgreSQL,
 * real rooms and the LOCAL storage provider (labelled: no Archil involved here; see
 * branching-live.test.ts for the Archil run).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { builtinRef } from "@buildparty/game-sdk";
import { Client } from "@colyseus/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyRevisionGraph } from "../src/commit/graph.js";
import { parseDiskLocator } from "../src/storage/disk-storage.js";
import { loadReleaseContent } from "../src/publish/loader.js";
import { loadWorldState, worldStateHash } from "../src/world/codec.js";
import { ReleaseStateResponse, WorldImportsResponse } from "@buildparty/protocol";
import { type Guest } from "./helpers.js";
import { as, box, newGuest, proposal, startWorldServer, type WorldTestServer, wrapRoom } from "./world-helpers.js";

type Server = WorldTestServer & { database: { drop(): Promise<void> } };

/** sha256 over every file (path + bytes) under a local disk's ROOT branch. */
function hashRoot(diskRoot: string, diskId: string): string {
  const base = path.join(diskRoot, diskId, "@root", "files");
  const h = createHash("sha256");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(path.relative(base, p)).update("\0").update(readFileSync(p));
    }
  };
  if (existsSync(base)) walk(base);
  return h.digest("hex");
}

async function commit(s: Server, worldId: string, userId: string, changes: unknown[], label = "edit") {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    await host.service.drain();
    const p = { ...proposal(worldId, host.service.head.revision, changes, { label }), actor: { userId, role: "owner", via: "manual" } };
    const [r] = await host.commit([p as never]);
    if (!r || r.status !== "committed") throw new Error(`commit failed: ${JSON.stringify(r)}`);
    return r;
  } finally {
    await s.world.services.registry.release(host);
  }
}

async function stateOf(s: Server, worldId: string) {
  const host = await s.world.services.registry.acquire(worldId, "main");
  try {
    await host.service.drain();
    const st = host.service.state;
    // Content hash (entities, terrain, environment, rules): world/branch ids differ between a parent and its fork.
    const content = createHash("sha256").update(JSON.stringify([st.entities, st.terrain, st.environment, st.rules])).digest("hex");
    return { state: st, head: host.service.head, hash: content, fullHash: worldStateHash(st) };
  } finally {
    await s.world.services.registry.release(host);
  }
}

async function diskOf(s: Server, worldId: string): Promise<string> {
  const r = await s.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [worldId]);
  return r.rows[0]!.d;
}

const spin = () => ({ key: "spin", ref: builtinRef("spin"), params: {}, enabled: true });

describe("branching (local provider)", () => {
  let s: Server;
  let owner: Guest;
  let stranger: Guest;
  let worldId: string;
  beforeAll(async () => {
    s = await startWorldServer();
    owner = await newGuest(s.baseUrl, "Ana");
    stranger = await newGuest(s.baseUrl, "Stranger");
    const created = await as(s.baseUrl, owner).post("/api/worlds", { title: "Castle Island" });
    expect(created.status).toBe(201);
    worldId = created.body.worldId;
    const tower = { ...box("tower", [4, 10, 4], "#AA0000"), behaviours: [spin()] };
    const flag = { ...box("flag", [0, 1, 0], "#00AA00"), parent: "tower" };
    await commit(s, worldId, owner.userId, [
      { op: "add", entity: tower },
      { op: "add", entity: flag },
    ]);
  });
  afterAll(async () => {
    await s?.stop();
  });

  let saveId: string;
  let forkId: string;

  it("named save pins the head with checkpoint, author and timings", async () => {
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/saves`, { label: "Before the fork", note: "secret note about the old mill at midnight" });
    expect(r.status).toBe(201);
    const save = r.body.save;
    saveId = save.saveId;
    const head = await stateOf(s, worldId);
    expect(save).toMatchObject({ revision: head.head.revision, manifestHash: head.head.manifestHash, label: "Before the fork", provider: "local", author: { userId: owner.userId, displayName: "Ana" } });
    const list = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/saves`);
    expect(list.body.saves.map((x: { saveId: string }) => x.saveId)).toContain(saveId);
    const snap = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/saves/${saveId}/snapshot`);
    expect(snap.status).toBe(200);
    expect(snap.body.readOnly).toBe(true);
    expect(Object.keys(snap.body.state.entities)).toEqual(expect.arrayContaining(["flag", "tower"]));
    // Stranger: 404 on every save route.
    expect((await as(s.baseUrl, stranger).get(`/api/worlds/${worldId}/saves`)).status).toBe(404);
    expect((await as(s.baseUrl, stranger).post(`/api/worlds/${worldId}/saves`, { label: "x" })).status).toBe(404);
  });

  it("thumbnail upload: PNG validated, served, linked from history", async () => {
    // 1x1 PNG
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const head = await stateOf(s, worldId);
    const url = `/api/worlds/${worldId}/branches/main/revisions/${head.head.revision}/thumbnail`;
    const up = await as(s.baseUrl, owner).post(url, { mime: "image/png", data: png.toString("base64") });
    expect(up.status).toBe(201);
    const bad = await as(s.baseUrl, owner).post(url, { mime: "image/png", data: Buffer.from("GIF89a-not-a-png-at-all").toString("base64") });
    expect(bad.status).toBe(400);
    const got = await fetch(`${s.baseUrl}${url}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await got.arrayBuffer()).equals(png)).toBe(true);
    expect((await fetch(`${s.baseUrl}${url}`, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(404);
    const hist = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/branches/main/revisions`);
    expect(hist.body.revisions[0].thumbnail.url).toBe(url);
    // Additive: how each revision was made (these commits are manual => human).
    expect(hist.body.revisions[0]).toMatchObject({ via: "human", author: { userId: owner.userId, via: "human" } });
    // World summaries carry the newest thumbnail and live occupancy.
    const mine = await as(s.baseUrl, owner).get("/api/worlds");
    const summary = mine.body.worlds.find((w: { worldId: string }) => w.worldId === worldId);
    expect(summary).toMatchObject({ thumbnail: { url }, currentPlayers: 0 });
  });

  it("fork: storage branch, verified base, parent byte-identical after child edits", async () => {
    const parentDisk = await diskOf(s, worldId);
    const before = hashRoot(s.diskRoot, parentDisk);
    const parentState = await stateOf(s, worldId);
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/fork`, { saveId, title: "Castle Island (fork)" });
    expect(r.status).toBe(201);
    forkId = r.body.worldId;
    expect(r.body.storage.mode).toBe("branch");
    expect(r.body.storage.branch).toMatch(/^bpf-/);
    expect(r.body.source).toMatchObject({ worldId, checkpointId: saveId, revision: parentState.head.revision });
    const forkDisk = await diskOf(s, forkId);
    expect(parseDiskLocator(forkDisk)).toEqual({ diskId: parentDisk, branch: r.body.storage.branch });
    // Fork starts with the parent's content (same state hash), its own room/head.
    const child = await stateOf(s, forkId);
    expect(child.hash).toBe(parentState.hash);
    await commit(s, forkId, owner.userId, [{ op: "add", entity: box("fork-only", [20, 10, 20]) }], "child edit");
    const child2 = await stateOf(s, forkId);
    expect(child2.state.entities["fork-only"]).toBeDefined();
    // Parent: unchanged bytes and state.
    expect(hashRoot(s.diskRoot, parentDisk)).toBe(before);
    const parentAfter = await stateOf(s, worldId);
    expect(parentAfter.hash).toBe(parentState.hash);
    expect(parentAfter.state.entities["fork-only"]).toBeUndefined();
    // Forker owns the fork; a stranger sees nothing.
    expect((await as(s.baseUrl, owner).get(`/api/worlds/${forkId}`)).status).toBe(200);
    expect((await as(s.baseUrl, stranger).get(`/api/worlds/${forkId}`)).status).toBe(404);
    // Fork has its own room.
    const t = await as(s.baseUrl, owner).post(`/api/worlds/${forkId}/room-ticket`, {});
    expect(t.status).toBe(200);
    const room = wrapRoom(await new Client(s.wsUrl).consumeSeatReservation(t.body.reservation), null as never, t.body);
    const snap = await room.next("world.snapshot");
    expect(snap.state.entities["fork-only"]).toBeDefined();
    await room.room.leave();
  });

  it("compare: entity diff by field groups", async () => {
    const child = await stateOf(s, forkId);
    const r = await as(s.baseUrl, owner).get(`/api/worlds/${forkId}/branches/main/compare?from=${child.head.revision - 1}&to=${child.head.revision}`);
    expect(r.status).toBe(200);
    expect(r.body.entities.added.map((e: { id: string }) => e.id)).toEqual(["fork-only"]);
    expect(r.body.entities.counts).toMatchObject({ added: 1, removed: 0 });
  });

  it("nested fork from a fork (auto-save at head) and lineage with exact versions", async () => {
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${forkId}/fork`, {});
    expect(r.status).toBe(201);
    const nested = r.body.worldId as string;
    expect(parseDiskLocator(await diskOf(s, nested)).diskId).toBe(parseDiskLocator(await diskOf(s, worldId)).diskId);
    const st = await stateOf(s, nested);
    expect(st.state.entities["fork-only"]).toBeDefined();
    const lin = await as(s.baseUrl, owner).get(`/api/worlds/${nested}/lineage`);
    expect(lin.status).toBe(200);
    const root = lin.body.root;
    expect(root).toMatchObject({ worldId, kind: "origin", redacted: false });
    const child = root.children.find((c: { worldId: string }) => c.worldId === forkId);
    expect(child.from.checkpointId).toBe(saveId);
    const grand = child.children[0];
    expect(grand).toMatchObject({ worldId: nested, kind: "fork", current: true });
    expect(grand.from.revision).toBe((await stateOf(s, forkId)).head.revision);
  });

  it("import one object with its dependencies from the fork into the parent; undo via revert", async () => {
    const parentBefore = await stateOf(s, worldId);
    const child = await stateOf(s, forkId);
    // The tower (+ its flag child + its behaviour blob).
    await commit(s, forkId, owner.userId, [{ op: "set", id: "tower", field: "material.baseColour", value: "#0000AA" }]);
    const src = await stateOf(s, forkId);
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/import`, { source: { worldId: forkId, revision: src.head.revision }, entityIds: ["tower"], target: { position: [-30, 0, -30] } });
    expect(r.status).toBe(201);
    const imp = r.body.import;
    expect(imp.status).toBe("applied");
    expect(imp.entityIds).toHaveLength(2);
    expect(Object.keys(imp.idMap).sort()).toEqual(["flag", "tower"]);
    const after = await stateOf(s, worldId);
    const newTower = after.state.entities[imp.idMap.tower]!;
    expect(newTower.material.baseColour).toBe("#0000AA");
    expect(newTower.behaviours[0]!.ref).toBe(builtinRef("spin"));
    expect(after.state.entities[imp.idMap.flag]!.parent).toBe(imp.idMap.tower);
    expect(after.head.revision).toBe(parentBefore.head.revision + 1);
    // Attribution keeps the original creator.
    const host = await s.world.services.registry.acquire(worldId, "main");
    const { manifest } = await host.service.disk.readRevision(host.service.head.revisionId!);
    await s.world.services.registry.release(host);
    expect(manifest.attribution.some((a) => a.worldId === forkId && a.authorName === "Ana")).toBe(true);
    // Per-entity attribution, persisted at import time.
    const attr = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/imports`);
    expect(attr.status).toBe(200);
    expect(attr.body.branchId).toBe("main");
    expect(attr.body.imports.map((x: { entityId: string }) => x.entityId).sort()).toEqual(Object.values(imp.idMap as Record<string, string>).sort());
    for (const x of attr.body.imports) {
      expect(x).toMatchObject({ importId: imp.importId, sourceWorldId: forkId, sourceReleaseId: null, sourceTitle: "Castle Island (fork)", sourceRevision: src.head.revision, importedBy: { userId: owner.userId, displayName: "Ana" } });
      expect(Number.isNaN(Date.parse(x.at))).toBe(false);
    }
    expect((await as(s.baseUrl, stranger).get(`/api/worlds/${worldId}/imports`)).status).toBe(404);
    // Stranger cannot import from a private world (404).
    expect((await as(s.baseUrl, stranger).post(`/api/worlds/${worldId}/import`, { source: { worldId: forkId, revision: child.head.revision }, entityIds: ["tower"], target: { position: [0, 0, 0] } })).status).toBe(404);
    // Revert removes it again.
    const rv = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/imports/${imp.importId}/revert`, {});
    expect(rv.status).toBe(200);
    const reverted = await stateOf(s, worldId);
    expect(reverted.state.entities[imp.idMap.tower]).toBeUndefined();
    expect(Object.keys(reverted.state.entities).sort()).toEqual(Object.keys(parentBefore.state.entities).sort());
    expect((await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/imports`)).body.imports).toEqual([]);
  });

  let releaseId: string;
  let remixWorldId: string;

  it("publish refuses private text copied into the world, then pins a scrubbed release", async () => {
    // A private note copied into an object name: the byte scan refuses the publication.
    await commit(s, worldId, owner.userId, [{ op: "add", entity: { ...box("leak", [8, 10, 8]), name: "secret note about the old mill at midnight" } }]);
    const refused = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/releases`, { title: "Castle Island", visibility: "public", remixAllowed: true });
    expect(refused.status).toBe(409);
    await commit(s, worldId, owner.userId, [{ op: "delete", id: "leak" }]);
    // Owner's user id in a name is pseudonymised by the scrub.
    await commit(s, worldId, owner.userId, [{ op: "set", id: "tower", field: "name", value: `Tower of ${owner.userId}` }]);
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/releases`, { title: "Castle Island", description: "Climb the tower.", visibility: "public", remixAllowed: true });
    expect(r.status).toBe(201);
    releaseId = r.body.release.releaseId;
    expect(r.body.release).toMatchObject({ visibility: "public", remixAllowed: true, creatorName: "Ana", playCount: 0 });
    // Scrub: no private ids/texts in any exported byte.
    const content = (await loadReleaseContent(s.db, s.world.services.storage, releaseId))!;
    const files = await content.disk.exportScrubbedRelease(releaseId);
    expect(files.length).toBeGreaterThan(3);
    const ops = await s.db.query<{ id: string }>(`SELECT operation_id AS id FROM operations WHERE world_id = $1`, [worldId]);
    const needles = [owner.userId, stranger.userId, "old mill at midnight", ...ops.rows.map((o) => o.id)];
    for (const f of files) {
      const bytes = f.role === "blob" ? await content.disk.getBlob(f.hash, f.kind) : await content.disk.storage.read(content.disk.ref, f.key);
      const text = Buffer.from(bytes).toString("latin1");
      for (const n of needles) expect(text.includes(n), `${f.key} contains ${n}`).toBe(false);
    }
    const st = await loadWorldState(content.disk, content.manifest);
    expect(st.state.entities.tower!.name).toMatch(/^Tower of anon-[0-9a-f]{16}$/);
    // Lineage of a fork's parent is not named in the release.
    expect(content.manifest.parentRevisionId).toBeNull();
  });

  it("publication pinning: draft edits after publishing do not change the release", async () => {
    const before = (await loadReleaseContent(s.db, s.world.services.storage, releaseId))!;
    await commit(s, worldId, owner.userId, [{ op: "add", entity: box("draft-later", [12, 10, 12]) }]);
    const after = (await loadReleaseContent(s.db, s.world.services.storage, releaseId))!;
    expect(after.manifestHash).toBe(before.manifestHash);
    const st = await loadWorldState(after.disk, after.manifest);
    expect(st.state.entities["draft-later"]).toBeUndefined();
    expect(st.state.entities.tower).toBeDefined();
  });

  it("asset gateway serves blobs of a past revision with ?revision=N (same access as the world)", async () => {
    const disk = s.world.services.storage.open(await diskOf(s, worldId));
    const head = await stateOf(s, worldId);
    const headManifest = (await disk.readRevision(head.head.revisionId!)).manifest;
    const headHashes = new Set(headManifest.snapshots.entities.map((c) => c.hash));
    const revs = await s.db.query<{ number: number; id: string }>(`SELECT number, id FROM revisions WHERE world_id = $1 AND branch_id = 'main' ORDER BY number`, [worldId]);
    let found: { n: number; hash: string } | null = null;
    for (const r of revs.rows) {
      const m = (await disk.readRevision(r.id)).manifest;
      const h = m.snapshots.entities.map((c) => c.hash).find((x) => !headHashes.has(x));
      if (h) {
        found = { n: r.number, hash: h };
        break;
      }
    }
    expect(found).not.toBeNull();
    const url = `${s.baseUrl}/api/assets/${worldId}/main/snapshot/${found!.hash}`;
    const auth = (g: Guest) => ({ headers: { authorization: `Bearer ${g.token}` } });
    expect((await fetch(url, auth(owner))).status).toBe(404); // not in the head
    const ok = await fetch(`${url}?revision=${found!.n}`, auth(owner));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toContain("private");
    expect((await fetch(`${url}?revision=${found!.n}`, auth(stranger))).status).toBe(404);
    expect((await fetch(`${url}?revision=9999`, auth(owner))).status).toBe(404);
    expect((await fetch(`${url}?revision=abc`, auth(owner))).status).toBe(404);
  });

  it("stranger: plays (separate parties), remixes into a NEW disk, sees redacted lineage, cannot edit or read private data", async () => {
    // Private data: 404 everywhere.
    for (const p of [`/api/worlds/${worldId}`, `/api/worlds/${worldId}/saves`, `/api/worlds/${worldId}/lineage`, `/api/worlds/${worldId}/behind/branching`, `/api/worlds/${worldId}/branches/main/revisions`, `/api/worlds/${forkId}/lineage`]) {
      expect((await as(s.baseUrl, stranger).get(p)).status, p).toBe(404);
    }
    expect((await as(s.baseUrl, stranger).post(`/api/worlds/${worldId}/fork`, {})).status).toBe(404);
    expect((await as(s.baseUrl, stranger).post(`/api/worlds/${worldId}/releases`, { title: "x", visibility: "public" })).status).toBe(404);
    // Gallery + card.
    const g = await as(s.baseUrl, stranger).get("/api/gallery?limit=10");
    expect(g.status).toBe(200);
    expect(g.body.cards.map((c: { releaseId: string }) => c.releaseId)).toContain(releaseId);
    expect(g.body.cards.find((c: { releaseId: string }) => c.releaseId === releaseId)).toMatchObject({ remixCount: 0, remixedFrom: null, remixAllowed: true });
    // Signed out: the gallery still works (public releases only).
    const anon = await as(s.baseUrl, null).get("/api/gallery?limit=10");
    expect(anon.status).toBe(200);
    expect(anon.body.cards.map((c: { releaseId: string }) => c.releaseId)).toContain(releaseId);
    // Read-only release state (scrubbed), with remixAllowed.
    const rs = await as(s.baseUrl, stranger).get(`/api/releases/${releaseId}/state`);
    expect(rs.status).toBe(200);
    expect(ReleaseStateResponse.safeParse(rs.body).success).toBe(true);
    expect(rs.body).toMatchObject({ releaseId, readOnly: true, remixAllowed: true, canImport: true, scrubbed: true });
    expect(rs.body.state.entities.tower.name).toMatch(/^Tower of anon-/);
    expect(rs.body.state.entities["draft-later"]).toBeUndefined();
    expect((await as(s.baseUrl, null).get(`/api/releases/${releaseId}/state`)).status).toBe(401);
    // Play: two separate parties; play role; edits rejected.
    const t1 = await as(s.baseUrl, stranger).post(`/api/releases/${releaseId}/room-ticket`, { partyId: "party-one" });
    const t2 = await as(s.baseUrl, owner).post(`/api/releases/${releaseId}/room-ticket`, { partyId: "party-two" });
    expect(t1.status).toBe(200);
    expect(t1.body.role).toBe("player");
    const r1 = wrapRoom(await new Client(s.wsUrl).consumeSeatReservation(t1.body.reservation), null as never, t1.body);
    const r2 = wrapRoom(await new Client(s.wsUrl).consumeSeatReservation(t2.body.reservation), null as never, t2.body);
    const snap = await r1.next("world.snapshot");
    await r2.next("world.snapshot");
    expect(r1.room.roomId).not.toBe(r2.room.roomId);
    expect(snap.state.entities["draft-later"]).toBeUndefined();
    expect(snap.state.entities.tower.name).toMatch(/^Tower of anon-/);
    r1.send("edit.propose", proposal(worldId, snap.revision, [{ op: "add", entity: box("x", [0, 10, 0]) }], { operationId: "op_strangeredit1" }));
    expect((await r1.next("edit.rejected")).code).toBe("forbidden");
    const card = await as(s.baseUrl, stranger).get(`/api/releases/${releaseId}`);
    expect(card.body.release.playCount).toBe(2);
    expect(card.body.release.currentPlayers).toBe(2);
    await Promise.all([r1.room.leave(), r2.room.leave()]);
    // Gateway: release hashes only; draft-only hashes 404.
    const draft = await stateOf(s, worldId);
    const draftChunk = (await s.world.services.storage.open(await diskOf(s, worldId)).readRevision(draft.head.revisionId!)).manifest.snapshots.entities[0]!.hash;
    const relChunk = (await loadReleaseContent(s.db, s.world.services.storage, releaseId))!.manifest.snapshots.entities[0]!.hash;
    expect((await fetch(`${s.baseUrl}/api/assets/releases/${releaseId}/snapshot/${relChunk}`, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(200);
    if (draftChunk !== relChunk) expect((await fetch(`${s.baseUrl}/api/assets/releases/${releaseId}/snapshot/${draftChunk}`, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(404);
    // Remix: NEW disk (not a branch), only release files, owned by the stranger.
    const rm = await as(s.baseUrl, stranger).post(`/api/releases/${releaseId}/remix`, { title: "My Island" });
    expect(rm.status).toBe(201);
    expect(rm.body.storage).toMatchObject({ mode: "copy", branch: null });
    const remixDisk = await diskOf(s, rm.body.worldId);
    expect(parseDiskLocator(remixDisk).branch).toBeNull();
    expect(remixDisk).not.toBe(parseDiskLocator(await diskOf(s, worldId)).diskId);
    const remixState = await stateOf(s, rm.body.worldId);
    expect(remixState.state.entities.tower).toBeDefined();
    expect(remixState.state.entities["draft-later"]).toBeUndefined();
    expect(remixState.state.entities.tower!.behaviours[0]!.ref).toBe(builtinRef("spin"));
    // Playable from the release files alone: full graph check on the copy's own disk.
    const graph = await verifyRevisionGraph(s.world.services.storage.open(remixDisk), remixState.head.revisionId!);
    expect(graph.errors).toEqual([]);
    // The remix disk holds no draft revision of the source and none of its private strings.
    const remixFiles = readdirSync(path.join(s.diskRoot, remixDisk, "@root", "files"), { recursive: true }).map(String);
    const draftRevisions = await s.db.query<{ id: string }>(`SELECT id FROM revisions WHERE world_id = $1`, [worldId]);
    for (const rev of draftRevisions.rows) expect(remixFiles.some((f) => f.includes(rev.id))).toBe(false);
    // Remixer can edit their copy; the source is unchanged.
    await commit(s, rm.body.worldId, stranger.userId, [{ op: "delete", id: "tower", cascade: true }]);
    expect((await stateOf(s, worldId)).state.entities.tower).toBeDefined();
    // Gallery card counts the remix.
    const g2 = await as(s.baseUrl, stranger).get("/api/gallery?limit=10");
    expect(g2.body.cards.find((c: { releaseId: string }) => c.releaseId === releaseId).remixCount).toBe(1);
    // Import from the release into the remix: attribution hides the private source world id.
    const ir = await as(s.baseUrl, stranger).post(`/api/worlds/${rm.body.worldId}/import`, { source: { releaseId }, entityIds: ["tower"], target: { position: [-30, 0, -30] } });
    expect(ir.status).toBe(201);
    remixWorldId = rm.body.worldId;
    const ia = await as(s.baseUrl, stranger).get(`/api/worlds/${rm.body.worldId}/imports`);
    expect(WorldImportsResponse.safeParse(ia.body).success).toBe(true);
    expect(ia.body.imports.length).toBe(2);
    expect(ia.body.imports[0]).toMatchObject({ sourceWorldId: null, sourceReleaseId: releaseId, sourceTitle: "Castle Island", importedBy: { userId: stranger.userId } });
    // Lineage from the remixer's side: the private source is shown only through its public release.
    const lin = await as(s.baseUrl, stranger).get(`/api/worlds/${rm.body.worldId}/lineage`);
    expect(lin.status).toBe(200);
    const root = lin.body.root;
    expect(root.worldId).toBeNull();
    expect(root.redacted).toBe(false);
    expect(root.releases.map((x: { releaseId: string }) => x.releaseId)).toContain(releaseId);
    expect(root.releases.find((x: { releaseId: string }) => x.releaseId === releaseId).remixAllowed).toBe(true);
    expect(Number.isNaN(Date.parse(root.createdAt))).toBe(false);
    // The owner's private forks are redacted placeholders (no id, no title).
    const forks = root.children.filter((c: { redacted: boolean }) => c.redacted);
    expect(forks.length).toBeGreaterThanOrEqual(1);
    for (const f of forks) {
      expect(f).toMatchObject({ worldId: null, title: "Private world", creatorName: null, createdAt: null });
      expect(f.from.revisionId).toBeNull();
      expect(f.from.checkpointId).toBeNull();
    }
    const mine = root.children.find((c: { worldId: string | null }) => c.worldId === rm.body.worldId);
    expect(mine).toMatchObject({ kind: "remix", current: true });
    expect(mine.from.releaseId).toBe(releaseId);
    expect(typeof mine.createdAt).toBe("string");
    // The remix's own card in "remixed from" terms (signed in: source shown through its release only).
    const relCard = await as(s.baseUrl, owner).get(`/api/releases/${releaseId}`);
    expect(relCard.body.release.remixCount).toBe(1);
    const serialized = JSON.stringify(lin.body);
    expect(serialized.includes(forkId)).toBe(false);
    expect(serialized.includes("Castle Island (fork)")).toBe(false);
    // Release lineage endpoint for the stranger.
    expect((await as(s.baseUrl, stranger).get(`/api/releases/${releaseId}/lineage`)).status).toBe(200);
  });

  it("unpublish: owner only; then strangers get 404 and cannot play", async () => {
    const other = await newGuest(s.baseUrl, "Other");
    expect((await as(s.baseUrl, stranger).post(`/api/releases/${releaseId}/unpublish`, {})).status).toBe(404);
    const mine = await as(s.baseUrl, owner).get("/api/me/releases");
    expect(mine.body.releases.map((r: { releaseId: string }) => r.releaseId)).toContain(releaseId);
    const u = await as(s.baseUrl, owner).post(`/api/releases/${releaseId}/unpublish`, {});
    expect(u.status).toBe(200);
    expect(u.body.release.unpublishedAt).not.toBeNull();
    expect((await as(s.baseUrl, other).get(`/api/releases/${releaseId}`)).status).toBe(404);
    expect((await as(s.baseUrl, other).post(`/api/releases/${releaseId}/room-ticket`, {})).status).toBe(404);
    expect((await as(s.baseUrl, other).get("/api/gallery")).body.cards.map((c: { releaseId: string }) => c.releaseId)).not.toContain(releaseId);
    // Import attribution: the source is no longer a public release and the stranger cannot open the source world => title hidden.
    const ia = await as(s.baseUrl, stranger).get(`/api/worlds/${remixWorldId}/imports`);
    expect(ia.body.imports.length).toBe(2);
    for (const x of ia.body.imports) expect(x).toMatchObject({ sourceWorldId: null, sourceReleaseId: releaseId, sourceTitle: null });
  });

  it("behind the world: branch provenance, ancestry, saves", async () => {
    const r = await as(s.baseUrl, owner).get(`/api/worlds/${forkId}/behind/branching`);
    expect(r.status).toBe(200);
    expect(r.body.provenance).toMatchObject({ storage: "local", storageMode: "branch" });
    expect(r.body.provenance.label).toMatch(/not Archil/);
    expect(r.body.ancestry[0]).toMatchObject({ kind: "fork", worldId, sourceCheckpointId: saveId, redacted: false });
    const b = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind`);
    expect(b.body.branching.url).toContain("/behind/branching");
    expect(b.body.storage.modeLabel).toBe("Saved on this server's disk (local dev mode)");
  });

  it("revision via: agent operations read as via=agent", async () => {
    const host = await s.world.services.registry.acquire(worldId, "main");
    try {
      await host.service.drain();
      const p = { ...proposal(worldId, host.service.head.revision, [{ op: "add", entity: box("agent-made", [30, 10, 30]) }], { label: "agent edit" }), actor: { userId: owner.userId, role: "owner", via: "agent" } };
      const [r] = await host.commit([p as never]);
      expect(r?.status).toBe("committed");
    } finally {
      await s.world.services.registry.release(host);
    }
    const hist = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/branches/main/revisions?limit=2`);
    expect(hist.body.revisions[0]).toMatchObject({ label: "agent edit", via: "agent", author: { via: "agent" } });
    expect(hist.body.revisions[1].via).toBe("human");
    // Human-readable labels say "version" (JSON field names unchanged).
    const all = await as(s.baseUrl, owner).get(`/api/worlds/${forkId}/branches/main/revisions?limit=100`);
    expect(all.body.revisions.some((r: { label: string }) => /^Forked from ".*" at version \d+$/.test(r.label))).toBe(true);
    await commit(s, worldId, owner.userId, [{ op: "delete", id: "agent-made" }]);
  });
});
