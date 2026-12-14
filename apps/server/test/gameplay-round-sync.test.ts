/**
 * Round state a late joiner cannot read from the authored snapshot, through a real WorldRoom with
 * real SDK clients:
 *  - `round.rules`: the rules the RUNNING round uses (authored `state.rules` may already hold an
 *    unsafe change queued for the next round), sent to joiners and broadcast on change;
 *  - `round.hostLock`: whether rounds are locked to the host and who holds the lock, sent to joiners
 *    and broadcast on change.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commit, gameWorld, lateJoiner, waitFor } from "./gameplay-helpers.js";
import { startWorldServer, type WorldTestServer } from "./world-helpers.js";

describe("round sync for late joiners: active rules and host lock (real room)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  it("a late joiner gets the ACTIVE round's rules (not the queued authored ones); a restart broadcasts the new rules", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    // Joiners get the rules in force right away.
    const r0 = await B.next("round.rules", undefined, 10_000);
    expect(r0.rules.mode).toBe("sandbox");
    expect(r0.queued).toBeNull();

    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => B.room.state.round?.stage === "active", 10_000, "round active");
    const roundId: string = B.room.state.round.roundId;
    await B.next("round.rules", (p) => p.roundId === roundId, 10_000);

    // An unsafe rule change mid-round is queued: authored rules change, the round's do not.
    await commit(s, A, w.worldId, [{ op: "rules.set", field: "mode", value: "race" }, { op: "rules.set", field: "roundDurationSec", value: 120 }]);
    await waitFor(() => (B.room.state.round?.queuedChanges ?? 0) >= 1, 10_000, "change queued");
    const queuedMsg = await B.next("round.rules", (p) => p.queued?.mode === "race", 10_000);
    expect(queuedMsg.rules.mode).toBe("sandbox");
    expect(queuedMsg.rules.roundDurationSec).toBeNull();
    expect(queuedMsg.roundId).toBe(roundId);

    // Late joiner: its snapshot carries the authored (queued) rules; `round.rules` the active ones.
    const L = await lateJoiner(s, w);
    const snap = L.msgs.find((m) => m.type === "world.snapshot")!.payload; // consumed by lateJoiner
    expect(snap.state.rules.mode).toBe("race");
    const lr = await L.next("round.rules", undefined, 10_000);
    expect(lr.rules.mode).toBe("sandbox");
    expect(lr.rules.roundDurationSec).toBeNull();
    expect(lr.queued?.mode).toBe("race");
    expect(lr.queued?.roundDurationSec).toBe(120);
    expect(lr.roundId).toBe(roundId);
    await waitFor(() => L.room.state.environment?.mode === "sandbox", 10_000, "environment shows the active mode");
    expect(L.room.state.round.stage).toBe("active");

    // Restart: the queued rules take effect; everyone (late joiner included) is told.
    A.send("round.start", { countdownSec: 0, restart: true });
    const nr = await L.next("round.rules", (p) => p.rules.mode === "race", 10_000);
    expect(nr.queued).toBeNull();
    expect(nr.rules.roundDurationSec).toBe(120);
    expect(nr.roundId).not.toBe(roundId);
    await B.next("round.rules", (p) => p.rules.mode === "race" && p.queued === null, 10_000);
    await waitFor(() => L.room.state.environment?.mode === "race", 10_000, "environment follows the round's rules");
    await waitFor(() => L.room.state.round?.roundId === nr.roundId, 10_000, "round id synced");
  }, 120_000);

  it("host lock: joiners learn who holds it; lock / unlock is broadcast; a locked round refuses a builder", async () => {
    const w = await gameWorld(s, { builders: 1 });
    const [A, B] = [w.owner, w.builders[0]!];
    const l0 = await B.next("round.hostLock", undefined, 10_000);
    expect(l0).toMatchObject({ locked: false, holderId: null, source: "rules" });
    expect(typeof l0.changedAt).toBe("number");

    const t0 = Date.now();
    await commit(s, A, w.worldId, [{ op: "rules.set", field: "hostLock", value: true }]);
    const onB = await B.next("round.hostLock", (p) => p.locked === true, 10_000);
    expect(onB).toMatchObject({ locked: true, holderId: A.userId, source: "rules" });
    expect(onB.changedAt).toBeGreaterThanOrEqual(t0 - 1_000);
    await A.next("round.hostLock", (p) => p.locked === true && p.holderId === A.userId, 10_000);
    await waitFor(() => B.room.state.round?.hostLocked === true, 10_000, "synced flag agrees");

    // The holder is the only one who may start rounds.
    B.send("round.start", { countdownSec: 0 });
    const refused = await B.next("server.notice", (p) => p.code === "refused", 10_000);
    expect(refused.message).toMatch(/locked/i);

    // A late joiner learns the lock and its holder without waiting for a change.
    const L = await lateJoiner(s, w);
    const ll = await L.next("round.hostLock", undefined, 10_000);
    expect(ll).toMatchObject({ locked: true, holderId: A.userId, source: "rules" });
    expect(ll.changedAt).toBe(onB.changedAt);

    // Unlock: broadcast to everyone, nobody holds it.
    await commit(s, A, w.worldId, [{ op: "rules.set", field: "hostLock", value: false }]);
    const off = await L.next("round.hostLock", (p) => p.locked === false, 10_000);
    expect(off).toMatchObject({ locked: false, holderId: null, source: "rules" });
    expect(off.changedAt).toBeGreaterThanOrEqual(onB.changedAt);
    await B.next("round.hostLock", (p) => p.locked === false, 10_000);
    // No spurious broadcasts: exactly one lock and one unlock reached B after its join message.
    expect(B.msgs.filter((m) => m.type === "round.hostLock").length).toBe(3);
  }, 120_000);
});
