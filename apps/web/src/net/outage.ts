/**
 * Server outage tracking for the live room: tells "the browser is offline" apart from "the server
 * can't be reached" (the demo host PC is off or offline) and paces the retries.
 *
 * - The outage starts when the room socket drops (or at the first failed reach attempt).
 * - After `asleepAfterMs` of failing to reach the server while the browser itself is online, the
 *   state is "asleep" and the UI shows the persistent "taking a nap" banner.
 * - Retries back off exponentially from `baseMs`, capped at `capMs`.
 * - A browser offline period resets the clock: the server isn't to blame for it.
 */
export const ASLEEP_AFTER_MS = 10_000;
export const RETRY_BASE_MS = 1000;
export const RETRY_CAP_MS = 15_000;

export const NAP_COPY =
  "Build Party is taking a nap. This demo runs on its maker's own PC, and that PC is off or offline right now. We'll reconnect you by ourselves when it's back.";

export type ReachState = "ok" | "browserOffline" | "trying" | "asleep";

export class Outage {
  private since: number | null = null;
  private failures = 0;

  constructor(private readonly opts: { asleepAfterMs: number; baseMs: number; capMs: number } = { asleepAfterMs: ASLEEP_AFTER_MS, baseMs: RETRY_BASE_MS, capMs: RETRY_CAP_MS }) {}

  /** The room socket dropped (not consented): the outage clock starts unless it already runs. */
  dropped(now: number): void {
    if (this.since === null) this.since = now;
  }

  /** A reach attempt (reconnect / ticket) failed. Returns the state to show. */
  fail(now: number, browserOnline: boolean): ReachState {
    this.failures++;
    if (!browserOnline) {
      this.since = null;
      return "browserOffline";
    }
    if (this.since === null) this.since = now;
    return this.state(now, true);
  }

  /** The browser went offline: the server is not to blame, so restart the clock when it is back. */
  browserOffline(): void {
    this.since = null;
  }

  /** Connected again. */
  ok(): void {
    this.since = null;
    this.failures = 0;
  }

  state(now: number, browserOnline: boolean): ReachState {
    if (!browserOnline) return "browserOffline";
    if (this.since === null) return "ok";
    return now - this.since >= this.opts.asleepAfterMs ? "asleep" : "trying";
  }

  /** Milliseconds until the "asleep" threshold (0 when past it, null when no outage runs). */
  untilAsleep(now: number): number | null {
    return this.since === null ? null : Math.max(0, this.since + this.opts.asleepAfterMs - now);
  }

  /** Delay before the next attempt: base * 2^(failures-1), capped. */
  nextDelay(): number {
    const n = Math.max(0, this.failures - 1);
    return Math.min(this.opts.capMs, this.opts.baseMs * 2 ** Math.min(n, 16));
  }
}
