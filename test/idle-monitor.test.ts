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

  it("snapshot() names the last activity and counts messages and work", () => {
    const s = setup();
    s.advance(1_000);
    s.monitor.touch("query");
    s.monitor.begin("query");
    s.advance(2_000);
    s.monitor.end("query");
    s.monitor.touch("job_status");
    s.advance(5_000);
    const snap = s.monitor.snapshot();
    expect(snap.lastActivityKind).toBe("job_status");
    expect(snap.lastActivityAgoMs).toBe(5_000);
    expect(snap.uptimeMs).toBe(8_000);
    expect(snap.messages).toEqual({ query: 1, job_status: 1 });
    expect(snap.work).toEqual({ query: 1 });
  });

  it("snapshot() reports <kind>_done after work ends, and 'start' before any activity", () => {
    const s = setup();
    expect(s.monitor.snapshot().lastActivityKind).toBe("start");
    s.monitor.begin("transform_job");
    s.monitor.end("transform_job");
    expect(s.monitor.snapshot().lastActivityKind).toBe("transform_job_done");
  });

  it("snapshot() is a copy, not live state", () => {
    const s = setup();
    const snap = s.monitor.snapshot();
    s.monitor.touch("query");
    expect(snap.messages).toEqual({});
  });
});
