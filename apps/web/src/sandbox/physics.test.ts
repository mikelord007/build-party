import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PhysicsWorld, initPhysics, type CharacterState } from "@buildparty/simulation";
import { createSandbox, type Sandbox } from "./index";
import { SandboxAuthority, type SequencedFrame } from "./authority";
import { animationSetOf } from "../engine/procgenMeshes";

const identity = { id: "usr_local", name: "Sam", look: { body: "bean", hat: "party", face: "dots", colourSlot: 1 }, role: "owner" } as const;

let sb: Sandbox;
let seq = 1;

function frame(over: Partial<SequencedFrame> = {}): SequencedFrame {
  return { seq: seq++, dt: 1 / 30, move: [0, 0], yawDeg: 0, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, ...over };
}

function authority(): SandboxAuthority {
  const info = sb.showcase!;
  const c = sb.world.worldState.entities["ent_castle"]!.transform.position;
  const physics = new PhysicsWorld({ resolveMesh: (h) => sb.collisionMeshes.get(h) ?? null });
  return new SandboxAuthority({
    world: () => sb.world.worldState,
    physics,
    animations: (id) => {
      const a = sb.recipes.asset(id);
      return a ? animationSetOf(a) : undefined;
    },
    castle: { id: "ent_castle", centre: [c[0], c[1], c[2]], perch: info.dragonPerch, perchYawDeg: info.gateYawDeg },
  });
}

/** Run `n` ticks with one input per tick. */
function run(a: SandboxAuthority, id: string, n: number, over: Partial<SequencedFrame> = {}): CharacterState {
  for (let i = 0; i < n; i++) {
    a.receive(id, frame(over));
    a.step();
  }
  return a.character(id)!;
}

function out(dist: number): [number, number, number] {
  const info = sb.showcase!;
  const yaw = (info.gateYawDeg * Math.PI) / 180;
  return [info.entrance[0] + Math.sin(yaw) * dist, info.entrance[1] + 0.3, info.entrance[2] + Math.cos(yaw) * dist];
}

beforeAll(async () => {
  await initPhysics();
  sb = createSandbox({ identity: { ...identity, look: { ...identity.look } }, bots: false });
  // These tests drive their own authorities tick by tick; stop the sandbox's live loop.
  sb.players.dispose();
}, 60_000);
afterAll(() => sb.dispose());

describe("sandbox authority (Rapier)", () => {
  it("walks over the lowered drawbridge into the courtyard; a raised bridge blocks", async () => {
    const a = authority();
    const info = sb.showcase!;
    const inward = (info.gateYawDeg + 180) % 360;
    a.join("p", out(4), inward);
    run(a, "p", 10);
    let s = run(a, "p", 220, { move: [0, 1], yawDeg: inward });
    const toCourt = Math.hypot(s.position[0] - info.courtyard[0], s.position[2] - info.courtyard[2]);
    expect(toCourt, `ended at ${s.position.map((v) => v.toFixed(1))}`).toBeLessThan(8);

    // Raise the bridge (normal proposal), let it close, walk again from outside.
    expect((await sb.setDrawbridge(false)).ok).toBe(true);
    for (let i = 0; i < 100; i++) a.step();
    expect(a.snapshot().bridge?.clip).toBe("bridge-raise");
    a.teleport("p", out(4), inward);
    s = run(a, "p", 150, { move: [0, 1], yawDeg: inward });
    const start = out(4);
    const yaw = (inward * Math.PI) / 180;
    const progress = (s.position[0] - start[0]) * Math.sin(yaw) + (s.position[2] - start[2]) * Math.cos(yaw);
    // The raised bridge stands up at its hinge (the gate mouth); the walker must stop in front of it.
    const hinge = a.snapshot().bridge!.pose!.position;
    const hingeDist = (hinge[0] - start[0]) * Math.sin(yaw) + (hinge[2] - start[2]) * Math.cos(yaw);
    expect(progress, "blocked before the gate").toBeLessThan(hingeDist);
    expect(Math.hypot(s.position[0] - info.courtyard[0], s.position[2] - info.courtyard[2]), "not in the courtyard").toBeGreaterThan(9);
    expect((await sb.setDrawbridge(true)).ok).toBe(true);
    a.dispose();
  }, 60_000);

  it("slides further on the frozen lake than it stops on grass", async () => {
    const coast = (a: SandboxAuthority, at: [number, number, number]): number => {
      a.teleport("q", at, 90);
      run(a, "q", 10);
      run(a, "q", 45, { move: [0, 1], yawDeg: 90, sprint: true });
      const p0 = a.character("q")!.position;
      const p1 = run(a, "q", 90, { yawDeg: 90 }).position;
      return Math.hypot(p1[0] - p0[0], p1[2] - p0[2]);
    };
    const info = sb.showcase!;
    const grassA = authority();
    grassA.join("q", info.spawn, 90);
    const grass = coast(grassA, [info.spawn[0], info.spawn[1] + 0.5, info.spawn[2]]);
    grassA.dispose();
    await sb.setWeather("snow", 0.8);
    const iceA = authority();
    iceA.join("q", info.spawn, 90);
    const l = info.lake;
    // Centre - 8 m: a stretch free of the ice-cylinder KCC snag (reported to simulation).
    const ice = coast(iceA, [l.centre[0] - 8, l.centre[1] + 0.6, l.centre[2]]);
    expect(iceA.character("q")!.surface).toBe("ice");
    iceA.dispose();
    await sb.setWeather("clear", 0);
    expect(ice).toBeGreaterThan(grass * 2);
  }, 60_000);

  it("mounts the dragon with E, flies, and dismounts safely on the ground", () => {
    const a = authority();
    a.callDragon(true);
    const perch = sb.showcase!.dragonPerch;
    a.join("r", [perch[0] + 1.5, perch[1] + 0.5, perch[2]], 0);
    run(a, "r", 10);
    let s = run(a, "r", 1, { interact: true });
    expect(s.mountId).toBe("ent_dragon");
    run(a, "r", 1);
    run(a, "r", 60, { move: [0, 1], jump: true, yawDeg: 0 });
    const m = a.mountState("ent_dragon")!;
    expect(m.state.grounded).toBe(false);
    expect(m.state.position[1]).toBeGreaterThan(perch[1] + 3);
    s = run(a, "r", 1, { interact: true });
    expect(s.mountId).toBeNull();
    s = run(a, "r", 120);
    expect(s.grounded).toBe(true);
    expect(a.physics.isCapsuleFree(s.position)).toBe(true);
    a.dispose();
  }, 60_000);

  it("drives the kart", () => {
    const a = authority();
    const k = sb.world.worldState.entities["ent_kart"]!.transform.position;
    a.join("k", [k[0] + 1.6, k[1] + 0.3, k[2]], 0);
    run(a, "k", 10);
    const s = run(a, "k", 1, { interact: true });
    expect(s.mountId).toBe("ent_kart");
    run(a, "k", 1);
    const p0 = a.mountState("ent_kart")!.state.position;
    run(a, "k", 60, { move: [0, 1] });
    const p1 = a.mountState("ent_kart")!.state.position;
    expect(Math.hypot(p1[0] - p0[0], p1[2] - p0[2])).toBeGreaterThan(3);
    a.dispose();
  }, 60_000);
});
