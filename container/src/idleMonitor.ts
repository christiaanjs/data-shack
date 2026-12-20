// Self-exit when idle. Cloudflare's setInactivityTimeout has been observed not
// to fire for this container (its outbound WebSocket pings and the health
// probe appear to count as activity), so the process ends itself instead:
// once nothing has happened for `idleMs`, `onIdle` runs (the caller exits).
//
// "Activity" is real work only — a query or transform job running, or any
// message arriving from the Session DO. Keepalive pings do NOT count.
//
// Pure (no Node imports, injectable clock) so it is unit-tested from the root
// vitest suite: test/idle-monitor.test.ts.

export interface IdleMonitor {
  /** Record activity now (e.g. a message arrived). */
  touch(): void;
  /** A unit of work started; the monitor never fires while any is in flight. */
  begin(): void;
  /** A unit of work finished; also counts as activity. */
  end(): void;
  /** Fire `onIdle` (once) if idle for long enough. Returns whether it fired. */
  check(): boolean;
  /** Milliseconds until it would fire, or null if work is in flight/already fired. */
  remainingMs(): number | null;
}

export function createIdleMonitor(opts: {
  idleMs: number;
  onIdle: () => void;
  now?: () => number;
}): IdleMonitor {
  const now = opts.now ?? Date.now;
  let lastActivity = now();
  let inFlight = 0;
  let fired = false;

  return {
    touch() {
      lastActivity = now();
    },
    begin() {
      inFlight++;
      lastActivity = now();
    },
    end() {
      inFlight = Math.max(0, inFlight - 1);
      lastActivity = now();
    },
    check() {
      if (fired || inFlight > 0 || now() - lastActivity < opts.idleMs) return false;
      fired = true;
      opts.onIdle();
      return true;
    },
    remainingMs() {
      if (fired || inFlight > 0) return null;
      return Math.max(0, opts.idleMs - (now() - lastActivity));
    },
  };
}
