/**
 * Lookahead scheduler on the audio clock (the "two clocks" pattern): a cheap JS timer only wakes us
 * up; every event time is computed from `start + bar * barDur` on AudioContext.currentTime, so there
 * is no cumulative drift. Events are handed out shortly (lookahead) before they are due; events
 * already too late (the timer was starved) are dropped instead of piling up.
 */

export interface Timed<E> {
  time: number;
  ev: E;
}

export class LookaheadScheduler<E> {
  private nextBar = 0;
  private queue: Timed<E>[] = [];
  dropped = 0;

  constructor(
    private readonly now: () => number,
    readonly start: number,
    readonly barDur: number,
    private readonly compose: (bar: number, barStart: number) => Timed<E>[],
    readonly lookahead = 0.25,
    readonly late = 0.05,
  ) {}

  barStart(n: number): number {
    return this.start + n * this.barDur;
  }

  /** Bar index currently playing (may be negative before the start). */
  barAt(t: number): number {
    return Math.floor((t - this.start) / this.barDur);
  }

  /** Events due before now + lookahead, in time order. */
  pump(): Timed<E>[] {
    const now = this.now();
    const horizon = now + this.lookahead;
    while (this.barStart(this.nextBar) < horizon) {
      const bs = this.barStart(this.nextBar);
      if (bs + this.barDur < now - this.late) {
        this.nextBar = Math.max(this.nextBar + 1, this.barAt(now));
        continue;
      }
      for (const e of this.compose(this.nextBar, bs)) this.queue.push(e);
      this.nextBar++;
    }
    this.queue.sort((a, b) => a.time - b.time);
    const out: Timed<E>[] = [];
    let i = 0;
    for (; i < this.queue.length; i++) {
      const q = this.queue[i] as Timed<E>;
      if (q.time >= horizon) break;
      if (q.time < now - this.late) this.dropped++;
      else out.push(q.time < now ? { time: now, ev: q.ev } : q);
    }
    this.queue = this.queue.slice(i);
    return out;
  }
}
