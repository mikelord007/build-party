/**
 * Rounds, seats and the revision asset graph through a real WorldRoom with real SDK clients:
 *  - behaviour documents (stored on the disk outside the commit, as templates / the orchestrator
 *    do) and built-in behaviour descriptors are listed by the revision manifest, so
 *    `exportRelease` carries them and the graph check passes; a manifest that omits one fails it;
 *  - deterministic tie-breaks end to end (same-tick win, equal score at time-up);
 *  - multi-seat: one user in two tabs is ONE player (takeover, passive tab, promotion back).
 */
import { createId, type RevisionManifest } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyRevisionGraph } from "../src/commit/graph.js";
import {
  addPrefab,
  applyTemplate,
  charOf,
  commit,
  type GameClient,
  gameWorld,
  head,
  interact,
  place,
  roomOf,
  score,
  sendInput,
  sleep,
  state,
  type V3,
  waitFor,
  worldPos,
} from "./gameplay-helpers.js";
import { joinWorld, startWorldServer, type WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

describe("gameplay rounds, seats and the revision graph (real room)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  async function treasureWorld(chestCount: number, winCount: number) {
    const w = await gameWorld(s, { builders: 1 });
    const chests = Array.from({ length: chestCount }, (_, i) => `chest${i}`);
    await commit(s, w.owner, w.worldId, chests.map((id, i) => addPrefab(id, "treasure-chest", add(w.spawn, [i * 6 - 6, 0, 8]))));
    await applyTemplate(s, w.owner, w.worldId, "treasureHunt", { chests, coins: 100, winCount });
    return { w, chests };
  }

  const near = (worldId: string, id: string): V3 => add(worldPos(s, worldId, id), [0, 0.2, -1.6]);

  async function startRound(A: GameClient, B: GameClient): Promise<void> {
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => B.room.state.round?.stage === "active", 5_000, "round active");
    await sleep(150);
  }

  // ---------------------------------------------------------------------------------------------
  it("6. behaviour documents + built-in descriptors are in the revision graph: export carries them, the graph check passes (and fails when one is unlisted)", async () => {
    const { w } = await treasureWorld(2, 3);
    const svc = head(s, w.worldId);
    const st = state(s, w.worldId);
    const refs = [...new Set(Object.values(st.entities).flatMap((e) => e.behaviours.map((b) => b.ref)))].sort();
    expect(refs.length).toBeGreaterThan(1);
    const revisionId: string = svc.head.revisionId;
    const { manifest } = await svc.disk.readRevision(revisionId);
    const listed = new Set((manifest as RevisionManifest).assets.map((a) => a.hash));
    for (const r of refs) expect(listed.has(r), `manifest lists ${r}`).toBe(true);
    for (const a of (manifest as RevisionManifest).assets.filter((x) => refs.includes(x.hash))) expect(a.kind).toBe("behaviour");

    const graph = await svc.verifyRevision(revisionId);
    expect(graph.errors).toEqual([]);
    expect(graph.ok).toBe(true);
    // Release export follows the manifest only: every behaviour blob is part of it.
    const files = await svc.disk.exportRelease(revisionId);
    const exported = new Set(files.filter((f: any) => f.role === "blob").map((f: any) => f.hash));
    for (const r of refs) expect(exported.has(r), `export carries ${r}`).toBe(true);
    // Every blob the state references (models, recipes, collision meshes, behaviours) is exported.
    const { stateBlobRefs } = await import("../src/commit/graph.js");
    for (const r of stateBlobRefs(st)) expect(exported.has(r.hash), `${r.entityId} ${r.field}`).toBe(true);

    // A revision whose manifest omits a referenced blob FAILS the graph check, even though archil's
    // own verifyRevision (manifest refs only) is satisfied and the blob is still on this disk.
    const { operations } = await svc.disk.readRevision(revisionId);
    const dropped = refs[0]!;
    const badId = createId("revision");
    const bad = { ...manifest, revisionId: badId, assets: manifest.assets.filter((a: any) => a.hash !== dropped), checksums: {} };
    await svc.disk.writeRevision(bad, operations, { updateIndex: false });
    expect((await svc.disk.verifyRevision(badId)).ok).toBe(true);
    const badReport = await verifyRevisionGraph(svc.disk, badId);
    expect(badReport.ok).toBe(false);
    expect(badReport.unlisted.map((u) => u.hash)).toContain(dropped);

    // A commit that references a blob stored nowhere is refused (it could never be exported).
    const ghost = `sha256:${"f".repeat(64)}`;
    await expect(commit(s, w.owner, w.worldId, [{ op: "behaviour.attach", id: "chest0", behaviour: { key: "ghost", ref: ghost, params: {}, enabled: true } }])).rejects.toThrow(/missingReference/);
    expect((await svc.verifyRevision(svc.head.revisionId)).ok).toBe(true);
  });

  // ---------------------------------------------------------------------------------------------
  it("7c. tie-breaks end to end: same-tick win goes to the join-order first; equal score at time-up goes to the earlier scorer", async () => {
    const { w } = await treasureWorld(4, 1); // firstToScore 100
    const [A, B] = [w.owner, w.builders[0]!];
    const room = roomOf(A);
    await startRound(A, B);
    await place(A, near(w.worldId, "chest0"));
    await place(B, near(w.worldId, "chest1"));
    // Both requests land between the same two ticks; B's is handled FIRST (network order).
    room.onInteract(room.seats.get(B.sessionId), { targetId: "chest1", action: "use", seq: 1 });
    room.onInteract(room.seats.get(A.sessionId), { targetId: "chest0", action: "use", seq: 1 });
    const ended = await B.next("round.end", undefined, 5_000);
    expect(ended.reason).toBe("winCondition");
    const users = ended.results.filter((r: any) => r.kind === "user");
    expect(users.map((r: any) => [r.id, r.score, r.rank])).toEqual([
      [A.userId, 100, 1],
      [B.userId, 100, 2],
    ]);
    await waitFor(() => B.room.state.round.stage === "results", 3_000, "results");
    expect(B.room.state.round.winner).toBe(A.userId);

    // Time-up with equal scores: B reached 100 first (earlier tick) -> B wins despite joining later.
    A.send("round.return", {});
    await waitFor(() => B.room.state.round.stage === "lobby", 5_000, "lobby");
    await commit(s, A, w.worldId, [
      { op: "rules.set", field: "winCondition", value: { kind: "firstToScore", score: 1000 } },
      { op: "rules.set", field: "roundDurationSec", value: 10 },
    ]);
    await startRound(A, B);
    await place(B, near(w.worldId, "chest2"));
    await place(A, near(w.worldId, "chest3"));
    interact(B, "chest2");
    await waitFor(() => score(A, B.userId) === 100, 5_000, "B scores first");
    await sleep(200);
    interact(A, "chest3");
    await waitFor(() => score(B, A.userId) === 100, 5_000, "A scores later");
    const timeUp = await B.next("round.end", (e) => e.reason === "timeUp", 15_000);
    expect(timeUp.results.filter((r: any) => r.kind === "user").map((r: any) => [r.id, r.score, r.rank])).toEqual([
      [B.userId, 100, 1],
      [A.userId, 100, 2],
    ]);
    await waitFor(() => B.room.state.round.stage === "results", 3_000, "results");
    expect(B.room.state.round.winner).toBe(B.userId);
  }, 60_000);

  // ---------------------------------------------------------------------------------------------
  it("7d. one user in two tabs is ONE player: the new tab takes over, the old one is passive, scores never double-count", async () => {
    const { w } = await treasureWorld(2, 3);
    const [A, B] = [w.owner, w.builders[0]!];
    const room = roomOf(A);
    const players = (viewer: GameClient, userId: string) => [...viewer.room.state.players.entries()].filter(([, p]: any) => p.userId === userId).map(([sid]) => sid);
    await waitFor(() => players(B, A.userId).length === 1, 3_000, "A visible");
    await place(A, add(w.spawn, [3, 0.5, -3]));
    const before = [...charOf(A).position];

    // Second tab: same user, fresh ticket.
    const j2 = await joinWorld(s, A.guest, w.worldId);
    await j2.next("world.snapshot", undefined, 10_000);
    const A2: GameClient = Object.assign(j2, { guest: A.guest, userId: A.userId, sessionId: j2.room.sessionId, seq: 1 });
    const notice = await A.next("server.notice", (n) => n.code === "openedElsewhere");
    expect(notice.message).toMatch(/another tab/);
    // One avatar for the user (the new tab's), at the old tab's position.
    await waitFor(() => players(B, A.userId).length === 1 && players(B, A.userId)[0] === A2.sessionId, 3_000, "single avatar = new tab");
    expect(Math.hypot(charOf(A2).position[0] - before[0], charOf(A2).position[2] - before[2])).toBeLessThan(0.5);
    expect(room.gameplayHost.session.players().filter((p: any) => p.id === A.userId).length).toBe(1);

    // The passive tab's inputs and interactions are ignored.
    await startRound(A2, B);
    await place(A2, near(w.worldId, "chest0"));
    const at = [...charOf(A2).position];
    for (let i = 0; i < 10; i++) {
      sendInput(A, { move: [0, 1], sprint: true });
      await sleep(33);
    }
    interact(A, "chest0");
    await sleep(400);
    expect(Math.hypot(charOf(A2).position[0] - at[0], charOf(A2).position[2] - at[2])).toBeLessThan(0.3);
    expect(score(B, A.userId)).toBe(0);
    // The active tab plays; the user scores once, as one entry.
    interact(A2, "chest0");
    await waitFor(() => score(B, A.userId) === 100, 5_000, "active tab scores");
    await sleep(300);
    const entries = [...B.room.state.round.scores.values()].filter((x: any) => x.id === A.userId);
    expect(entries.length).toBe(1);
    expect(room.gameplayHost.session.round.playerOrder().filter((id: string) => id === A.userId).length).toBe(1);

    // The active tab closes: the remaining tab is promoted and keeps the same player (score kept).
    await A2.room.leave(true);
    const back = await A.next("server.notice", (n) => n.code === "seatActive");
    expect(back.message).toMatch(/again/);
    await waitFor(() => players(B, A.userId).length === 1 && players(B, A.userId)[0] === A.sessionId, 3_000, "avatar back on the first tab");
    expect(score(B, A.userId)).toBe(100);
    await place(A, near(w.worldId, "chest1"));
    interact(A, "chest1");
    await waitFor(() => score(B, A.userId) === 200, 5_000, "promoted tab plays");
  }, 60_000);
});
