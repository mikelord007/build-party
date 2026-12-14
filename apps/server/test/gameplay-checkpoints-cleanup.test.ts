/**
 * Checkpoint registrations are cleaned up when their content is deleted (real room + SDK clients).
 * Regression: a deleted race track's gates stayed registered; its stale index-0 finish line stayed
 * "the line" in RoundEngine.sequence(), so a later obstacle course's finish was refused as wrongOrder.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPrefab, applyTemplate, commit, events, gameWorld, nextEvent, place, roomOf, sleep, tagged, type V3, waitFor, worldPos } from "./gameplay-helpers.js";
import { startWorldServer, type WorldTestServer } from "./world-helpers.js";

const add = (a: readonly number[], b: readonly number[]): V3 => [a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!];

describe("gameplay: checkpoint cleanup after deleting a course", { timeout: 90_000 }, () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    s = await startWorldServer();
  }, 60_000);
  afterAll(async () => {
    await s?.stop();
  });

  it("race track built, deleted, obstacle course built: the course's finish is accepted (not wrongOrder)", async () => {
    const w = await gameWorld(s, { builders: 0 });
    const A = w.owner;
    const round = () => roomOf(A).gameplayHost.session.round;

    // 1. Race track + race template: its gates (incl. the index-0 start/finish line) register.
    await commit(s, A, w.worldId, [addPrefab("track", "race-track", add(w.spawn, [0, 0, 90]), { size: 30, width: 8, startSlots: 4, checkpoints: 4, barriers: false })]);
    await applyTemplate(s, A, w.worldId, "race", { track: "track", laps: 1, vehicle: "none", powerUps: false });
    const trackCps = tagged(s, w.worldId, "checkpoint", "track");
    expect(trackCps.length).toBe(4);
    await waitFor(() => trackCps.every((id) => round().checkpointReg(id) !== undefined), 5_000, "track checkpoints registered");
    expect(trackCps.some((id) => round().checkpointReg(id)?.finish === true && round().checkpointReg(id)?.index === 0)).toBe(true);

    // 2. Delete the whole track: none of its gates stay registered.
    await commit(s, A, w.worldId, [{ op: "delete", id: "track", cascade: true }]);
    await waitFor(() => trackCps.every((id) => round().checkpointReg(id) === undefined), 5_000, "track checkpoints unregistered");

    // 3. Obstacle course: one checkpoint and a finish gate.
    await commit(s, A, w.worldId, [addPrefab("ocp1", "checkpoint-flag", add(w.spawn, [0, 0, 10])), addPrefab("ofin", "finish-gate", add(w.spawn, [0, 0, 26]))]);
    await applyTemplate(s, A, w.worldId, "obstacleCourse", { checkpoints: ["ocp1"], finish: "ofin", start: null, hazardTag: "hazard" });
    await waitFor(() => round().checkpointReg("ofin") !== undefined, 5_000, "course registered");
    expect(round().sequence()).toEqual({ ids: ["ocp1", "ofin"], loop: false });

    // 4. Run it: checkpoint then finish, both accepted.
    A.send("round.start", { countdownSec: 0 });
    await waitFor(() => A.room.state.round?.stage === "active", 3_000, "active");
    await sleep(200); // players are (re)placed on the tick after the start
    await place(A, add(worldPos(s, w.worldId, "ocp1"), [0, 0.3, 0]), 300);
    await nextEvent(A, (e: any) => e.type === "checkpoint" && e.userId === A.userId);
    await place(A, add(worldPos(s, w.worldId, "ofin"), [0, 0.3, 0]), 300);
    const fin = await nextEvent(A, (e: any) => e.type === "finish" && e.userId === A.userId);
    expect(fin.timeMs).toBeGreaterThan(0);
    expect(events(A).some((e: any) => e.type === "refused" && e.reason === "wrongOrder")).toBe(false);
  });
});
