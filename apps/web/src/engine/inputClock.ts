/**
 * Fixed-rate clock for `player.input` frames. Render frames (any refresh rate: 30, 144, 240 Hz)
 * and pointer events (mouse-look only turns the local camera; its yaw is read once per frame
 * sent) never add frames: at most one frame per `step` of real time, on average, and a hitch
 * drops time instead of sending a catch-up burst.
 */
export class InputClock {
  private acc = 0;

  constructor(
    readonly step: number,
    /** Most frames one render frame may emit (catch-up after a short hitch). */
    private readonly maxPerFrame = 3,
    /** Longest render-frame delta honoured (s); longer gaps (hidden tab, debugger) are dropped. */
    private readonly maxDt = 0.1,
  ) {}

  /** Advance by one render frame of `dt` seconds; returns how many input frames to send now. */
  advance(dt: number): number {
    if (!(dt > 0)) return 0;
    this.acc += Math.min(dt, this.maxDt);
    let n = 0;
    while (this.acc >= this.step && n < this.maxPerFrame) {
      this.acc -= this.step;
      n++;
    }
    // Never carry more than one step of debt into the next frame.
    if (this.acc > this.step) this.acc = this.step;
    return n;
  }

  /** Interpolation factor between the last two simulated frames (0..1). */
  get alpha(): number {
    return Math.min(1, this.acc / this.step);
  }
}
