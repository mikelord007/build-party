/**
 * Checkpoint registrations follow the instances / entities that made them: a dropped behaviour
 * instance unregisters its checkpoints, and a world update drops registrations whose entity is gone.
 * (Regression: a deleted race track's index-0 finish line stayed "the line" and a later obstacle
 * course's finish was refused as wrongOrder.)
 */
import { describe, expect, it } from "vitest";
import { doc } from "../src/index.js";
import { ent, game, inst, world } from "./helpers.js";

const ids = (g: { session: { round: { checkpointIds(): string[] } } }) => g.session.round.checkpointIds().sort();

describe("checkpoint registration cleanup", () => {
  it("a dropped behaviour instance unregisters the checkpoints it registered (entity kept or deleted)", async () => {
    const line = ent("line", { position: [0, 0, 20], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 0, lap: true })] });
    const gate = ent("gate", { position: [0, 0, 60], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 1 })] });
    const st = world([line, gate]);
    const g = await game(st);
    g.run(3);
    expect(ids(g)).toEqual(["gate", "line"]);

    // Behaviour removed, entity kept.
    g.setState(world([{ ...line, behaviours: [] }, gate]));
    g.run(2);
    expect(ids(g)).toEqual(["gate"]);
    // Entity deleted with its behaviour.
    g.setState(world([{ ...line, behaviours: [] }]));
    g.run(2);
    expect(ids(g)).toEqual([]);
    expect(g.session.round.sequence().ids).toEqual([]);
  });

  it("setWorld drops a registration whose entity was deleted even when the registering instance survives", async () => {
    const marker = doc("mark-gates", { rules: [{ on: { type: "start" }, do: [{ type: "makeCheckpoint", target: { tag: "gate" }, index: 1 }] }] });
    const ctl = ent("ctl", { position: [0, 0, 0], collision: "none", behaviours: [inst("m", marker)] });
    const g1 = ent("g1", { position: [0, 0, 30], collision: "none", tags: ["gate"] });
    const g2 = ent("g2", { position: [0, 0, 60], collision: "none", tags: ["gate"] });
    const g = await game(world([ctl, g1, g2]), [marker]);
    g.run(3);
    expect(ids(g)).toEqual(["g1", "g2"]);
    g.setState(world([ctl, g2]));
    expect(g.session.runtime.hasInstance("ctl#m")).toBe(true); // instance unchanged, not restarted
    expect(ids(g)).toEqual(["g2"]);
  });

  it("deleted race track (index-0 finish line) then obstacle course: the course's own finish is the line, finishing is accepted", async () => {
    const line = ent("trk-line", { position: [0, 0, 20], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 0, lap: true })] });
    const gate = ent("trk-gate", { position: [0, 0, 60], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 1 })] });
    const spawn = ent("spawnA", { position: [40, 0, 0], collision: "none" });
    const g = await game(world([line, gate, spawn], { spawnPoints: ["spawnA"], winCondition: { kind: "firstToFinish" } }));
    g.run(3);
    expect(g.session.round.sequence().ids).toContain("trk-line");

    const cp = ent("oc-cp", { position: [0, 0, -30], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 1 })] });
    const fin = ent("oc-fin", { position: [0, 0, -60], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 2, finish: true })] });
    g.setState(world([spawn, cp, fin], { spawnPoints: ["spawnA"], winCondition: { kind: "firstToFinish" }, laps: 1 }));
    g.run(3);
    expect(g.session.round.sequence()).toEqual({ ids: ["oc-cp", "oc-fin"], loop: false });

    g.addPlayer("u1", { role: "owner", position: [40, 0, 0] });
    g.run(2);
    expect(g.session.startRound("u1", { countdownSec: 0 }).ok).toBe(true);
    g.run(2);
    expect(g.session.round.phase).toBe("active");
    const r = g.session.round;
    const t0 = g.session.tick + 1000; // far apart in time: never "tooFast"
    expect(r.checkpoint("u1", "oc-cp", t0)).toMatchObject({ ok: true, finished: false });
    expect(r.checkpoint("u1", "oc-fin", t0 + 1000)).toMatchObject({ ok: true, finished: true });
  });
});
