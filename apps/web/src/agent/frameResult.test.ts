import { describe, expect, it } from "vitest";
import { FRAME, easeOut, orbitGoalFor, pitchOnAxis } from "./frameResult";

function cameraAndAim(goal: { yawDeg: number; pitchDeg: number; distance: number }, pivot: number[]) {
  const y = (goal.yawDeg * Math.PI) / 180, p = (goal.pitchDeg * Math.PI) / 180;
  // Forward: yaw 0 looks toward +Z, positive pitch looks down.
  const f = [Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
  const cam = pivot.map((v, i) => v - f[i]! * goal.distance);
  const aim = [pivot[0]!, pivot[1]! + FRAME.aimLift * goal.distance, pivot[2]!];
  return { cam, aim };
}

function offAxis(cam: number[], aim: number[], point: number[]): number {
  const d = aim.map((v, i) => v - cam[i]!);
  const q = point.map((v, i) => v - cam[i]!);
  const len = Math.hypot(...d);
  const t = (d[0]! * q[0]! + d[1]! * q[1]! + d[2]! * q[2]!) / len;
  return Math.sqrt(Math.max(0, Math.hypot(...q) ** 2 - t * t));
}

describe("frameResult", () => {
  it("ends on the avatar's side of the build, looking at its centre", () => {
    const box = { min: [-5, 0, 10], max: [5, 8, 20] };
    const pivot = [0, 1.45, 6];
    const g = orbitGoalFor(box, pivot);
    expect(g.inside).toBe(false);
    expect(Math.abs(g.yawDeg)).toBeLessThan(1); // looks toward +Z, at the build
    const { cam, aim } = cameraAndAim(g, pivot);
    expect(cam[2]).toBeLessThan(6); // behind the avatar, outside the build
    expect(offAxis(cam, aim, [0, 4, 15])).toBeLessThan(0.05);
  });

  it("never leaves the camera inside the build when the avatar stands in it", () => {
    const box = { min: [-10, 0, -10], max: [10, 12, 30] };
    const pivot = [-8, 1.45, 0];
    const g = orbitGoalFor(box, pivot);
    expect(g.inside).toBe(true);
    const { cam } = cameraAndAim(g, pivot);
    expect(cam[0]! < box.min[0]! || cam[1]! > box.max[1]!).toBe(true);
  });

  it("keeps a huge build centred on the axis when the arm is clamped", () => {
    const box = { min: [-52, -2, -76], max: [-8, 56, 88] };
    const pivot = [0, 26.8, -2];
    const g = orbitGoalFor(box, pivot);
    expect(g.distance).toBe(FRAME.maxDistance);
    const { cam, aim } = cameraAndAim(g, pivot);
    expect(offAxis(cam, aim, [-30, 27, 6])).toBeLessThan(4);
  });

  it("looks down, not at the sky, when the build is right under the avatar", () => {
    const box = { min: [-48.1, 4.25, -16.4], max: [-43.9, 5.26, -15.5] };
    const g = orbitGoalFor(box, [-46, 11.68, -16]);
    expect(g.pitchDeg).toBeGreaterThanOrEqual(FRAME.elevationDeg);
  });

  it("solves pitch through the aim point", () => {
    const p = pitchOnAxis(10, 10, -5)!;
    expect(p).toBeGreaterThan(0);
    expect(pitchOnAxis(10, 10, 1000)).toBeNull();
  });

  it("eases out with the token curve", () => {
    expect(easeOut(0)).toBe(0);
    expect(easeOut(1)).toBe(1);
    expect(easeOut(0.5)).toBeGreaterThan(0.8);
  });
});
