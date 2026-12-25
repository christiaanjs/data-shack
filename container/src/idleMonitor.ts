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

/** What the monitor knew when it fired — sent to the Session DO as a `goodbye`. */
export interface IdleSnapshot {
  /** Kind of the most recent activity, e.g. "query", "query_done", "job_status", "start". */
  lastActivityKind: string;
  lastActivityAgoMs: number;
  uptimeMs: number;
  /** Messages received from the Session DO, by type. */
  messages: Record<string, number>;
  /** Units of work started, by kind (e.g. query, transform_job). */
  work: Record<string, number>;
}

export interface IdleMonitor {
  /** Record activity now (e.g. a message of this type arrived). */
  touch(kind?: string): void;
  /** A unit of work started; the monitor never fires while any is in flight. */
  begin(kind?: string): void;
  /** A unit of work finished; also counts as activity. */
  end(kind?: string): void;
  /** What happened since the monitor started (for exit diagnostics). */
  snapshot(): IdleSnapshot;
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
  const startedAt = now();
  let lastActivity = startedAt;
  let lastKind = "start";
  let inFlight = 0;
  let fired = false;
  const messages: Record<string, number> = {};
  const work: Record<string, number> = {};

  return {
    touch(kind = "message") {
      lastActivity = now();
      lastKind = kind;
      messages[kind] = (messages[kind] ?? 0) + 1;
    },
    begin(kind = "work") {
      inFlight++;
      lastActivity = now();
      lastKind = kind;
      work[kind] = (work[kind] ?? 0) + 1;
    },
    end(kind = "work") {
      inFlight = Math.max(0, inFlight - 1);
      lastActivity = now();
      lastKind = `${kind}_done`;
    },
    snapshot() {
      const t = now();
      return {
        lastActivityKind: lastKind,
        lastActivityAgoMs: t - lastActivity,
        uptimeMs: t - startedAt,
        messages: { ...messages },
        work: { ...work },
      };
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
