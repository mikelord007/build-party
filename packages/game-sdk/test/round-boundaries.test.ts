/**
 * Round boundaries: restart ordering (players placed before the round is active), deterministic
 * same-tick tie-breaks, and no event leakage across return-to-build / restart.
 */
import { describe, expect, it } from "vitest";
import { doc } from "../src/index.js";
import { dist, ent, game, inst, world } from "./helpers.js";

describe("round boundaries", () => {
  it("a deferred (re)start places players BEFORE the round is active: proximity checkpoints cannot fire early", async () => {
    const st = world(
      [
        ent("cp0", { position: [0, 0, 20], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 0, total: 2 })] }),
        ent("cp1", { position: [0, 0, 80], collision: "none", behaviours: [inst("checkpoint", "checkpoint", { index: 1, total: 2, finish: true })] }),
        ent("spawnA", { position: [40, 0, 0], collision: "none" }),
      ],
      { spawnPoints: ["spawnA"], winCondition: { kind: "firstToFinish" } },
    );
    const g = await game(st);
    // u1 stands right on checkpoint 0 (where the last round / build mode left them).
    g.addPlayer("u1", { role: "owner", position: [0, 0, 20] });
    g.run(5); // checkpoints register (instance start rules)
    // An edit just before the start: a new instance's `start` is pending, so placement is deferred.
    g.setState(world([...Object.values(st.entities), ent("deco", { position: [-30, 0, 0], behaviours: [inst("spin", "spin")] })], st.rules));
    expect(g.session.runtime.hasPending("start")).toBe(true);
    const r = g.session.startRound("u1", { countdownSec: 0 });
    expect(r.ok).toBe(true);
    // Held: not reported active before placement.
    expect(g.session.round.phase).toBe("countdown");
    expect(g.session.drainEvents().some((e) => e.type === "phase" && e.phase === "active")).toBe(false);
    let activeAt: number[] | null = null;
    for (let i = 0; i < 10; i++) {
      g.step();
      const sawActive = g.events.some((e) => e.type === "phase" && e.phase === "active");
      if (sawActive && !activeAt) activeAt = [...(g.session.player("u1")?.position ?? [])];
    }
    expect(g.session.round.phase).toBe("active");
    // When the round went active, u1 was already at the spawn slot, far from checkpoint 0.
    expect(activeAt).not.toBeNull();
    expect(dist(activeAt!, [40, 0, 0])).toBeLessThan(2);
    expect(dist(g.char("u1").position, [40, 0, 0])).toBeLessThan(2);
    expect(g.events.some((e) => e.type === "checkpoint")).toBe(false);
    expect(g.session.round.progress.get("u1")?.next).toBe(0);
  });

  it("an immediate start (nothing pending) is active at once with players already placed", async () => {
    const st = world([ent("spawnA", { position: [40, 0, 0], collision: "none" })], { spawnPoints: ["spawnA"] });
    const g = await game(st);
    g.addPlayer("u1", { role: "owner", position: [0, 0, 0] });
    g.run(3);
    expect(g.session.startRound("u1", { countdownSec: 0 }).ok).toBe(true);
    expect(g.session.round.phase).toBe("active");
    expect(dist(g.session.player("u1")!.position, [40, 0, 0])).toBeLessThan(2);
  });

  it("firstToScore reached by two players in the SAME tick: winner = documented tie-break (join order), not processing order", async () => {
    const scorer = doc("scorer", { rules: [{ on: { type: "interact" }, do: [{ type: "addScore", players: "event", amount: 100 }] }] });
    const st = world(
      [ent("a", { position: [0, 0, 5], behaviours: [inst("s", scorer)] }), ent("b", { position: [5, 0, 5], behaviours: [inst("s", scorer)] })],
      { winCondition: { kind: "firstToScore", score: 100 } },
    );
    const g = await game(st, [scorer]);
    g.addPlayer("u1", { role: "owner", position: [0, 0, 0] }); // joined first
    g.addPlayer("u2", { role: "builder", position: [5, 0, 0] });
    g.run(3);
    expect(g.session.startRound("u1", { countdownSec: 0 }).ok).toBe(true);
    g.run(2);
    // u2's request is processed first within the tick.
    expect(g.session.interact("u2", "b").ok).toBe(true);
    expect(g.session.interact("u1", "a").ok).toBe(true);
    g.step();
    const R = g.session.round;
    expect(R.phase).toBe("results");
    expect(R.endReason).toBe("win");
    expect(R.scoreOf("u1")).toBe(100);
    expect(R.scoreOf("u2")).toBe(100);
    expect(R.winner).toBe("u1");
    expect(R.results.map((x) => [x.id, x.rank])).toEqual([
      ["u1", 1],
      ["u2", 2],
    ]);
  });

  it("same-tick finishers are ranked by the tie-break (finish notices agree with the results)", async () => {
    const st = world([], { winCondition: { kind: "firstToFinish" } });
    const g = await game(st);
    g.addPlayer("u1", { role: "owner", position: [0, 0, 0] });
    g.addPlayer("u2", { role: "builder", position: [5, 0, 0] });
    g.run(2);
    expect(g.session.startRound("u1", { countdownSec: 0 }).ok).toBe(true);
    g.run(2);
    const R = g.session.round;
    R.finish("u2", g.session.tick); // processed first
    R.finish("u1", g.session.tick);
    g.step();
    const fin = g.events.filter((e) => e.type === "finish").map((e) => [(e as { userId: string }).userId, (e as { rank: number }).rank]);
    expect(fin).toEqual([
      ["u1", 1],
      ["u2", 2],
    ]);
    expect(R.phase).toBe("results");
    expect(R.endReason).toBe("finished");
    expect(R.results.map((x) => x.id)).toEqual(["u1", "u2"]);
  });

  it("events raised on the last tick of a round do not leak into build mode after return-to-build", async () => {
    const pinger = doc("pinger", {
      vars: [{ name: "pings", scope: "world", type: "number", default: 0, public: true }],
      rules: [
        { on: { type: "interact" }, do: [{ type: "emit", signal: "ping", target: "self" }] },
        { on: { type: "signal", name: "ping" }, do: [{ type: "setVar", var: "pings", add: 1 }] },
      ],
    });
    const st = world([ent("bell", { position: [0, 0, 3], behaviours: [inst("p", pinger)] })]);
    const g = await game(st, [pinger]);
    g.addPlayer("u1", { role: "owner", position: [0, 0, 0] });
    g.run(2);
    expect(g.session.startRound("u1", { countdownSec: 0 }).ok).toBe(true);
    g.run(2);
    g.session.interact("u1", "bell");
    g.step(); // interact handled; its "ping" signal is delivered next tick
    expect(g.session.runtime.readVar("world", null, "pings")).toBe(0);
    expect(g.session.returnToBuild("u1").ok).toBe(true);
    g.run(5);
    expect(g.session.runtime.readVar("world", null, "pings")).toBe(0);
    expect(g.session.overlayIsClean()).toBe(true);
  });
});
