import { DYNAMIC_FLAGS } from "@buildparty/simulation";
import { describe, expect, it } from "vitest";
import { applyExpansion, expandTemplate, expansionAssets } from "../src/index.js";
import { ent, game, world } from "./helpers.js";

describe("mount replication (dynamic registry)", () => {
  it("an idle riderless mount has an entry; ridden flight replicates pitch / roll / speed; landing sets grounded", async () => {
    const st0 = world([ent("dragon", { position: [0, 0, 0], half: [1, 1, 2], tags: ["dragon"], anchors: { saddle: { position: [0, 2.2, 0] } } as never })]);
    const r = expandTemplate("friendlyMount", { entity: "dragon", kind: "dragon" }, st0);
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    const g = await game(applyExpansion(st0, r.expansion), expansionAssets(r.expansion).map((a) => a.doc));
    g.run(5);
    const idle = g.session.dynamic.get("dragon");
    expect(idle).toBeDefined();
    expect(idle!.kind).toBe("mount");
    expect(idle!.flags & DYNAMIC_FLAGS.grounded).toBe(DYNAMIC_FLAGS.grounded);
    expect(idle!.flags & (DYNAMIC_FLAGS.airborne | DYNAMIC_FLAGS.ridden)).toBe(0);
    expect(idle!.speed ?? 0).toBe(0);

    g.addPlayer("u1", { position: [3, 0, 0] });
    g.run(2);
    expect(g.interact("u1", "dragon").ok).toBe(true);
    g.run(2);
    expect(g.session.player("u1")?.mountedOn).toBe("dragon");
    // Take off, climb and bank.
    g.setInput("u1", { flyUp: true, move: [0.6, 1] });
    g.run(45);
    const up = g.session.dynamic.get("dragon")!;
    expect(up.flags & DYNAMIC_FLAGS.airborne).toBe(DYNAMIC_FLAGS.airborne);
    expect(up.flags & DYNAMIC_FLAGS.grounded).toBe(0);
    expect(up.flags & DYNAMIC_FLAGS.ridden).toBe(DYNAMIC_FLAGS.ridden);
    const m = g.session.actorState("dragon")!.mount!;
    expect(up.pitch).toBeCloseTo(m.pitch, 5);
    expect(up.roll).toBeCloseTo(m.roll, 5);
    expect(up.speed).toBeCloseTo(m.speed, 5);
    expect(up.pitch!).toBeGreaterThan(5);
    expect(Math.abs(up.roll!)).toBeGreaterThan(5);
    expect(up.speed!).toBeGreaterThan(3);
    // Descend and land (analog axis): grounded, not airborne, at rest.
    g.setInput("u1", { flyVertical: -1 });
    expect(g.until(() => g.session.actorState("dragon")!.mount!.grounded, 900)).toBe(true);
    g.run(3);
    const down = g.session.dynamic.get("dragon")!;
    expect(down.flags & DYNAMIC_FLAGS.grounded).toBe(DYNAMIC_FLAGS.grounded);
    expect(down.flags & DYNAMIC_FLAGS.airborne).toBe(0);
    expect(Math.abs(down.speed!)).toBeLessThan(0.5);
  });
});
