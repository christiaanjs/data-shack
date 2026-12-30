// Port of frontend/src/catalogViews.ts for the Node DuckDB engine. Table-name
// parity with the browser client (SELECT * FROM my_table instead of raw
// storage URIs) is optional — see config.enableCatalogViews.
import type { DuckDBEngine } from "../duckdb/engine.js";
import { createLogger } from "../logger.js";
import { acquireProxyCred, buildS3Secret, parseStorageUri } from "../storage.js";
import { addCatalogSnapshot, loadCatalogSnapshots } from "./snapshots.js";
import { type ViewQueue, createViewQueue, mentionsTable } from "./viewQueue.js";

const logger = createLogger("catalog-views");

export interface CatalogTable {
  id: string;
  name: string;
  description: string | null;
  created_at: number;
}

export interface CatalogSnapshot {
  id: string;
  table_id: string;
  uri: string;
  storage_backend: string;
  access_mode: string;
  format: string | null;
  created_at: number;
}

export interface CatalogTableWithSnapshot extends CatalogTable {
  latestSnapshot: CatalogSnapshot | null;
}

export function readerFn(uri: string, format?: string | null): string {
  const fmt = format ?? inferFormat(uri);
  if (fmt === "parquet") return "read_parquet";
  if (fmt === "csv") return "read_csv_auto";
  return "read_json";
}

export function inferFormat(uri: string): string {
  if (uri.endsWith(".parquet")) return "parquet";
  if (uri.endsWith(".csv")) return "csv";
  if (uri.endsWith(".ndjson") || uri.endsWith(".jsonl")) return "ndjson";
  return "json";
}

/** What each catalog view currently points at, so job logs can say which snapshot a query read. */
export interface ViewState {
  snapshotId: string;
  uri: string;
  registeredAt: number;
}
const viewState = new Map<string, ViewState>();

/** Views (by name) referenced in `sql`, with the snapshot each currently points at. */
export function describeViewsUsedBy(sql: string): Array<ViewState & { name: string }> {
  const out: Array<ViewState & { name: string }> = [];
  for (const [name, state] of viewState) {
    if (mentionsTable(sql, name)) {
      out.push({ name, ...state });
    }
  }
  return out;
}

function recordView(name: string, snapshot: CatalogSnapshot): void {
  viewState.set(name, { snapshotId: snapshot.id, uri: snapshot.uri, registeredAt: Date.now() });
  logger.info(`view "${name}" -> snapshot ${snapshot.id} (${snapshot.uri})`);
}

export interface RegisterResult {
  tables: CatalogTableWithSnapshot[];
  failed: string[];
}

export async function fetchCatalogMetadata(
  workerBase: string,
  getAuthHeaders: () => Promise<Record<string, string>>,
): Promise<CatalogTableWithSnapshot[]> {
  const headers = await getAuthHeaders();
  const res = await fetch(`${workerBase}/catalog/snapshots-latest`, { headers });
  if (!res.ok) throw new Error(`Catalog fetch failed: ${res.status}`);
  const { tables } = (await res.json()) as { tables: CatalogTableWithSnapshot[] };
  return tables;
}

// Views being created at once. Nearly all of that time is spent waiting on the
// network. Kept below UV_THREADPOOL_SIZE (see Dockerfile), which every DuckDB
// call shares, so queries still get a thread meanwhile.
const REGISTER_CONCURRENCY = 8;

// The table holding the full snapshot history (see snapshots.ts), queued like a view.
const SNAPSHOT_HISTORY = "catalog_snapshots";

/** `onQueue` gets the queue as soon as the catalog's tables are known, before any view exists. */
export async function registerCatalogViews(
  engine: DuckDBEngine,
  workerBase: string,
  getAuthHeaders: () => Promise<Record<string, string>>,
  onQueue?: (queue: ViewQueue) => void,
): Promise<RegisterResult> {
  const tables = await fetchCatalogMetadata(workerBase, getAuthHeaders);

  const withSnaps = tables.filter(
    (t): t is CatalogTableWithSnapshot & { latestSnapshot: CatalogSnapshot } =>
      t.latestSnapshot !== null,
  );
  const snapshots = new Map(withSnaps.map((t) => [t.name, t.latestSnapshot]));
  const httpDsUrls = await resolveHttpDsUrls([...snapshots.values()], workerBase, getAuthHeaders);
  const secretsByBackend: BackendSecrets = new Map();
  const failed: string[] = [];

  const queue = createViewQueue(
    [SNAPSHOT_HISTORY, ...snapshots.keys()],
    async (name) => {
      if (name === SNAPSHOT_HISTORY) {
        // Best effort: the views don't depend on it.
        await loadCatalogSnapshots(engine, workerBase, getAuthHeaders).catch((err) =>
          logger.warn("catalog_snapshots load failed", err),
        );
        return;
      }
      const snapshot = snapshots.get(name);
      if (!snapshot) return;
      const attempt = async (preResolvedUrl?: string) => {
        const errors: string[] = [];
        await registerView(
          engine,
          name,
          snapshot,
          workerBase,
          getAuthHeaders,
          secretsByBackend,
          errors,
          preResolvedUrl,
        );
        return errors.length === 0;
      };
      if (await attempt(httpDsUrls.get(snapshot.uri))) return;
      await new Promise((r) => setTimeout(r, 2000));
      if (!(await attempt())) failed.push(name);
    },
    REGISTER_CONCURRENCY,
  );
  onQueue?.(queue);
  await queue.done;

  return { tables, failed };
}

