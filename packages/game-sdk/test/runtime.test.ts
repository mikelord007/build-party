import { describe, expect, it } from "vitest";
import { doc, type BehaviourDoc } from "../src/index.js";
import { ent, game, inst, world } from "./helpers.js";

const counter = doc("counter", {
  vars: [{ name: "ticks", scope: "world", type: "number", default: 0, public: true }],
  rules: [{ on: { type: "every", seconds: 0.1 }, do: [{ type: "setVar", var: "ticks", add: 1 }] }],
});

describe("runtime", () => {
  it("suspends an over-budget behaviour with a diagnostic and never stalls the tick", async () => {
    const hog = doc("hog", {
      vars: [{ name: "n", scope: "world", type: "number", default: 0 }],
      rules: [{ on: { type: "every", seconds: 0.1 }, do: [{ type: "repeat", times: 100, do: [{ type: "repeat", times: 10, do: [{ type: "setVar", var: "n", add: 1 }] }] }] }],
    });
    const st = world([ent("a", { behaviours: [inst("hog", hog)] }), ent("b", { position: [5, 0, 0], behaviours: [inst("c", counter)] })]);
    const g = await game(st, [hog, counter], { session: { limits: { suspendAfterTicks: 30 } } });
    let maxInstr = 0;
    g.run(120, () => (maxInstr = Math.max(maxInstr, g.session.lastInstructions)));
    expect(maxInstr).toBeLessThanOrEqual(256 * 2 + 16);
    const d = g.session.diagnostics().list;
    expect(d.some((x) => x.code === "runtimeBudget" && x.entityId === "a")).toBe(true);
    // The well-behaved instance kept running every 3 ticks.
    expect(g.session.runtime.readVar("world", null, "ticks")).toBeGreaterThanOrEqual(38);
    expect(g.session.tick).toBe(120);
  });

  it("timers, signals, cooldowns, once, parallel and forEach", async () => {
    const d = doc("mix", {
      vars: [
        { name: "hits", scope: "world", type: "number", default: 0 },
        { name: "mine", scope: "player", type: "number", default: 0 },
        { name: "pings", scope: "world", type: "number", default: 0 },
        { name: "beats", scope: "world", type: "number", default: 0 },
        { name: "a", scope: "world", type: "number", default: 0 },
        { name: "b", scope: "world", type: "number", default: 0 },
        { name: "each", scope: "world", type: "number", default: 0 },
      ],
      timers: ["beat"],
      rules: [
        { on: { type: "start" }, do: [{ type: "startTimer", name: "beat", seconds: 0.5, repeat: true }] },
        { on: { type: "timer", name: "beat" }, do: [{ type: "setVar", var: "beats", add: 1 }] },
        { on: { type: "interact" }, cooldownSec: 1, do: [{ type: "setVar", var: "hits", add: 1 }, { type: "emit", signal: "ping", target: "self" }] },
        { on: { type: "interact" }, once: "perPlayer", do: [{ type: "setVar", var: "mine", add: 1 }] },
        { on: { type: "signal", name: "ping" }, do: [{ type: "setVar", var: "pings", add: 1 }, { type: "forEach", players: "all", do: [{ type: "setVar", var: "each", add: 1 }] }] },
        {
          on: { type: "signal", name: "ping" },
          do: [{ type: "parallel", branches: [[{ type: "wait", seconds: 0.5 }, { type: "setVar", var: "a", value: 1 }], [{ type: "setVar", var: "b", value: 1 }]] }],
        },
      ],
    });
    const st = world([ent("lever", { position: [0, 0, 2], behaviours: [inst("mix", d)] })]);
    const g = await game(st, [d]);
    g.addPlayer("u1", { position: [0, 0, 0] });
    g.addPlayer("u2", { position: [1, 0, 0] });
    g.run(2);
    const rv = (n: string, owner: string | null = null) => g.session.runtime.readVar(owner ? "player" : "world", owner, n);
    expect(g.interact("u1", "lever").ok).toBe(true);
    g.run(2);
    expect(rv("hits")).toBe(1);
    expect(rv("b")).toBe(1);
    expect(rv("a")).toBe(0);
    expect(rv("each")).toBe(2);
    // Cooldown (per triggering player): a second interact within 1 s is ignored.
    g.session.interact("u1", "lever");
    g.run(2);
    expect(rv("hits")).toBe(1);
    g.run(30);
    g.session.interact("u1", "lever");
    g.run(2);
    expect(rv("hits")).toBe(2);
    expect(rv("mine", "u1")).toBe(1); // once per player
    g.session.interact("u2", "lever");
    g.run(2);
    expect(rv("mine", "u2")).toBe(1);
    expect(rv("a")).toBe(1);
    expect(rv("pings")).toBe(3);
    const beats = rv("beats") as number;
    expect(beats).toBeGreaterThanOrEqual(Math.floor(g.session.tick / 15) - 1);
  });

  it("is deterministic: same seed + inputs -> identical event-log hash", async () => {
    const d: BehaviourDoc = doc("dice", {
      vars: [{ name: "n", scope: "world", type: "number", default: 0 }],
      rules: [
        { on: { type: "every", seconds: 0.2 }, if: { type: "chance", p: 0.5 }, do: [{ type: "setVar", var: "n", add: { random: [1, 10] } }, { type: "spawn", prefab: "coin", at: "self", spread: 4, group: "coins" }] },
        { on: { type: "triggerEnter" }, do: [{ type: "addScore", players: "event", amount: 1 }] },
      ],
    });
    const run = async (seed: number) => {
      const st = world([ent("pad", { position: [0, 0, 6], half: [2, 1, 2], mode: "trigger", behaviours: [inst("dice", d)] })]);
      const g = await game(st, [d], { seed });
      g.addPlayer("u1", { position: [0, 0, 0] });
      g.run(200, (i) => g.setInput("u1", { move: [0, i % 60 < 30 ? 1 : -1], yawDeg: 0 }));
      return { hash: g.session.runtime.logHash(), n: g.session.runtime.readVar("world", null, "n"), pos: g.char("u1").position.map((x) => x.toFixed(4)).join(",") };
    };
    const a = await run(7);
    const b = await run(7);
    const c = await run(8);
    expect(a).toEqual(b);
    expect(c.hash).not.toBe(a.hash);
  });

  it("bad bindings disable only that instance and are reported to builders", async () => {
    const bad = doc("bad", { rules: [{ on: { type: "interact" }, do: [{ type: "remove", target: { id: "missing" } }] }] });
    const st = world([ent("a", { behaviours: [inst("bad", bad), inst("c", counter)] })]);
    const g = await game(st, [bad, counter]);
    g.run(10);
    expect(g.session.instances().some((k) => k.includes("#c"))).toBe(true);
    expect(g.session.instances().some((k) => k.includes("#bad"))).toBe(false);
    expect(g.session.diagnostics().list.some((x) => x.code === "unknownEntity" && x.key === "bad")).toBe(true);
    // Unknown refs (not in the library) are reported too.
    const st2 = world([ent("a", { behaviours: [{ key: "x", ref: "sha256:" + "0".repeat(64), params: {}, enabled: true }] })]);
    const g2 = await game(st2);
    expect(g2.session.diagnostics().list.some((x) => x.key === "x")).toBe(true);
  });
});
