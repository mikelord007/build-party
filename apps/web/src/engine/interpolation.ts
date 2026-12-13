/**
 * Snapshot interpolation buffer for remote avatars: samples arrive at the network rate, rendering
 * samples `delayMs` in the past and lerps between the two surrounding snapshots (yaw on the
 * shortest arc). Used by the sandbox demo bots now and by the networked PlayerSource later.
 */
import type { Vec3 } from "./sources";

export interface Snapshot {
  t: number;
  position: Vec3;
  yawDeg: number;
}

export class SnapshotBuffer {
  private readonly buf: Snapshot[] = [];
  constructor(
    private readonly delayMs = 100,
    private readonly max = 32,
  ) {}

  push(s: Snapshot): void {
    if (this.buf.length && s.t <= this.buf[this.buf.length - 1]!.t) return;
    this.buf.push(s);
    if (this.buf.length > this.max) this.buf.shift();
  }

  get size(): number {
    return this.buf.length;
  }

  /** Interpolated state at render time `now` (holds the newest when starved, never extrapolates). */
  sample(now: number): { position: Vec3; yawDeg: number; speed: number } | null {
    const b = this.buf;
    if (b.length === 0) return null;
    const t = now - this.delayMs;
    if (t <= b[0]!.t) return { position: [...b[0]!.position] as Vec3, yawDeg: b[0]!.yawDeg, speed: 0 };
    for (let i = 0; i < b.length - 1; i++) {
      const a = b[i]!, c = b[i + 1]!;
      if (t >= a.t && t <= c.t) {
        const k = (t - a.t) / Math.max(1, c.t - a.t);
        let d = ((c.yawDeg - a.yawDeg + 540) % 360) - 180;
        if (d === -180) d = 180;
        const dist = Math.hypot(c.position[0] - a.position[0], c.position[2] - a.position[2]);
        return {
          position: [a.position[0] + (c.position[0] - a.position[0]) * k, a.position[1] + (c.position[1] - a.position[1]) * k, a.position[2] + (c.position[2] - a.position[2]) * k],
          yawDeg: a.yawDeg + d * k,
          speed: dist / Math.max(0.001, (c.t - a.t) / 1000),
        };
      }
    }
    const last = b[b.length - 1]!;
    return { position: [...last.position] as Vec3, yawDeg: last.yawDeg, speed: 0 };
  }
}
