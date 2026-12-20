import { describe, expect, it } from "vitest";
import { createIdleMonitor } from "../container/src/idleMonitor.ts";

function setup(idleMs = 600_000) {
  let t = 1_000_000;
  let fired = 0;
  const monitor = createIdleMonitor({ idleMs, onIdle: () => fired++, now: () => t });
  return {
    monitor,
    advance: (ms: number) => {
      t += ms;
    },
    fired: () => fired,
  };
}

describe("createIdleMonitor", () => {
  it("does not fire before the idle window has elapsed", () => {
    const s = setup();
    s.advance(599_999);
    expect(s.monitor.check()).toBe(false);
    expect(s.fired()).toBe(0);
  });

  it("fires once the idle window has elapsed, and only once", () => {
    const s = setup();
    s.advance(600_000);
    expect(s.monitor.check()).toBe(true);
    s.advance(600_000);
    expect(s.monitor.check()).toBe(false);
    expect(s.fired()).toBe(1);
  });

  it("touch() resets the window", () => {
    const s = setup();
    s.advance(500_000);
    s.monitor.touch();
    s.advance(500_000);
    expect(s.monitor.check()).toBe(false);
    s.advance(100_000);
    expect(s.monitor.check()).toBe(true);
  });

  it("never fires while work is in flight, however long it runs", () => {
    const s = setup();
    s.monitor.begin();
    s.advance(3_600_000);
    expect(s.monitor.check()).toBe(false);
    expect(s.monitor.remainingMs()).toBeNull();
  });

  it("counts from the end of the work, not its start", () => {
    const s = setup();
    s.monitor.begin();
    s.advance(3_600_000);
    s.monitor.end();
    s.advance(599_999);
    expect(s.monitor.check()).toBe(false);
    s.advance(1);
    expect(s.monitor.check()).toBe(true);
  });

  it("waits for all overlapping work to finish", () => {
    const s = setup();
    s.monitor.begin();
    s.monitor.begin();
    s.monitor.end();
    s.advance(1_000_000);
    expect(s.monitor.check()).toBe(false);
    s.monitor.end();
    s.advance(600_000);
    expect(s.monitor.check()).toBe(true);
  });

  it("tolerates an unbalanced end()", () => {
    const s = setup();
    s.monitor.end();
    s.monitor.begin();
    s.advance(1_000_000);
    expect(s.monitor.check()).toBe(false);
  });

  it("reports the time remaining", () => {
    const s = setup();
    s.advance(100_000);
    expect(s.monitor.remainingMs()).toBe(500_000);
    s.advance(1_000_000);
    expect(s.monitor.remainingMs()).toBe(0);
  });
});
