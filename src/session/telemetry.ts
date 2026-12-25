// Structured, queryable log lines for the Session DO. Workers Logs can only
// group/filter on JSON fields, not on free text, so each of these is a single
// `console.log(JSON.stringify(...))` with a stable `event` name.
//
// Pure helpers (no Workers APIs) so they are unit-tested: test/telemetry.test.ts.

const SQL_PREVIEW_CHARS = 200;

/** Whitespace-collapsed, length-capped SQL for logs (full SQL is never logged). */
export function sqlPreview(sql: string, max = SQL_PREVIEW_CHARS): string {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Short stable hash (FNV-1a, 32-bit) to group repeats of the same SQL. */
export function sqlHash(sql: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < sql.length; i++) {
    h ^= sql.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export interface QueryLogInput {
  /** Who asked: "mcp:run_query", "api:query", … ("unknown" if the caller didn't say). */
  source?: string;
  authMethod?: string;
  userId: string;
  queryId: string;
  sql: string;
  durationMs: number;
  /** Whether this query had to start the container first. */
  wokeContainer: boolean;
  rows?: number;
  /** Error code/message when the query did not return a result. */
  error?: string;
}

export function queryLogEntry(i: QueryLogInput): Record<string, unknown> {
  return {
    event: "session.query",
    source: i.source ?? "unknown",
    authMethod: i.authMethod ?? "unknown",
    userId: i.userId,
    queryId: i.queryId,
    ok: i.error === undefined,
    durationMs: i.durationMs,
    wokeContainer: i.wokeContainer,
    rows: i.rows ?? null,
    error: i.error ?? null,
    sqlHash: sqlHash(i.sql),
    sqlChars: i.sql.length,
    sqlPreview: sqlPreview(i.sql),
  };
}

/** Sent by the container just before it exits on its own (container/src/index.ts). */
export interface Goodbye {
  type: "goodbye";
  reason?: string;
  idleMs?: number;
  lastActivityKind?: string;
  lastActivityAgoMs?: number;
  uptimeMs?: number;
  messages?: Record<string, number>;
  work?: Record<string, number>;
}

/** A goodbye older than this is not about the exit being logged. */
export const GOODBYE_MAX_AGE_MS = 2 * 60_000;

/**
 * Why a container exited. A recent goodbye means it left deliberately; none
 * means it was stopped from outside (platform timeout, rollout) or crashed.
 */
export function exitLogEntry(input: {
  userId: string;
  uptimeMs: number | null;
  error?: string;
  goodbye?: (Goodbye & { at: number }) | null;
  now: number;
}): Record<string, unknown> {
  const g =
    input.goodbye && input.now - input.goodbye.at <= GOODBYE_MAX_AGE_MS ? input.goodbye : null;
  return {
    event: "session.container_exit",
    userId: input.userId,
    uptimeMs: input.uptimeMs,
    exitedBy: g ? "container" : "external",
    reason: g ? (g.reason ?? "unspecified") : "no goodbye (platform stop, rollout, or crash)",
    lastActivityKind: g?.lastActivityKind ?? null,
    lastActivityAgoMs: g?.lastActivityAgoMs ?? null,
    queriesRun: g?.work?.query ?? null,
    jobsRun: g?.work?.transform_job ?? null,
    messages: g?.messages ?? null,
    error: input.error ?? null,
  };
}

export const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
export const MAX_QUERY_TIMEOUT_MS = 10 * 60_000;

/** Caller-requested query timeout, clamped to [1s, MAX]; anything unusable gives the default. */
export function resolveQueryTimeoutMs(requested: unknown): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return DEFAULT_QUERY_TIMEOUT_MS;
  return Math.min(MAX_QUERY_TIMEOUT_MS, Math.max(1_000, Math.round(requested)));
}
