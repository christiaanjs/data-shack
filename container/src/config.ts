export type AuthMode = "dev-token" | "oauth-refresh" | "token";

export interface Config {
  /** Base HTTP(S) origin of the data-shack Worker, e.g. https://data-shack.example.workers.dev */
  workerBase: string;
  authMode: AuthMode;
  /** dev-token mode: the shared secret matching the Worker's DEV_TOKEN. */
  devToken?: string;
  /** token mode: an API token minted via `dshack auth create-token`, the Workbench UI, or POST /api/tokens. */
  apiToken?: string;
  /** oauth-refresh mode: path to the JSON credential file produced by `npm run login`. */
  credentialsPath: string;
  /** Whether to also connect to /catalog/ws and register DuckDB views per catalog table. */
  enableCatalogViews: boolean;
  /** DuckDB database file path, or ":memory:" for an ephemeral in-process database. */
  duckdbPath: string;
  /** Fixed extension directory (set by the Docker image at build time so httpfs loads offline). */
  duckdbExtensionDir?: string;
  /** Port for the bare inbound HTTP health check — see src/health.ts. */
  healthPort: number;
  /**
   * Exit the process after this many ms with no query/job/message from the
   * Session DO. 0 (default) disables it — right for an always-on VPS. The
   * Session DO sets it when it wakes a Cloudflare container, because the
   * platform's own inactivity timeout doesn't reliably stop an idle one.
   */
  idleExitMs: number;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function loadConfig(): Config {
  const workerBase = requireEnv("WORKER_URL").replace(/\/+$/, "");
  const authMode = (process.env.AUTH_MODE ?? "dev-token") as AuthMode;
  if (authMode !== "dev-token" && authMode !== "oauth-refresh" && authMode !== "token") {
    throw new Error(
      `Invalid AUTH_MODE "${authMode}" — must be "token", "dev-token", or "oauth-refresh"`,
    );
  }

  const devToken = process.env.DEV_TOKEN;
  if (authMode === "dev-token" && !devToken) {
    throw new Error("AUTH_MODE=dev-token requires DEV_TOKEN to be set");
  }

  const apiToken = process.env.API_TOKEN;
  if (authMode === "token" && !apiToken) {
    throw new Error(
      "AUTH_MODE=token requires API_TOKEN to be set — create one with `dshack auth create-token`, " +
        "in the Workbench UI (Settings → API Tokens), or POST /api/tokens",
    );
  }

  return {
    workerBase,
    authMode,
    devToken,
    apiToken,
    credentialsPath: process.env.AUTH_CREDENTIALS_PATH ?? "/data/credentials.json",
    enableCatalogViews: (process.env.ENABLE_CATALOG_VIEWS ?? "true").toLowerCase() !== "false",
    duckdbPath: process.env.DUCKDB_PATH ?? ":memory:",
    duckdbExtensionDir: process.env.DUCKDB_EXTENSION_DIR,
    healthPort: Number.parseInt(process.env.PORT ?? "8080", 10),
    idleExitMs: Math.max(0, Number.parseInt(process.env.IDLE_EXIT_MS ?? "0", 10) || 0),
  };
}
