// Port of frontend/src/catalogWs.ts for the Node engine — connects to
// /catalog/ws and keeps DuckDB views in sync with catalog commits so SQL can
// reference catalog tables by name (SELECT * FROM my_table).
import type { TokenProvider } from "../auth/tokenProvider.js";
import type { DuckDBEngine } from "../duckdb/engine.js";
import { createLogger } from "../logger.js";
import { type PersistentWs, connectPersistentWs } from "../wsClient.js";
import { type ViewQueue, mentionsTable } from "./viewQueue.js";
import { type CatalogSnapshot, refreshSingleView, registerCatalogViews } from "./views.js";

const logger = createLogger("catalog-ws");

export interface CatalogCommitEvent {
  table: string;
  snapshotId: string;
  uri: string;
  storage_backend: string;
  access_mode: string;
  format: string | null;
  /** Server-side snapshot creation time (ms); absent from older workers. */
  createdAt?: number;
}

// How long queries wait for the catalog socket to connect and list its tables.
// Shorter than the Session DO's 30 s query timeout, so if it never connects,
// queries run without views rather than time out.
const FIRST_CONNECT_GIVE_UP_MS = 20_000;

export interface CatalogConnection extends PersistentWs {
  /**
   * Resolves once the views `sql` reads are up to date. Without `sql`, or when
   * it names no known table (e.g. SHOW TABLES), waits for every view.
   */
  getCatalogReady(sql?: string): Promise<void>;
}

export function connectCatalogWs(config: {
  workerBase: string;
  tokenProvider: TokenProvider;
  engine: DuckDBEngine;
  onCommit?: (event: CatalogCommitEvent) => void;
}): CatalogConnection {
  const { workerBase, tokenProvider, engine, onCommit } = config;
  const getAuthHeaders = () => tokenProvider.getAuthHeaders();

  // Chain-accumulates so concurrent commits never clobber each other's view refresh.
  let refreshChain: Promise<void> = Promise.resolve();

  // Commits whose view refresh hasn't finished, by table.
  const pendingCommits = new Map<string, number>();

  // The latest full sync's queue, once its tables are known. Pending until the
  // first sync gets that far, so a query that arrives on the session socket
  // before this socket has even opened waits instead of failing with a missing
  // table. Null if a sync failed or the socket didn't connect in time.
  let queueReady: Promise<ViewQueue | null>;
  function expectQueue(): (queue: ViewQueue | null) => void {
    let publish: (queue: ViewQueue | null) => void = () => {};
    queueReady = new Promise((resolve) => {
      publish = resolve;
    });
    return publish;
  }
  const setFirstQueue = expectQueue();
  let connected = false;
  setTimeout(() => {
    if (!connected) setFirstQueue(null);
  }, FIRST_CONNECT_GIVE_UP_MS).unref();

  async function fullResync(publish: (queue: ViewQueue | null) => void): Promise<void> {
    try {
      const { failed } = await registerCatalogViews(engine, workerBase, getAuthHeaders, publish);
      if (failed.length > 0) logger.warn(`view registration failed for: ${failed.join(", ")}`);
      else logger.info("catalog views registered");
    } catch (err) {
      logger.error("catalog view registration failed", err);
    } finally {
      publish(null); // no-op unless it failed before listing the tables
    }
  }

  async function getCatalogReady(sql?: string): Promise<void> {
    const queue = await queueReady;
    if (queue && sql) {
      const names = queue.names.filter((name) => mentionsTable(sql, name));
      const committed = [...pendingCommits.keys()].some((name) => mentionsTable(sql, name));
      if (names.length > 0 && !committed) return queue.waitFor(names);
    }
    // Read after the wait above, so it includes a sync that started meanwhile.
    await refreshChain;
  }

  const persistent = connectPersistentWs(
    workerBase,
    "/catalog/ws",
    tokenProvider,
    {
      // Bare string: answered by the DO's runtime auto-response without waking it.
      pingPayload: "ping",
      onOpen: (_ws, isReconnect) => {
        // On (re)connect, do a full resync: on first connect there are no
        // views yet; on reconnect, commits broadcast while the socket was
        // down were missed and views may be stale.
        connected = true;
        const publish = isReconnect ? expectQueue() : setFirstQueue;
        refreshChain = refreshChain.then(() => fullResync(publish));
      },
      onMessage: (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type !== "commit") return;

        const event: CatalogCommitEvent = {
          table: msg.table as string,
          snapshotId: msg.snapshotId as string,
          uri: msg.uri as string,
          storage_backend: msg.storage_backend as string,
          access_mode: msg.access_mode as string,
          format: (msg.format as string | null) ?? null,
          createdAt: typeof msg.createdAt === "number" ? msg.createdAt : undefined,
        };
        const snapshot: CatalogSnapshot = {
          id: event.snapshotId,
          table_id: "",
          uri: event.uri,
          storage_backend: event.storage_backend,
          access_mode: event.access_mode,
          format: event.format,
          created_at: event.createdAt ?? Date.now(),
        };

        logger.info(
          `commit received: table=${event.table} snapshot=${event.snapshotId} uri=${event.uri}`,
        );
        pendingCommits.set(event.table, (pendingCommits.get(event.table) ?? 0) + 1);
        const thisRefresh = refreshChain.then(async () => {
          try {
            await refreshSingleView(engine, event.table, snapshot, workerBase, getAuthHeaders);
          } catch {
            await new Promise((r) => setTimeout(r, 2000));
            try {
              await refreshSingleView(engine, event.table, snapshot, workerBase, getAuthHeaders);
            } catch (err) {
              logger.error(`failed to refresh view for table "${event.table}"`, err);
            }
          }
          const left = (pendingCommits.get(event.table) ?? 1) - 1;
          if (left > 0) pendingCommits.set(event.table, left);
          else pendingCommits.delete(event.table);
        });
        refreshChain = thisRefresh;
        onCommit?.(event);
      },
    },
    "catalog-ws",
  );

  return {
    ...persistent,
    getCatalogReady,
  };
}
