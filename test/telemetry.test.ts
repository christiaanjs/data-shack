import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  GOODBYE_MAX_AGE_MS,
  MAX_QUERY_TIMEOUT_MS,
  exitLogEntry,
  queryLogEntry,
  resolveQueryTimeoutMs,
  sqlHash,
  sqlPreview,
} from "../src/session/telemetry.ts";

describe("sqlPreview", () => {
  it("collapses whitespace and trims", () => {
    expect(sqlPreview("  SELECT *\n  FROM   t\n")).toBe("SELECT * FROM t");
  });

  it("truncates long SQL with an ellipsis", () => {
    const out = sqlPreview(`SELECT ${"x, ".repeat(200)}`);
    expect(out.length).toBe(201);
    expect(out.endsWith("…")).toBe(true);
  });

  it("leaves short SQL alone", () => {
    expect(sqlPreview("SELECT 1")).toBe("SELECT 1");
  });
});

describe("sqlHash", () => {
  it("is stable and distinguishes different SQL", () => {
    expect(sqlHash("SELECT 1")).toBe(sqlHash("SELECT 1"));
    expect(sqlHash("SELECT 1")).not.toBe(sqlHash("SELECT 2"));
    expect(sqlHash("SELECT 1")).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("queryLogEntry", () => {
  const base = {
    userId: "usr_a",
    queryId: "q1",
    sql: "SELECT  1",
    durationMs: 42,
    wokeContainer: false,
  };

  it("records caller, outcome and a bounded SQL preview", () => {
    const e = queryLogEntry({
      ...base,
      source: "mcp:run_query",
      authMethod: "api-token",
      rows: 3,
    });
    expect(e).toMatchObject({
      event: "session.query",
      source: "mcp:run_query",
      authMethod: "api-token",
      ok: true,
      rows: 3,
      error: null,
      durationMs: 42,
      wokeContainer: false,
      sqlPreview: "SELECT 1",
      sqlChars: 9,
    });
  });

  it("marks failures and defaults unknown callers", () => {
    const e = queryLogEntry({ ...base, error: "no_session", wokeContainer: true });
    expect(e).toMatchObject({
      ok: false,
      error: "no_session",
      rows: null,
      source: "unknown",
      authMethod: "unknown",
      wokeContainer: true,
    });
  });

  it("is JSON-serialisable on one line", () => {
    const line = JSON.stringify(queryLogEntry({ ...base, sql: "SELECT\n1" }));
    expect(line.includes("\n")).toBe(false);
    expect(JSON.parse(line).event).toBe("session.query");
  });
});

describe("exitLogEntry", () => {
  const goodbye = {
    type: "goodbye" as const,
    reason: "idle",
    lastActivityKind: "query_done",
    lastActivityAgoMs: 600_500,
    work: { query: 4, transform_job: 1 },
    messages: { query: 4, job_status: 2 },
    at: 1_000_000,
  };

  it("attributes a recent goodbye to the container", () => {
    const e = exitLogEntry({ userId: "u", uptimeMs: 1_111_000, goodbye, now: 1_005_000 });
    expect(e).toMatchObject({
      event: "session.container_exit",
      exitedBy: "container",
      reason: "idle",
      lastActivityKind: "query_done",
      queriesRun: 4,
      jobsRun: 1,
      uptimeMs: 1_111_000,
    });
  });

  it("treats a missing goodbye as an external stop", () => {
    const e = exitLogEntry({ userId: "u", uptimeMs: 5, goodbye: null, now: 1 });
    expect(e.exitedBy).toBe("external");
    expect(e.lastActivityKind).toBeNull();
  });

  it("ignores a stale goodbye from an earlier container run", () => {
    const e = exitLogEntry({
      userId: "u",
      uptimeMs: 5,
      goodbye,
      now: goodbye.at + GOODBYE_MAX_AGE_MS + 1,
    });
    expect(e.exitedBy).toBe("external");
  });

  it("carries the exit error", () => {
    const e = exitLogEntry({ userId: "u", uptimeMs: null, error: "Error: boom", now: 1 });
    expect(e).toMatchObject({ uptimeMs: null, error: "Error: boom" });
  });
});

describe("resolveQueryTimeoutMs", () => {
  it("defaults when absent or unusable", () => {
    expect(resolveQueryTimeoutMs(undefined)).toBe(DEFAULT_QUERY_TIMEOUT_MS);
    expect(resolveQueryTimeoutMs("60")).toBe(DEFAULT_QUERY_TIMEOUT_MS);
    expect(resolveQueryTimeoutMs(Number.NaN)).toBe(DEFAULT_QUERY_TIMEOUT_MS);
  });

  it("passes sensible values through and clamps the rest", () => {
    expect(resolveQueryTimeoutMs(120_000)).toBe(120_000);
    expect(resolveQueryTimeoutMs(5)).toBe(1_000);
    expect(resolveQueryTimeoutMs(24 * 3_600_000)).toBe(MAX_QUERY_TIMEOUT_MS);
  });
});
