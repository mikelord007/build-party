import { describe, expect, it } from "vitest";
import { Outage } from "./outage";

describe("Outage", () => {
  it("is ok until something drops", () => {
    const o = new Outage();
    expect(o.state(0, true)).toBe("ok");
    expect(o.untilAsleep(0)).toBeNull();
  });

  it("goes from trying to asleep after 10 s of failing to reach the server while online", () => {
    const o = new Outage();
    o.dropped(1000);
    expect(o.fail(1300, true)).toBe("trying");
    expect(o.fail(9000, true)).toBe("trying");
    expect(o.untilAsleep(9000)).toBe(2000);
    expect(o.fail(11_000, true)).toBe("asleep");
    expect(o.state(30_000, true)).toBe("asleep");
  });

  it("keeps the browser offline state apart, and restarts the clock once the browser is back", () => {
    const o = new Outage();
    o.dropped(0);
    expect(o.fail(20_000, false)).toBe("browserOffline");
    expect(o.state(20_000, false)).toBe("browserOffline");
    // Back online at 25 s, server still unreachable: not asleep until 10 s later.
    expect(o.fail(25_000, true)).toBe("trying");
    expect(o.state(34_000, true)).toBe("trying");
    expect(o.state(35_000, true)).toBe("asleep");
  });

  it("browserOffline() resets the clock", () => {
    const o = new Outage();
    o.dropped(0);
    o.browserOffline();
    expect(o.state(50_000, true)).toBe("ok");
  });

  it("backs off exponentially up to 15 s and resets when connected", () => {
    const o = new Outage();
    o.dropped(0);
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      o.fail(i, true);
      delays.push(o.nextDelay());
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
    o.ok();
    expect(o.state(100_000, true)).toBe("ok");
    o.fail(100_000, true);
    expect(o.nextDelay()).toBe(1000);
  });
});
