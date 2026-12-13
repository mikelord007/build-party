/**
 * Bounded JSON Lines progress on stdout. Only real progress is reported: every line corresponds to
 * work that actually happened (a step started/finished, N of M items processed). Lines are
 * throttled per label (first, last, >= 5 % advance or >= 200 ms) and capped in number; labels are
 * truncated to 120 characters.
 */
import type { ProgressLine } from "./job.js";

export type LineSink = (line: string) => void;

export class ProgressEmitter {
  private lines = 0;
  private dropped = 0;
  private last = new Map<string, { done: number; at: number }>();
  constructor(
    private readonly sink: LineSink,
    private readonly maxLines: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get emitted(): number {
    return this.lines;
  }
  get droppedLines(): number {
    return this.dropped;
  }

  private write(line: ProgressLine, force = false): void {
    // Always leave room for the final `result` line.
    if (!force && this.lines >= Math.max(0, this.maxLines - 1)) {
      this.dropped++;
      return;
    }
    this.lines++;
    this.sink(`${JSON.stringify(line)}\n`);
  }

  progress(label: string, done: number, total: number): void {
    const l = label.length > 120 ? `${label.slice(0, 117)}...` : label;
    const t = Math.max(0, Math.floor(total));
    const d = Math.max(0, Math.min(t, Math.floor(done)));
    const prev = this.last.get(l);
    const at = this.now();
    if (prev && d !== 0 && d !== t) {
      const frac = t > 0 ? (d - prev.done) / t : 1;
      if (frac < 0.05 && at - prev.at < 200) return;
      if (d === prev.done) return;
    }
    if (prev && prev.done === d && (d === 0 || d === t)) return;
    this.last.set(l, { done: d, at });
    this.write({ t: "progress", label: l, done: d, total: t });
  }

  step(key: string, label: string, status: "start" | "done" | "resumed"): void {
    this.write({ t: "step", key, label: label.length > 120 ? `${label.slice(0, 117)}...` : label, status });
  }

  result(status: "ok" | "failed" | "cancelled", exitCode: number, code?: string): void {
    this.write({ t: "result", status, exitCode, ...(code ? { code } : {}) }, true);
  }
}