/** One request for every http-ds:// URI. Any it can't resolve are retried one by one in registerView. */
async function resolveHttpDsUrls(
  snapshots: CatalogSnapshot[],
  workerBase: string,
  getAuthHeaders: () => Promise<Record<string, string>>,
): Promise<Map<string, string>> {
  const uris = snapshots.filter((s) => s.uri.startsWith("http-ds://")).map((s) => s.uri);
  if (uris.length === 0) return new Map();
  try {
    const authHeaders = await getAuthHeaders();
    const res = await fetch(`${workerBase}/api/storage/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ uris: uris.map((uri) => ({ uri, method: "GET" })) }),
    });
    if (!res.ok) return new Map();
    const data = (await res.json()) as { urls: Record<string, string> };
    return new Map(Object.entries(data.urls));
  } catch {
    return new Map();
  }
}

/** Per backend: its S3 secret being created, shared by every view that reads from it. */
type BackendSecrets = Map<string, Promise<void>>;

export async function refreshSingleView(
  engine: DuckDBEngine,
  tableName: string,
  snapshot: CatalogSnapshot,
  workerBase: string,
  getAuthHeaders: () => Promise<Record<string, string>>,
): Promise<void> {
  try {
    await addCatalogSnapshot(engine, tableName, snapshot);
  } catch (err) {
    logger.warn("catalog_snapshots update failed", err);
  }
  const failed: string[] = [];
  await registerView(engine, tableName, snapshot, workerBase, getAuthHeaders, new Map(), failed);
  if (failed.length > 0) {
    throw new Error(`Failed to refresh view for table "${tableName}"`);
  }
}

async function registerView(
  engine: DuckDBEngine,
  tableName: string,
  snapshot: CatalogSnapshot,
  workerBase: string,
  getAuthHeaders: () => Promise<Record<string, string>>,
  secretsByBackend: BackendSecrets,
  failed: string[],
  preResolvedUrl?: string,
): Promise<void> {
  const safeId = tableName.replace(/"/g, '""');

  if (snapshot.uri.startsWith("http-ds://")) {
    try {
      let tokenUrl = preResolvedUrl;
      if (!tokenUrl) {
        const authHeaders = await getAuthHeaders();
        const res = await fetch(`${workerBase}/api/storage/resolve`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          body: JSON.stringify({ uris: [{ uri: snapshot.uri, method: "GET" }] }),
        });
        if (!res.ok) {
          failed.push(tableName);
          return;
        }
        const data = (await res.json()) as { urls: Record<string, string> };
        tokenUrl = data.urls[snapshot.uri];
      }
      if (!tokenUrl) {
        failed.push(tableName);
        return;
      }
      await engine.runQuery(
        `CREATE OR REPLACE VIEW "${safeId}" AS SELECT * FROM ${readerFn(snapshot.uri, snapshot.format)}('${tokenUrl}')`,
      );
      recordView(tableName, snapshot);
    } catch (err) {
      logger.warn(`view "${tableName}" (http-ds) failed`, err);
      failed.push(tableName);
    }
    return;
  }

  const parsed = parseStorageUri(snapshot.uri);
  if (!parsed) {
    failed.push(tableName);
    return;
  }
  const { backend, key } = parsed;

  let secret = secretsByBackend.get(backend);
  if (!secret) {
    // Run as a preamble, so it can't collide with a query replacing the same secret.
    secret = acquireProxyCred(backend, "", workerBase, getAuthHeaders).then(async (cred) => {
      await engine.runQuery("SELECT 1", [buildS3Secret(cred)]);
    });
    secretsByBackend.set(backend, secret);
  }
  try {
    await secret;
  } catch (err) {
    logger.warn(`proxy credential for backend "${backend}" failed`, err);
    // Lets the next attempt ask again.
    if (secretsByBackend.get(backend) === secret) secretsByBackend.delete(backend);
    failed.push(tableName);
    return;
  }

  const readExpr = key.endsWith("/")
    ? `read_parquet('s3://${backend}/${key}**/*.parquet', hive_partitioning=true)`
    : `${readerFn(snapshot.uri, snapshot.format)}('s3://${backend}/${key}')`;

  try {
    await engine.runQuery(`CREATE OR REPLACE VIEW "${safeId}" AS SELECT * FROM ${readExpr}`);
    recordView(tableName, snapshot);
  } catch (err) {
    logger.warn(`view "${tableName}" failed`, err);
    failed.push(tableName);
  }
}
