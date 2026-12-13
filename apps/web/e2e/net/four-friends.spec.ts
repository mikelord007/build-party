/** Four browsers in one world: everyone sees four avatars, one live shared edit, bandwidth, composite shot. */
import path from "node:path";
import { expect, test } from "@playwright/test";
import { debug, focusCanvas } from "../helpers";
import { DOCS_SCREENS, type Friend, closeAll, composite2x2, createEmptyWorld, createInvite, entity, expectConverged, joinViaInvite, net, newFriend, seedTowers } from "./net-helpers";
import { record } from "./perf-record";

test("four friends share one world", async ({ browser }) => {
  test.setTimeout(420_000);
  const names = ["Asha", "Bo", "Caro", "Dev"];
  const friends: Friend[] = [];
  try {
    for (const n of names) friends.push(await newFriend(browser, n));
    const [a, b, c, d] = friends as [Friend, Friend, Friend, Friend];
    const worldId = await createEmptyWorld(a, 0);
    await seedTowers(a.page, [
      { id: "ent_e2e_four_1", name: "Red tower", offset: [-5, -9], colour: "#B5452F" },
      { id: "ent_e2e_four_2", name: "Blue tower", offset: [5, -9], colour: "#3E6EA8" },
    ]);
    const build = await createInvite(a.page, "Build");
    const watch = await createInvite(a.page, "Watch");
    await joinViaInvite(b, build, 2);
    await joinViaInvite(c, build, 4);
    await joinViaInvite(d, watch, 6);

    // Everyone sees four bodies, four names, four distinct colours.
    for (const f of friends) await expect.poll(async () => (await debug(f.page)).avatars, { timeout: 30_000 }).toBe(4);
    for (const f of friends) await expect(f.page.getByTestId("people-count")).toHaveAttribute("data-count", "4");
    const colours = new Set((await net(a.page)).players.remotes.map((r) => r.colour));
    expect(colours.size).toBe(3);
    // The spectator gets no editing tools.
    expect((await net(d.page)).role).toBe("spectator");
    await expect(d.page.getByTestId("undo")).toHaveCount(0);

    // Bandwidth per client at rest.
    const measure = async (ms: number) => {
      const w0 = await Promise.all(friends.map((f) => net(f.page)));
      const t0 = Date.now();
      await a.page.waitForTimeout(ms);
      const w1 = await Promise.all(friends.map((f) => net(f.page)));
      const s = (Date.now() - t0) / 1000;
      return w1.map((w, i) => ({ who: names[i], upBps: Math.round((w.wire.up - w0[i]!.wire.up) / s), downBps: Math.round((w.wire.down - w0[i]!.wire.down) / s) }));
    };
    await a.page.waitForTimeout(1500);
    record("bandwidth.fourAtRest", await measure(8000));

    // All four walk at once (each browser holds its own key), measured over the walk.
    for (const f of friends) await focusCanvas(f.page);
    const keys = ["KeyW", "KeyS", "KeyA", "KeyD"];
    await Promise.all(friends.map((f, i) => f.page.keyboard.down(keys[i]!)));
    const moving = await measure(4000);
    await Promise.all(friends.map((f, i) => f.page.keyboard.up(keys[i]!)));
    record("bandwidth.fourMoving", moving);
    const behind = await (await a.page.request.get(`/api/worlds/${worldId}/behind`)).json();
    record("room.tick.fourPlayers", behind.rooms?.[0]?.tick ?? null);
    record("frame.fourBrowsers.softwareGL", await Promise.all(friends.map(async (f) => {
      const s = (await debug(f.page)).stats;
      return { fps: Math.round(s.fps * 10) / 10, frameMs: Math.round(s.frameMs * 10) / 10, drawCalls: s.drawCalls };
    })));

    // One live shared edit by Caro, seen by all four.
    await seedTowers(c.page, [{ id: "ent_e2e_four_3", name: "Caro's tower", offset: [0, -14], colour: "#E3B23C" }]);
    for (const f of friends) await expect.poll(async () => (await entity(f.page, "ent_e2e_four_3"))?.colour, { timeout: 15_000 }).toBe("#E3B23C");
    await expectConverged(friends.map((f) => f.page));

    // Frame the new tower everywhere and take the 2x2 composite.
    for (const f of friends) {
      await f.page.evaluate(() => {
        const dbg = (window as unknown as { __bpDebug: { entityWorld(id: string): [number, number, number]; view: { camera: { frame(p: [number, number, number]): void } } } }).__bpDebug;
        dbg.view.camera.frame(dbg.entityWorld("ent_e2e_four_3"));
      });
    }
    await a.page.waitForTimeout(2000);
    const shots = [];
    for (const f of friends) shots.push(await f.page.screenshot());
    await composite2x2(a.ctx, shots, path.join(DOCS_SCREENS, "four-friends.png"));
  } finally {
    await closeAll(friends);
  }
});
