/**
 * Third-person spring-arm camera: orbits a pivot above the player, smooths the pivot, pulls in
 * instantly when the terrain blocks the arm and eases back out. Yaw convention matches the
 * protocol: yaw 0 looks towards +Z, 90 towards +X.
 */
import { type Heightfield, heightAt, isInsideTerrain, raycastTerrain } from "@buildparty/simulation";
import type { Vec3 } from "./sources";

export const CAMERA_LIMITS = { minDistance: 2.2, maxDistance: 38, minPitch: -25, maxPitch: 80, defaultDistance: 8.5, defaultPitch: 18 } as const;

export interface CameraPose {
  position: Vec3;
  target: Vec3;
  yawDeg: number;
  pitchDeg: number;
  distance: number;
}

const DEG = Math.PI / 180;

export function cameraForward(yawDeg: number, pitchDeg: number): Vec3 {
  const y = yawDeg * DEG, p = pitchDeg * DEG;
  return [Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
}

export class FollowCamera {
  yaw = 0;
  pitch: number = CAMERA_LIMITS.defaultPitch;
  distance: number = CAMERA_LIMITS.defaultDistance;
  private armLength: number = CAMERA_LIMITS.defaultDistance;
  private pivot: Vec3 | null = null;
  private readonly pivotHeight = 1.45;
  /** Seconds left of a smooth "reset behind the player" swing. */
  private resetT = 0;
  private resetFrom = 0;
  private resetTo = 0;

  look(dYawDeg: number, dPitchDeg: number): void {
    this.yaw = (this.yaw + dYawDeg) % 360;
    this.pitch = Math.max(CAMERA_LIMITS.minPitch, Math.min(CAMERA_LIMITS.maxPitch, this.pitch + dPitchDeg));
    this.resetT = 0;
  }

  zoom(factor: number): void {
    this.distance = Math.max(CAMERA_LIMITS.minDistance, Math.min(CAMERA_LIMITS.maxDistance, this.distance * factor));
  }

  /** Swing behind the player (instant under reduced motion). */
  reset(playerYawDeg: number, instant: boolean): void {
    this.pitch = CAMERA_LIMITS.defaultPitch;
    this.distance = CAMERA_LIMITS.defaultDistance;
    if (instant) {
      this.yaw = playerYawDeg;
      this.resetT = 0;
      return;
    }
    this.resetFrom = this.yaw;
    let d = (playerYawDeg - this.yaw) % 360;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    this.resetTo = this.yaw + d;
    this.resetT = 0.0001;
  }

  /** Jump the pivot (teleport / first frame). */
  snapTo(target: Vec3): void {
    this.pivot = [target[0], target[1] + this.pivotHeight, target[2]];
  }

  /**
   * `blocker` (optional) returns the distance to the nearest solid object along a ray, so the
   * arm also shortens in front of buildings, not only terrain.
   */
  update(dt: number, target: Vec3, hf: Heightfield | null, motionScale: number, blocker?: (origin: Vec3, dir: Vec3, maxDist: number) => number | null): CameraPose {
    const desired: Vec3 = [target[0], target[1] + this.pivotHeight, target[2]];
    if (!this.pivot || motionScale === 0) this.pivot = desired;
    else {
      const k = 1 - Math.exp(-dt * 14);
      const kv = 1 - Math.exp(-dt * 8);
      this.pivot = [this.pivot[0] + (desired[0] - this.pivot[0]) * k, this.pivot[1] + (desired[1] - this.pivot[1]) * kv, this.pivot[2] + (desired[2] - this.pivot[2]) * k];
      // Never trail more than 2 m (fast flight / teleport).
      const lag = Math.hypot(desired[0] - this.pivot[0], desired[1] - this.pivot[1], desired[2] - this.pivot[2]);
      if (lag > 2) this.pivot = desired;
    }
    if (this.resetT > 0) {
      this.resetT = Math.min(1, this.resetT + dt / 0.35);
      const e = 1 - Math.pow(1 - this.resetT, 3);
      this.yaw = this.resetFrom + (this.resetTo - this.resetFrom) * e;
      if (this.resetT >= 1) this.resetT = 0;
    }
    const f = cameraForward(this.yaw, this.pitch);
    const back: Vec3 = [-f[0], -f[1], -f[2]];
    let len = this.distance;
    if (hf) {
      const hit = raycastTerrain(hf, this.pivot, back, this.distance + 0.5);
      if (hit) len = Math.max(0.6, Math.min(len, hit.distance - 0.45));
    }
    if (blocker) {
      const d = blocker(this.pivot, back, this.distance + 0.5);
      if (d !== null) len = Math.max(0.6, Math.min(len, d - 0.35));
    }
    // Spring arm: shorten instantly, lengthen smoothly.
    if (len < this.armLength || motionScale === 0) this.armLength = len;
    else this.armLength += (len - this.armLength) * (1 - Math.exp(-dt * 4));
    const pos: Vec3 = [this.pivot[0] + back[0] * this.armLength, this.pivot[1] + back[1] * this.armLength, this.pivot[2] + back[2] * this.armLength];
    if (hf && isInsideTerrain(hf, pos[0], pos[2])) {
      const g = heightAt(hf, pos[0], pos[2]) + 0.35;
      if (pos[1] < g) pos[1] = g;
    }
    return { position: pos, target: this.pivot, yawDeg: this.yaw, pitchDeg: this.pitch, distance: this.armLength };
  }
}
