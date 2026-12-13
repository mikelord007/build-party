/**
 * One contact can reach several behaviours (a hammer's swing knockback and the obstacle course's
 * hazard respawn). Whatever order they run in, the respawned player stays at the respawn point: a
 * knockback issued in the same (or the next) tick must not fling the relocated player.
 */
import { describe, expect, it } from "vitest";
import { game, world } from "./helpers.js";

const flatDist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[2]! - b[2]!);

describe("respawn supersedes a same-contact knockback", () => {
  for (const order of ["respawn-then-launch", "launch-then-respawn"] as const) {
    it(order, async () => {
      const g = await game(world([]));
      g.addPlayer("u1", { role: "owner", position: [0, 0, 0] });
      g.run(5);
      const at: [number, number, number] = [30, 0.3, 0];
      const respawn = () => expect(g.session.perform({ op: "respawn", userId: "u1", position: at }).ok).toBe(true);
      const launch = () => expect(g.session.perform({ op: "impulse", userId: "u1", velocity: [12, 6, 0] }).ok).toBe(true);
      if (order === "respawn-then-launch") {
        respawn();
        launch();
      } else {
        launch();
        respawn();
      }
      g.run(30); // 1 s
      expect(flatDist(g.char("u1").position, at)).toBeLessThan(0.3);
      // Later knockbacks (a fresh contact) still work.
      g.run(5);
      expect(g.session.perform({ op: "impulse", userId: "u1", velocity: [12, 6, 0] }).ok).toBe(true);
      g.run(30);
      expect(flatDist(g.char("u1").position, at)).toBeGreaterThan(3);
    });
  }
});
