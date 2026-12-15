/**
 * Live bug (Dec 2026): a tractor driven into a too-steep hill stopped dead, steering stopped
 * responding and S did not reliably free it. A ground vehicle pressed against a steep slope must
 * still turn under throttle (and so slide off along it), and reversing must always back it out.
 */
import { quatFromAxisAngleDeg } from "@buildparty/protocol";
import { beforeAll, describe, expect, it } from "vitest";
import { type MountState, type MoveInput, type PhysicsWorld, type VehicleDef, createMountState, deltaDeg, initPhysics, stepMount, vehiclePreset } from "../src/index.js";
import { DT, addBox, flatWorld, input } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

const TRACTOR = vehiclePreset("tractor")!.def as VehicleDef;

function drive(w: PhysicsWorld, s: MountState, inp: MoveInput, n: number): MountState {
  for (let i = 0; i < n; i++) {
    w.step();
    s = stepMount(w, TRACTOR, s, inp, DT);
  }
  return s;
}

/** A 60 degree hillside rising along +Z, its foot at z ~ 12. */
async function steepHill(): Promise<PhysicsWorld> {
  const w = await flatWorld();
  addBox(w, "hill", { position: [0, 0, 20], half: [30, 10, 10], rotation: quatFromAxisAngleDeg([1, 0, 0], -60) as [number, number, number, number] });
  return w;
}

describe("ground vehicle against a too-steep slope", () => {
  it("reverse frees a vehicle pressed against a steep slope, and steering still turns it", async () => {
    const w = await steepHill();
    let s = drive(w, createMountState(TRACTOR, [0, 0.02, 0], 0), input(), 10);
    // Full throttle into the hill for 6 s: it stops at the slope.
    s = drive(w, s, input({ move: [0, 1] }), 180);
    const stuckZ = s.position[2];
    expect(stuckZ).toBeGreaterThan(5);
    // Steering under throttle still turns it (it then slides along the slope).
    const yaw0 = s.yaw;
    const turned = drive(w, s, input({ move: [1, 1] }), 60);
    expect(Math.abs(deltaDeg(turned.yaw, yaw0))).toBeGreaterThan(20);
    const along = drive(w, turned, input({ move: [0, 1] }), 60);
    expect(Math.abs(along.position[0] - turned.position[0])).toBeGreaterThan(2); // drives off along the foot of the slope
    // Reverse backs it away from the slope.
    const back = drive(w, s, input({ move: [0, -1] }), 60);
    expect(back.position[2]).toBeLessThan(stuckZ - 2);
    expect(back.speed).toBeLessThan(0);
  });
});
