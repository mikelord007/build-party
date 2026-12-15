/**
 * Third-person spring-arm camera: orbits a pivot above the player, smooths the pivot, pulls in
 * instantly when the terrain blocks the arm and eases back out. Yaw convention matches the
 * protocol: yaw 0 looks towards +Z, 90 towards +X.
 */
import { type Heightfield, heightAt, isInsideTerrain, raycastTerrain } from "@buildparty/simulation";
import type { Vec3 } from "./sources";

/** Pitch: positive looks down at the player, negative looks up (third-person action game range). */
export const CAMERA_LIMITS = { minDistance: 2.2, maxDistance: 38, minPitch: -60, maxPitch: 75, defaultDistance: 8.5, defaultPitch: 16 } as const;
/** Light look damping (1/s): the view eases to the mouse in a few frames, never lags behind. */
const LOOK_DAMPING = 28;

/** Per-mount framing: pivot height above the rider's feet and extra arm length. */
export const MOUNT_FRAMING: Readonly<Record<"none" | "flyer" | "ground" | "vehicle", { pivot: number; extra: number; pitch: number }>> = {
  none: { pivot: 1.45, extra: 0, pitch: 0 },
  flyer: { pivot: 1.6, extra: 8, pitch: 4 },
  ground: { pivot: 1.3, extra: 2.5, pitch: 2 },
  vehicle: { pivot: 0.9, extra: 1.8, pitch: -4 },
};

export interface CameraPose {
  position: Vec3;
  target: Vec3;
  yawDeg: number;
  pitchDeg: number;
  distance: number;
}

const DEG = Math.PI / 180;
/** Look-at lift as a fraction of the arm length. */
const AIM_LIFT = 0.13;

export function cameraForward(yawDeg: number, pitchDeg: number): Vec3 {
  const y = yawDeg * DEG, p = pitchDeg * DEG;
  return [Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
}

/** Highest terrain at (x, z) and four points `r` metres around it. */
function groundAround(hf: Heightfield, x: number, z: number, r: number): number {
  let g = heightAt(hf, x, z);
  for (const [dx, dz] of [[r, 0], [-r, 0], [0, r], [0, -r]] as const) {
    if (isInsideTerrain(hf, x + dx, z + dz)) g = Math.max(g, heightAt(hf, x + dx, z + dz));
  }
  return g;
}

export class FollowCamera {
  yaw = 0;
  pitch: number = CAMERA_LIMITS.defaultPitch;
  distance: number = CAMERA_LIMITS.defaultDistance;
  private armLength: number = CAMERA_LIMITS.defaultDistance;
  private pivot: Vec3 | null = null;
  private pivotHeight = 1.45;
  private extraArm = 0;
  private framing: keyof typeof MOUNT_FRAMING = "none";
  /** Pitch offset of the current framing (added to the user pitch). */
  private framePitch = 0;
  /** Seconds left of a smooth "reset behind the player" swing. */
  private resetT = 0;
  private resetFrom = 0;
  private resetTo = 0;
  /** Rendered (lightly damped) yaw / pitch; `yaw` / `pitch` are the targets input writes. */
  private viewYaw: number | null = null;
  private viewPitch: number | null = null;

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

  /** Frame what the player rides (smoothly blends pivot height and arm length). */
  setFraming(kind: keyof typeof MOUNT_FRAMING): void {
    this.framing = kind;
  }

  get currentFraming(): keyof typeof MOUNT_FRAMING {
    return this.framing;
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
    const fr = MOUNT_FRAMING[this.framing];
    const kf = motionScale === 0 ? 1 : 1 - Math.exp(-dt * 3);
    this.pivotHeight += (fr.pivot - this.pivotHeight) * kf;
    this.extraArm += (fr.extra - this.extraArm) * kf;
    this.framePitch += (fr.pitch - this.framePitch) * kf;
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
    // The damped pivot lags in height: driving fast up a slope it could sink into the hill, and the
    // arm's terrain ray would then start underground. Keep it above the ground.
    if (hf && isInsideTerrain(hf, this.pivot[0], this.pivot[2])) {
      const gp = groundAround(hf, this.pivot[0], this.pivot[2], 0.5) + 0.5;
      if (this.pivot[1] < gp) this.pivot = [this.pivot[0], gp, this.pivot[2]];
    }
    if (this.resetT > 0) {
      this.resetT = Math.min(1, this.resetT + dt / 0.35);
      const e = 1 - Math.pow(1 - this.resetT, 3);
      this.yaw = this.resetFrom + (this.resetTo - this.resetFrom) * e;
      if (this.resetT >= 1) this.resetT = 0;
    }
    // Light damping of the look direction (instant under reduced motion), shortest way round.
    if (this.viewYaw === null || this.viewPitch === null || motionScale === 0) {
      this.viewYaw = this.yaw;
      this.viewPitch = this.pitch;
    } else {
      const kl = 1 - Math.exp(-dt * LOOK_DAMPING);
      let dy = (this.yaw - this.viewYaw) % 360;
      if (dy > 180) dy -= 360;
      if (dy < -180) dy += 360;
      this.viewYaw = Math.abs(dy) < 0.01 ? this.yaw : this.viewYaw + dy * kl;
      this.viewPitch += (this.pitch - this.viewPitch) * kl;
    }
    const f = cameraForward(this.viewYaw, Math.max(CAMERA_LIMITS.minPitch, Math.min(CAMERA_LIMITS.maxPitch, this.viewPitch + this.framePitch)));
    const back: Vec3 = [-f[0], -f[1], -f[2]];
    const want = this.distance + this.extraArm;
    let len = want;
    if (hf) {
      const hit = raycastTerrain(hf, this.pivot, back, want + 0.5);
      if (hit) len = Math.max(0.6, Math.min(len, hit.distance - 0.45));
    }
    if (blocker) {
      const d = blocker(this.pivot, back, want + 0.5);
      if (d !== null) len = Math.max(0.6, Math.min(len, d - 0.35));
    }
    // Spring arm: shorten instantly, lengthen smoothly.
    if (len < this.armLength || motionScale === 0) this.armLength = len;
    else this.armLength += (len - this.armLength) * (1 - Math.exp(-dt * 4));
    const pos: Vec3 = [this.pivot[0] + back[0] * this.armLength, this.pivot[1] + back[1] * this.armLength, this.pivot[2] + back[2] * this.armLength];
    if (hf && isInsideTerrain(hf, pos[0], pos[2])) {
      // Clear the ground under the whole near plane, not just the centre point: on a steep hillside
      // (a vehicle against a slope) the terrain a metre to the side is far higher than below the lens.
      const g = groundAround(hf, pos[0], pos[2], 0.8) + 0.45;
      if (pos[1] < g) pos[1] = g;
    }
    // Aim a little above the pivot so the player sits in the lower third and the horizon (castle
    // hill, sky) gets more of the frame.
    const lift = this.armLength * AIM_LIFT;
    return { position: pos, target: [this.pivot[0], this.pivot[1] + lift, this.pivot[2]], yawDeg: this.viewYaw, pitchDeg: this.viewPitch, distance: this.armLength };
  }
}
