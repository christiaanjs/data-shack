import { DuckDBInstance } from "@duckdb/node-api";
import { createLogger } from "../logger.js";

const logger = createLogger("duckdb");

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
}

// Recursively convert DuckDB Node API values to JSON-serializable types.
// Mirrors frontend/src/duckdb.ts's serializeArrowValue: BIGINT becomes a
// plain number when it fits in Number.MAX_SAFE_INTEGER, otherwise a string
// (matching what the browser client already sends over the same WS protocol,
// so MCP callers see identical row shapes regardless of which client answered).
function serializeValue(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === "bigint") {
    const MAX = BigInt(Number.MAX_SAFE_INTEGER);
    const MIN = -MAX;
    return v >= MIN && v <= MAX ? Number(v) : String(v);
  }
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(serializeValue);
  if (typeof v === "object") {
    // Plain data (STRUCT rows, etc.) recurse; opaque wrapper types the node
    // API returns for exotic DuckDB types (INTERVAL, UUID, BLOB, ...) fall
    // back to their string form rather than serializing as "{}".
    const ctorName = (v as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === "Object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = serializeValue(val);
      }
      return out;
    }
    return String(v);
  }
  return v;
}

export class DuckDBEngine {
  private instance: DuckDBInstance | null = null;
  // Preamble statements are CREATE OR REPLACE SECRET, and secrets are
  // instance-global: two connections replacing the same secret at once fail
  // with a "Catalog write-write conflict". Node DuckDB runs connections truly
  // in parallel (duckdb-wasm's single worker thread serialises them, which is
  // why the browser client never sees this), so chain the preambles. The
  // queries themselves still run concurrently.
  private preambleChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dbPath: string,
    private readonly extensionDir?: string,
  ) {}

  async init(): Promise<void> {
    this.instance = await DuckDBInstance.create(this.dbPath);
    const conn = await this.instance.connect();
    try {
      if (this.extensionDir) {
        // Pins DuckDB to the directory the Docker image pre-populated at
        // build time (see docker/install-httpfs.mjs), decoupling it from
        // whatever $HOME the build vs. runtime user/stage happens to have.
        await conn.run(`SET extension_directory = '${this.extensionDir.replace(/'/g, "''")}';`);
      }
      // The Docker image pre-installs httpfs at build time so a plain LOAD
      // works with no outbound network call. Falling back to INSTALL keeps
      // `npm run dev` working outside the image, where it isn't cached yet.
      try {
        await conn.run("LOAD httpfs;");
      } catch {
        await conn.run("INSTALL httpfs;");
        await conn.run("LOAD httpfs;");
      }
    } finally {
      conn.closeSync();
    }
    logger.info(`DuckDB initialized (${this.dbPath}), httpfs loaded`);
  }

  // Connections of queries currently running, by caller-supplied id, so
  // cancel() can interrupt them. Ids cancelled before they start are kept
  // until the query arrives and is refused.
  private readonly running = new Map<string, { interrupt(): void }>();
  private readonly cancelledEarly = new Set<string>();

  /** Interrupts a running query (or refuses it if it hasn't started). Returns true if it was running. */
  cancel(queryId: string): boolean {
    const conn = this.running.get(queryId);
    if (conn) {
      conn.interrupt();
      return true;
    }
    // Cancel for a query that hasn't started (or already finished); bounded so late ones can't pile up.
    if (this.cancelledEarly.size >= 100) {
      const oldest = this.cancelledEarly.values().next().value;
      if (oldest !== undefined) this.cancelledEarly.delete(oldest);
    }
    this.cancelledEarly.add(queryId);
    return false;
  }

  async runQuery(sql: string, preamble?: string[], queryId?: string): Promise<QueryResult> {
    if (!this.instance) throw new Error("DuckDBEngine not initialized");
    if (queryId && this.cancelledEarly.delete(queryId)) throw new Error("Query cancelled");
    const conn = await this.instance.connect();
    if (queryId) this.running.set(queryId, conn);
    try {
      if (preamble && preamble.length > 0) {
        const run = this.preambleChain.then(async () => {
          for (const stmt of preamble) await conn.run(stmt);
        });
        this.preambleChain = run.catch(() => undefined);
        await run;
      }
      const reader = await conn.runAndReadAll(sql);
      const columns = reader.columnNames();
      const rowsRaw = reader.getRowsJS();
      const rows = rowsRaw.map((row) => row.map(serializeValue));
      return { columns, rows };
    } finally {
      if (queryId) this.running.delete(queryId);
      conn.closeSync();
    }
  }
}
