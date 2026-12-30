# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Bootstrap a new environment

```bash
./scripts/bootstrap.sh                   # production (default)
./scripts/bootstrap.sh --env staging     # staging
./scripts/bootstrap.sh --env local       # local dev (.dev.vars)
./scripts/bootstrap.sh --env production --deploy  # bootstrap + deploy in one step
```

The script:
1. Creates the D1 database (idempotent — skips if already exists) and patches `wrangler.toml`
2. Applies all D1 migrations
3. Walks you through creating a Google OAuth 2.0 Web Application credential (console link + prompt)
4. Generates a `JWT_SECRET` via `openssl`
5. Pushes all secrets to Cloudflare via `wrangler secret put` (or writes `.dev.vars` for local)

Requires: `wrangler` (or npx), `openssl`, `jq`.

## Pre-commit checklist

**Always run all three checks before every commit** — CI enforces the same checks and will fail otherwise:

```bash
npm test          # 409 vitest tests across 21 test files via @cloudflare/vitest-pool-workers
npm run typecheck # tsc for worker + tsc -p test/tsconfig.json
npm run lint      # biome check . (lint + format + import order)
```

**Never skip `npm run lint`.** Biome enforces formatting, import order, and lint rules across both the worker (`src/`) and frontend (`frontend/src/`). A clean lint check is required before every commit without exception. If lint fails, fix it first — auto-fix covers most issues:

```bash
npx biome check --fix --unsafe .
```

Frontend has its own typecheck (no test suite yet):

```bash
cd frontend && npm run typecheck
```

`aws4fetch` is a dev dependency used only in `test/proxy-s3client.test.ts` — it is not imported by any worker source file and will never appear in the Wrangler bundle.

## Repository structure

Five independent packages share this repo:

- **Root** (`src/`, `test/`, `migrations/`) — Cloudflare Worker (Hono + D1 + Wrangler)
- **`frontend/`** — Cloudflare Pages SPA (Preact + Vite)
- **`container/`** — headless Node/DuckDB client that plays the browser tab's role in `/session/ws` from a long-running container instead of a browser (see `container/README.md`)
- **`cli/`** — `dshack`, the Terraform-style IaC CLI for warehouse resources (see `cli/README.md`)
- **`python/`** — `datashack`, a Python client that reads tables through the storage proxy into a local DuckDB, without a session (see `python/README.md`; tests: `cd python && uv run pytest`)

The Node packages have separate `node_modules`, `package.json`, and `tsconfig.json`. The worker has no dependency on the frontend, the container package, or the CLI, and vice versa. Biome's `lint` runs from the root and covers the Node packages (`biome check .` traverses `frontend/src/`, `container/src/`, and `cli/src/` too).

## Worker architecture

**Entry point:** `src/index.ts` — Hono app with CORS middleware, `requireAuth` middleware, and two route groups: the OAuth router and authenticated endpoints.

**Auth flow:**
1. `authenticate()` in `src/auth/middleware.ts` checks for `X-Dev-Token` header first (when `ENABLE_DEV_AUTH=true`), then a Bearer token: a `dsk_`-prefixed API token is looked up by hash in D1 (see "API tokens (CI)" below), anything else is validated as a JWT via `src/auth/jwt.ts` (HMAC-HS256). JWT audience is validated against `${issuer}/mcp` — tokens minted for other resources are rejected.
2. `verifyJwt` in `src/auth/jwt.ts` accepts an optional `expectedAud` parameter; when supplied, it rejects tokens where `payload.aud !== expectedAud`.
3. All OAuth endpoints live in `src/auth/oauth.ts` via `oauthRouter`. The flow: `/authorize/:provider` → Google OAuth → `/oauth/callback` → exchange code → issue MCP auth code → redirect to client → client POSTs to `/token` → receives JWT + refresh token.
4. Provider support is Google-only. Passing any other provider to `/authorize/:provider` returns `400 invalid_request`.

**Google Sheets credential OAuth flow:** `GET /connect/google-sheets?name=` (in `src/auth/oauth.ts`) stores OAuth state with `{ userId, credName, flow: 'google-sheets' }` and redirects to Google with Sheets scope + `access_type=offline`. The callback at `/oauth/callback` (shared with the MCP OAuth flow) detects `flow: 'google-sheets'`, stores the refresh token as a `google-sheets` credential in D1, and returns `popupResultHtml` — a self-closing HTML page that calls `window.opener.postMessage({ type: 'gscred-success', credentialName }, JSON.stringify(frontendOrigin))` then `window.close()`. The frontend opens the URL in a popup via `window.open`; a scoped `message` listener on the opener handles the result and refreshes the credentials list. A `setInterval` polls for popup closure to clean up the listener.

**D1 query layer:** `src/db/queries.ts` for user/identity operations, `src/db/oauth.ts` for OAuth table operations, `src/db/settings.ts` for credentials/storage backends, `src/db/load-jobs.ts` for load job CRUD, `src/db/dashboards.ts` for dashboard CRUD and versioning (`insertDashboard`, `getDashboard`, `listDashboards`, `deleteDashboard`, `updateDashboard`, `snapshotDashboard`, `slugify`, `resolveUniqueSlug`). All SQL is in these files — no inline SQL elsewhere.

**User identity model:** Each user is their own tenant (no household concept). `oauth_identities` maps (provider, provider_id) → user. On login, the resolution order is: existing identity → link by verified email → create new user. New user creation is gated by `allowed_emails` — if the verified email is absent or not in that table, the OAuth callback returns 403. Existing users (identity already in DB) are always admitted. Email is nullable on `users` for existing accounts.

**API tokens (CI):** `src/db/api-tokens.ts` + `api_tokens` table (migration 0014). `POST /api/tokens` `{ name, expires_in_days? }` returns a `dsk_`-prefixed secret once; only its SHA-256 hash is stored. `authenticate()` accepts it as `Authorization: Bearer dsk_…` (checked before JWT parsing, independent of `ENABLE_OAUTH`), rejects expired tokens, and throttles `last_used_at` updates to once/minute. `GET /api/tokens` lists, `DELETE /api/tokens/:id` revokes. API tokens cannot mint tokens (403). `AuthContext.method` is `dev | jwt | api-token`. Mintable from three places: the `dshack` CLI (`dshack auth create-token <name>`), the Workbench UI (`frontend/src/TokenView.tsx`, Settings → API Tokens), or directly via the API — all hit the same endpoint. Intended for headless/script clients that can't do an interactive OAuth login (CI, the `dshack` CLI itself, `container/`).

**Token lifetimes:** Access tokens 1 hour (JWT), refresh tokens 30 days (stored as SHA-256 hashes in D1, rotated on every use).

**Key D1 tables:** `users`, `oauth_identities`, `oauth_states`, `oauth_clients`, `oauth_codes`, `oauth_refresh_tokens`, `credentials`, `storage_backends`, `load_jobs`, `allowed_emails`, `dashboards`, `dashboard_snapshots`, `saved_queries`, `api_tokens`. All timestamp columns are Unix milliseconds (`Date.now()`). `oauth_states` has a `credential_name` column (migration 0009) used to pass the credential name through the Google Sheets OAuth popup flow, and a `credential_id` column (migration 0013) used to identify which existing google-sheets credential to update during re-auth. `dashboards` has a nullable `slug` TEXT column (migration 0011) with a `UNIQUE(user_id, slug)` partial index. `dashboard_snapshots` records versioned snapshots of dashboard source and queries with a `snapshot_reason` field (`'update'` or `'delete'`).

**Load jobs:** Cron-triggered ETL jobs. Each job has a `source_type` column (`'http'`, `'google-sheets'` or `'mcp'`) and a `source_config` JSON column. The `scheduled()` handler queries D1 for due jobs and enqueues `{ jobId }` messages to `LOAD_JOB_QUEUE`. The `queue()` consumer fetches the job and branches on `source_type`: `'http'` runs `runHttpLoadJob` from `src/loaders/http.ts` (HTTP fetch → R2/S3 write → catalog commit); `'google-sheets'` runs `runGoogleSheetsLoadJob` from `src/loaders/google-sheets.ts` (token refresh → Sheets API v4 fetch → NDJSON conversion → R2/S3 write → catalog commit, with a 50 MB buffer limit). Updates `last_run_at`/`last_error`/`next_run_at` in D1; retries on failure (up to `max_retries = 3`). `POST /api/load-jobs/:id/trigger` enqueues directly for on-demand runs. The PATCH handler reads the existing job first to preserve `source_type`/`source_config` when those fields are omitted from the request body. A `204 No Content` reply to an unpaginated json/ndjson job loads as no rows. `runHttpLoadJob` also supports cursor-based pagination via an optional `pagination_config` JSON column (`cursor_param`, `cursor_path`, `data_path` fields); multi-page responses are streamed with multipart upload. `date_range_config` supports parameterizing requests by date range; `iso_date` dates are UTC unless `time_zone` (IANA name, `iso_date` only) is set.

A `429` from a source or its token endpoint is waited out (`Retry-After`, else 10/30/60/120 s; `src/loaders/rate-limit.ts`), and a job that still fails on it is requeued 10 minutes later. A job that fails on a `5xx` is retried after 2, 4 and 8 minutes (`retryDelaySeconds`), other failures straight away.

**Per-item jobs** (`src/loaders/each.ts`): an http job with `source_config.each: { id_field?, requests: { name: "/path/{id}" }, batch_size?, interval_minutes? }` uses its own request (with its date range and pagination) to list items, then fetches each item not fetched before and writes `{ id, <name>: reply }` rows (404/204 → null). `load_job_items` (migration 0017) tracks what is fetched. A backlog is worked through by follow-up queue messages (`{ jobId, drain: true }`), one batch per `interval_minutes`, newest first; a batch stops early on a 429 or near a limit reported in `X-RateLimit-*` headers. `load_jobs.drain_at` keeps it to one chain per job. Disabling the job stops it.

**Backfill:** `POST /api/load-jobs/:id/trigger` with `{ "lookback_days": N }` runs an http job once over a longer range. `date_range_config.window_days` splits the range into consecutive requests (APIs that cap a request's range), at most 400, 2 s apart (`WINDOW_PAUSE_MS`), and `pagination_config: { "type": "single", "data_path"? }` keeps just the rows of each reply (`data_path: "$"` keeps the whole reply as one row).

**Token auth for HTTP credentials:** an `http` credential may carry `auth: { url, method?, headers?, form?, token_field? }` (https only). `resolveHttpHeaders` (`src/http-config.ts`) runs that request first and exposes the result (the `token_field` of a JSON reply, or the whole body when it is a bare token, as Garmin's is) to the credential's headers as `{{access_token}}`; templates in `auth` use `variables`. No caching: one token request per run (Garmin's Personal API, whose tokens last 24 h). `auth.rotate_variable` names a variable holding a refresh token the server may replace (Strava): the new one is saved encrypted in `credentials.rotated_state` under the refresh lease, tied to a hash of the configured value, so re-applying an old config keeps the newer token and entering a new one replaces it (migration 0016). `auth.authorize: { url, scope?, params? }` adds a **Connect** button to the credential in the workbench (`src/http-authorize.ts`): `POST /api/credentials/:id/authorize` → popup → the same `/connect/mcp/callback` relay → `POST …/authorize/complete`, which checks the granted scopes, exchanges the code with the refresh form's client fields and saves the refresh token. The provider must allow the worker's `/connect/mcp/callback` as a redirect URI. HTTP load jobs also support offset pagination (`{ type: "offset", offset_param, limit_param, limit, data_path? }`), page-number pagination (`{ type: "page", page_param, limit_param, limit, data_path? }`, stops on an empty page) and `{from}`/`{to}` placeholders in `http_path`, filled from `date_range_config` (`param_from`/`param_to` are then optional).

**MCP load jobs** (`source_type: "mcp"`, `src/loaders/mcp.ts`): calls one tool on a remote MCP server (Streamable HTTP, `src/mcp-client/client.ts`; no model involved) and writes rows as json/ndjson. `source_config` is `{ tool, arguments?, data_path?, pagination?: { cursor_argument, cursor_path } }`; `{from}`/`{to}` in argument strings use `date_range_config`. Rows come from `structuredContent`, else JSON text blocks; prose results fail the job. The credential is either `http` (base URL is the endpoint, static or token headers) or `mcp-oauth`, created by the connect flow: `POST /api/mcp-connect` (discovery, dynamic client registration, PKCE) → popup → `GET /connect/mcp/callback` relays the code to the opener → authenticated `POST /api/mcp-connect/complete`. Access tokens refresh at run time under a D1 lease (`credentials.refresh_lock_until`) so a rotating refresh token is spent once. Tokens are never returned by the credentials API, and `dshack` doesn't pull these credentials; load jobs reference them by name. `list_source_tools` (MCP) and `GET /api/credentials/:id/mcp-tools` list a server's tools. Some servers only register approved clients: Strava's (`https://mcp.strava.com/mcp`) answered `400 Unable to register client` to data-shack's dynamic registration (December 2026), so it can't be connected directly. `wrangler.toml` sets `global_fetch_strictly_public` so sources on the same workers.dev subdomain are reachable.

**Session DO:** `src/session/do.ts` — pairs MCP query requests with an active browser tab. Uses `ctx.acceptWebSocket(server, [userId])` (hibernation API) so the DO sleeps between events. An in-memory `pendingQueries` map (keyed by `queryId`) holds `{ resolve, reject }` closures while awaiting a browser response — safe because active `POST /query` fetch handlers prevent hibernation. On browser connect, dispatches any pending transform jobs via `dispatchPendingJobs` (fetches `GET /jobs/pending` from catalog DO, sends each as `{ type: "transform_job", ... }` over the socket). On socket close, resets any `running` transform jobs back to `pending` via `POST /jobs/reset-pending`. Every `job_claimed` is answered with `job_accepted` (this socket owns the job) or `job_rejected` (another socket already claimed it); clients wait for the answer (10 s timeout, then run anyway for older DOs) and skip rejected jobs instead of running a duplicate. `GET /session/status` returns `{ sessionCount, containerWakeable }` (connected sockets, and whether a query with nothing connected would wake a container for this user); `POST /api/query` `{ sql, timeout_seconds? }` (behind `requireAuth`) relays SQL to the session DO's `/query` exactly like the MCP `run_query` tool (waking the owner's container if nothing is connected) and returns `{ columns, rows }` or a JSON error (`400` no sql, `503 no_session`); `POST /dispatch-jobs` can be called by the Worker to push freshly triggered jobs. The DO doesn't distinguish client types — `container/` provides a headless Node/DuckDB client that connects to `/session/ws` the same way a browser tab does, for a query/transform-job "session" that isn't tied to anyone having the app open.

**Container lifecycle (wake-on-query):** `SessionDO` can also own a `container/` instance directly via the Durable Object Container API (`ctx.container` on `DurableObjectState` — `undefined` unless a `[[containers]]` block is enabled — it is for staging (`[[env.staging.containers]]`, deployed by `deploy.yml` with `CONTAINER_OWNER_USER_ID` from the staging GitHub environment's variables) and commented out for production and root; confirmed `undefined` under this project's test suite too, so this is fully inert by default). Waking is a single-owner, self-hosted feature: `ensureContainerStarted` (and the `/warm` and `no_session` paths) only act when `userId` equals the `CONTAINER_OWNER_USER_ID` var (`isContainerOwner` in `src/session/container-owner.ts`); for every other user the binding is ignored, and when the var is unset nobody's container is woken. `POST /query` and `POST /dispatch-jobs` prefer any already-live socket (browser or container); only when none exists do they call `ensureContainerStarted()`, which calls `container.start()` (passing a self-provisioned `dsk_` API token named `container (auto)`, stored in the DO's own durable storage and re-minted if revoked — checked via `apiTokenExists`) and waits (`waitForLiveSocket`, 45s) for the container's own WS to register on `/session/ws` — the same path a browser tab uses, so no new client-side protocol was needed. `POST /session/warm` (and the `warm_session` MCP tool) triggers the same wake fire-and-forget, for pre-warming ahead of a real query. After starting, `setInactivityTimeout(10 min)` (the platform's own mechanism) lets the container stop itself when idle, re-armed from the constructor if a DO restart happens while it's still running. The platform timer alone did not stop the staging container (it ran continuously, ~$22/month), so `container/` also exits by itself: the DO passes `IDLE_EXIT_MS` (same 10 min) and `container/src/idleMonitor.ts` calls `process.exit(0)` once no query/transform job is running and no message has arrived from the Session DO for that long (WS keepalive pings and the health probe don't count). `IDLE_EXIT_MS` defaults to 0 (disabled), so VPS/docker-compose deployments stay always-on. The exit is picked up by `monitor()` → `onContainerExit`, which re-wakes only if jobs are pending. Tested in `test/idle-monitor.test.ts` (clock-injected unit tests; the process-exit wiring itself is not integration-tested). **Query timeout and cancel:** the DO waits 30 s for a query result by default; callers can ask for longer with `timeout_seconds` (`POST /api/query` body, MCP `run_query` argument), clamped to 1 s–600 s by `resolveQueryTimeoutMs`. When the wait expires the DO sends `{type:"cancel", queryId}` to the socket; `container/` interrupts that DuckDB connection (`DuckDBEngine.cancel`) and sends nothing back, so an abandoned query stops using CPU. The browser client ignores `cancel`. **View registration in the container** (`container/src/catalog/viewQueue.ts`, tested in `test/view-queue.test.ts`): creating a view reads its file's schema over the network (~1 s each), so on connect the catalog's views are created 8 at a time, and a query waits only for the tables it names, which jump the queue (`getCatalogReady(sql)`). Queries naming no known table, and transform jobs, wait for every view. **Observability** (`src/session/telemetry.ts`, tested in `test/telemetry.test.ts`): the DO logs one JSON line per query — `event: "session.query"` with `source` (`mcp:run_query` / `api:query`, passed in the `/query` body by the Worker), `authMethod`, `durationMs`, `rows`/`error`, `wokeContainer`, and a 200-char `sqlPreview` + `sqlHash` (full SQL is never logged). Before a self-exit the container sends `{type:"goodbye", reason, lastActivityKind, lastActivityAgoMs, work, messages}` (from `IdleMonitor.snapshot()`); the DO logs `session.goodbye`, stores it, and `onContainerExit` emits `session.container_exit` with `exitedBy: container|external` — no recent goodbye means the platform stopped it or it crashed. The human-readable `container exited for userId=… after Ns` line is kept. See `container/deploy/README.md`'s "Cloudflare Containers — wake-on-query" section for cost/setup and what's unverified against real infra (this sandbox has neither Docker nor a real Cloudflare account; the `[[containers]]` config was validated with `wrangler deploy --dry-run`, which parses it correctly and fails only on the expected missing-Docker error).

**MCP server:** `src/mcp/server.ts` — Streamable HTTP transport (MCP 2025-03-26 spec), mounted at `/mcp` on the main Hono app behind `requireAuth`. Twenty-four tools. Core: `get_warehouse_schema` (fetches tables + snapshots from catalog DO; includes a direct-access indicator per table — no browser session required), `list_data_sources` (lists HTTP credentials with their base URLs — no browser session required), `run_query` and `read_data` (both route through the session DO's `/query` endpoint; `read_data` additionally supports `r2://`, `r2-s3compat://`, and `catalog://tableName` URIs for direct streaming without a browser session). Dashboards: `submit_dashboard` (validates and persists a React + Recharts artifact with bound SQL queries to D1; accepts optional `slug` — no browser session required), `list_dashboards` (returns id, slug, title, created_at for all dashboards), `get_dashboard` (retrieves full dashboard detail by id or slug), and `update_dashboard` (updates title/artifact/queries/slug; auto-snapshots the previous version before patching — no browser session required for any of the three). Load jobs: `list_load_jobs`, `create_load_job` (resolves `credential`/`storage_backend` args by name or id via `getCredentialByNameOrId`/`getStorageBackendByNameOrId`, reusing `insertLoadJob`), `update_load_job` (fetches the existing job and merges only the fields present in the call — a true partial patch, unlike the REST `PATCH` handler's implicit full-replace-with-defaults), `delete_load_job`, `set_load_job_enabled` (backed by a new `setLoadJobEnabled` D1 helper in `src/db/load-jobs.ts`; the `enabled` column existed in the schema but had no way to be toggled before this), and `trigger_load_job` — none require a browser session, since load jobs always run server-side. Transform jobs and triggers: `list_transform_jobs`, `create_transform_job`, `update_transform_job`, `delete_transform_job`, `trigger_transform_job`, `list_triggers`, `create_trigger`, `delete_trigger` — these relay to the catalog DO's `/jobs` and `/triggers` endpoints (same validation as the REST routes); only *running* a transform job needs an active browser tab, defining and scheduling it does not. `warm_session` (no browser session required) calls the session DO's `POST /warm` to pre-warm a container ahead of a real query — see "Container lifecycle" above.

**Catalog DO WebSocket and batch snapshot endpoint:** `GET /catalog/ws` (Worker, no `requireAuth` — auth via `Sec-WebSocket-Protocol` token) authenticates and forwards the upgrade to the catalog DO's `handleWebSocketUpgrade`, which registers tabs using `ctx.acceptWebSocket` (hibernation API). `POST /commit` broadcasts `{ type: "commit", table, snapshotId, uri, storage_backend, access_mode, format }` to all connected sockets via `ctx.getWebSockets()` after the transaction. `GET /catalog/snapshots-all` (Worker, behind `requireAuth`) returns every snapshot of every live table (full history, oldest first) and the commit broadcast carries `createdAt`. `GET /catalog/snapshots-latest` (Worker, behind `requireAuth`) proxies to the DO's `getSnapshotsLatest`, which runs a single LEFT JOIN to return all tables with their latest snapshot in one request — used by `registerCatalogViews` instead of N+1 fetches.

**Transform jobs and triggers:** Managed entirely inside the catalog DO's SQLite. `transform_jobs` tracks `id, name, sql, output_table, output_uri, output_backend, format, status, requires_browser, last_completed_at`. `triggers` maps a set of watched tables to a job: `watches` is a JSON array string (e.g. `'["transactions","budget"]'`), `policy` is `'any'` (default — fires on any matching commit) or `'all'` (fires only when every watched table has a snapshot newer than `last_completed_at`). Status lifecycle: `idle → pending → running → done/failed`. On every `POST /commit`, the catalog DO queries `'any'` triggers via `json_each()` membership and `'all'` triggers by counting watched tables with no newer snapshot; qualifying jobs move to `pending`, and their IDs are returned in `{ triggeredJobIds }`. A qualifying job that is already `pending` is reported too (so a stranded job is re-dispatched and the container re-woken on the next commit). The Worker's `scheduled()` handler also sweeps every 5 minutes (`sweepStalePendingJobs` in `src/catalog/commit.ts`): for `CONTAINER_OWNER_USER_ID` it re-dispatches jobs pending for over 5 minutes. `completeJob` records `last_completed_at` for freshness tracking. The Worker's commit relay picks up `triggeredJobIds` in a `waitUntil` and calls `POST /dispatch-jobs` on the session DO. Worker REST API: `GET/POST/DELETE /api/transform-jobs`, `GET/POST/DELETE /api/triggers`. Browser execution lives in `frontend/src/sessionWs.ts`: receives `transform_job`, awaits `getCatalogReady()` (so the job sees freshly committed snapshots), sends `job_claimed`, acquires proxy credentials for the output backend, runs the COPY TO SQL in DuckDB, then sends `job_complete` or `job_error`. The Session DO receives `job_complete`, looks up the job spec to get the output URI, commits it to the catalog DO, and marks the job `done`.

**S3-compatible storage proxy:** All storage routes live in `src/storage/router.ts` (a Hono sub-router mounted at `/api/storage` in `src/index.ts`). `POST /api/storage/proxy-credentials` (behind `requireAuth`) vends a short-lived `{ accessKeyId, secret, endpoint, region, bucket }` credential stored in `PROXY_CREDS_KV` with TTL. `GET|HEAD|PUT|OPTIONS /api/storage/s3proxy/:bucket/*key` (no `requireAuth` — the `accessKeyId` from the AWS4 `Authorization` header is the auth) forwards to the real backend: R2 binding for `r2-bound`, re-signed upstream S3 request for `r2-s3compat`, or Google Sheets API for `google-sheets` backends. For `google-sheets`: GET refreshes the OAuth token, fetches from the Sheets API v4 values endpoint, and returns rows as a JSON array (so DuckDB can use `read_json`); the sheet tab is determined by stripping the extension from the S3 key. PUT accepts JSON array or NDJSON, converts to `string[][]`, and writes via the Sheets values API; the response always includes `ETag: "gsheets"` so DuckDB's S3 client doesn't throw. A `GET` with `?list-type=2` triggers `R2.list()` and returns S3 `ListBucketResult` XML (R2 backends only). All responses carry CORS headers. The frontend (`frontend/src/storage.ts`) calls `acquireProxyCred()` and `buildS3Secret()` to configure DuckDB's httpfs via `CREATE OR REPLACE SECRET`.

**URI scheme:** `r2://backendName/key` is the universal URI for both backend types. `r2-s3compat://id/key` still works for backwards compatibility. The Worker resolves the bucket segment (backend name or ID) to a storage backend via `getStorageBackendByNameOrId` in `src/db/settings.ts` (name lookup first, ID fallback). Special names `r2-bound` and `data-shack` map to the Worker's R2 binding directly. The `bucket` field returned in proxy credentials is the backend name (not ID), so DuckDB can scope multiple `CREATE SECRET` entries when a query touches several backends. A `UNIQUE(user_id, name)` constraint (migration 0006) ensures name-based resolution is unambiguous. Keys from DuckDB are `decodeURIComponent`-decoded before R2/upstream dispatch to handle percent-encoded characters in Hive partition paths (e.g. `created_date%3D2026-05-21` → `created_date=2026-05-21`).

**Storage backend edit:** `GET /api/storage-backends/:id` returns the decrypted config for pre-filling an edit form. `PATCH /api/storage-backends/:id` updates `name` and/or `config` with the same validation as `POST` (reserved name check, length, no `/`, UNIQUE → 409). `updateStorageBackend()` in `src/db/settings.ts` builds the dynamic `UPDATE` statement. The `EditBackendDialog` in `SettingsPanel.tsx` fetches config on open and PATCHes on save.

**Shared storage helpers:** `src/storage/catalog-fetch.ts` — `resolveTableSnapshot` (catalog table name → latest `SnapshotInfo` via catalog DO), `fetchStorageUri` (streams raw bytes from `r2://` or `r2-s3compat://` URIs, handling both R2 bound and named backends), `inferSnapshotFormat`, `isProxyReadableFormat`, `isProxyReadableUri`. Used by both `src/index.ts` (the `GET /api/table-data/:tableName` proxy endpoint) and `src/mcp/server.ts` to avoid duplicated storage resolution logic. `GET /api/table-data/:tableName` (behind `requireAuth`) resolves a catalog table to its latest snapshot, validates format is JSON/NDJSON, and streams raw bytes from storage — no DuckDB required. Errors are always JSON; success carries `Content-Type: application/json` or `application/x-ndjson`.

**Saved queries:** `src/db/saved-queries.ts` — `insertSavedQuery`, `listSavedQueries`, `deleteSavedQuery`. Worker routes: `GET /api/saved-queries` (list), `POST /api/saved-queries` (create with `{ name, sql }`), `DELETE /api/saved-queries/:id`. Queries are stored in D1 `saved_queries` table (migration 0012) and exposed in the workbench IDE sidebar.

## Frontend architecture

Single-file auth client in `frontend/src/auth.ts` — handles DCR (Dynamic Client Registration), PKCE code verifier generation, token exchange, auto-refresh (5-minute buffer), and token storage in `localStorage`. PKCE verifier and state are stored in short-lived HTTP cookies (`max-age=600s`) rather than `sessionStorage`, so the OAuth round-trip survives the Android PWA context switch (standalone PWA → Chrome Custom Tab for `/callback`). On HTTPS, cookies use the `__Host-` prefix (`__Host-oauth_pkce_v` and `__Host-oauth_pkce_s`) to enforce `Secure + path=/ + host-only` scope. On `http://localhost` the prefix is omitted since `__Host-` requires HTTPS.

`frontend/src/App.tsx` routes `/workbench` to `<WorkbenchShell />` (fully self-contained IDE); all other paths render `<LegacyApp />` (the existing tab-based UI). `<LegacyApp />` is an auth state machine: `null` (loading) → `false` (login screen) → `true` (authenticated). On load it either handles the `/callback` route (token exchange) or checks for an existing access token. After authentication it calls `GET /me` to resolve `userId`. Catalog state (`catalogTables`, `catalogLoading`, `catalogError`, `catalogFailed`, `dbReady`, `dbError`) is lifted here and persists across tab switches. A `catalogReadyRef` tracks a chained promise for all in-flight view refreshes; `getCatalogReady()` returns it so transform jobs can await catalog freshness. An amber `hasNewData` dot in the navbar flashes for 3 s on each catalog commit. URL routing is provided by preact-iso (`LocationProvider` wraps the app in `frontend/src/main.tsx`; `useLocation()` drives tab navigation — `activeTab` is derived from the URL path, not state). A DuckDB session toggle (`sessionEnabled`) defaults to off on coarse-pointer/mobile devices and is persisted in `localStorage` under `"duckdb-session-enabled"`. Three split effects manage initialization: Effect A = catalog WebSocket (always active when authed), Effect B = catalog metadata (switches between `runCatalogInit` with DuckDB and lightweight `fetchCatalogMetadata` without), Effect C = DuckDB init + session WebSocket (only when `sessionEnabled`). A `setDashboardCommitListener` stable callback forwards catalog commit events to the active dashboard panel. `isStandalone` (module-level constant, not reactive state) detects `display-mode: standalone` or iOS `navigator.standalone`; `hideNavbar` is derived as `isStandalone && /^\/dashboards\/.+/.test(path)` so the navbar is hidden when opened as a home screen shortcut on a specific dashboard.

`VITE_DEV_TOKEN` in the frontend environment skips OAuth entirely — the token is sent as `X-Dev-Token` on every request.

`frontend/src/catalogWs.ts` — `connectCatalogWs()` opens a WebSocket to `GET /catalog/ws` after auth. On each `commit` message, creates a `refreshSingleView` promise, chains it with `Promise.all` onto the accumulated refresh promise, then calls `onCommit(event, accumulatedPromise)`. Reconnects on close with 5 s backoff; eager-reconnects on tab visibility restore; removes the `visibilitychange` listener in `close()`.

`frontend/src/sessionWs.ts` — connects to the session DO WebSocket (`GET /session/ws`) after auth. Config includes `getCatalogReady`; `socket.onmessage` awaits it before processing any message. Handles three inbound message types: `query` (runs SQL in DuckDB, streams row batches back), `transform_job` (awaits catalog ready, sends `job_claimed`, acquires proxy credentials, runs COPY TO SQL, sends `job_complete` or `job_error` — no longer calls `registerCatalogViews`), `job_status` (server broadcast of running/done/failed — updates UI across all connected tabs and machines). The Session DO receives `job_complete`, looks up the job spec, commits the output URI to the catalog DO, and marks the job `done`. Status indicators surface in WorkbenchShell.tsx. When the local DuckDB toggle is off, `WorkbenchShell`'s `execute()` sends the SQL to `POST /api/query` instead (log source is tagged `· remote`; SQL is sent as-is, so `r2://` secrets are the remote session's concern), and polls `GET /session/status` every 20 s (and on tab focus) to fill `ctx.session.remoteSessions` / `remoteWakeable` / `canRun`; run buttons, the console and the status bar key off `canRun` instead of the toggle. Views that read through the local DuckDB (table previews) still need the toggle.

`frontend/src/catalogViews.ts` — `registerCatalogViews` uses `GET /catalog/snapshots-latest` (single request, LEFT JOIN) instead of N+1 fetches; batch-resolves `http-ds://` URIs via a single `POST /api/storage/resolve` before creating views; `refreshSingleView` re-creates a single view for incoming commit events; shared private `registerView` with `preResolvedUrl?` param avoids per-table round-trips. Tables that fail are reported without blocking the others. Also exports `fetchCatalogMetadata` — a lightweight function that calls `GET /catalog/snapshots-latest` without initialising DuckDB, used when `sessionEnabled` is false.

`frontend/src/DashboardsPanel.tsx` — list and viewer for persisted dashboards. List view shows all dashboards with Open/Delete actions. Viewer derives the active dashboard ID from the URL (`/dashboards/dash_xxx` or `/dashboards/my-slug`) via `useLocation()`, fetches the detail from `GET /api/dashboards/:id`, and runs bound queries. When `sessionEnabled`, queries run in DuckDB (awaiting `getCatalogReady()` first); otherwise they use `runProxyQuery` which fetches `GET /api/table-data/:tableName` and parses raw JSON/NDJSON client-side (`parseJsonColumnar` handles both `[{...}]` arrays and NDJSON). Renders artifact in a `sandbox="allow-scripts"` iframe using `srcdoc` (React 18 + Babel standalone + Recharts, pinned versions); the iframe's boilerplate `<style>` sets `body { margin:0; padding:0 }`. Re-runs queries automatically on catalog commit via `setCatalogCommitListener`. Navigation uses `route()` from `useLocation()`. Accepts `isStandalone` prop: when true and viewing a specific dashboard, the back-button/title header is hidden so the iframe fills the entire viewport.

`frontend/src/QueryPanel.tsx` — receives catalog and DuckDB state as props from App; no longer manages its own DuckDB singleton or catalog fetch; state persists across tab switches.

**Workbench IDE** (`/workbench` route — `frontend/src/WorkbenchShell.tsx`): a VS Code-style IDE shell. Manages auth (same DCR/PKCE flow as the legacy app), catalog WebSocket, session WebSocket, tab state, and all workbench data. Activity rail with Explorer/Settings toggle; resizable sidebar; tab strip with close buttons; resizable bottom console dock; status bar.

- `frontend/src/Explorer.tsx` — `Explorer` component shows Catalog, Transforms, Saved Queries, Load Jobs, Dashboards tree groups; exported `SettingsTree` shows Credentials and Storage Backends (both defaultOpen). `TreeGroup`, `TableNode`, `SimpleNode` internal components with chevron expand animation.
- `frontend/src/TabViews.tsx` — `TabContent` router dispatches to per-kind view components. Includes `SqlView` (SQL editor + result grid + run/save toolbar), `TableView`, `CommitView`, `GenericView`.
- `frontend/src/TransformView.tsx` — full transform editor: name/output-table toolbar, SQL editor + result grid, status strip, save (`POST /api/transform-jobs`) and dry-run actions.
- `frontend/src/DashboardEditView.tsx` — dashboard create/edit view: title + slug inputs, per-query SQL editors, JS artifact editor (`JsEditor`), sandboxed preview iframe, save (`POST/PATCH /api/dashboards/:id`), and delete with two-step confirm.
- `frontend/src/CredView.tsx`, `frontend/src/BackendView.tsx`, `frontend/src/JobView.tsx` — detail/edit views for credentials, storage backends, and load jobs respectively.
- `frontend/src/TokenView.tsx` — singleton "API Tokens" view (one shared tab, key `"tokens"`, regardless of which token row opened it): create form (name + expiry preset), a one-time reveal-and-copy panel for a freshly created token, and a list of existing tokens with revoke.
- `frontend/src/CommandPalette.tsx` — `⌘K` command palette: fuzzy-search across tables, transforms, saved queries, jobs, dashboards, credentials, backends, and commands.
- `frontend/src/ConsoleDock.tsx` — bottom dock with Console tab (DuckDB REPL with arrow-key history) and History tab (click to re-open as SQL tab).
- `frontend/src/SqlEditor.tsx` — CodeMirror 6 SQL editor with catalog-seeded autocomplete via `Compartment`; exposes `SqlEditorHandle` ref for `getDoc()`/`setDoc()`/`focus()`.
- `frontend/src/JsEditor.tsx` — CodeMirror 6 JS editor (for dashboard artifact source); same handle pattern.
- `frontend/src/ResultGrid.tsx` — virtualized result table with column headers and row count badge.
- `frontend/src/wb-api.ts` — shared `WORKER_BASE` constant and `authHeaders()` helper used by all workbench tab views.
- `frontend/src/wbIcons.tsx` — lucide-preact icon wrappers with `strokeWidth=1.6` baked in; single source for all workbench icons.
- `frontend/src/workbench-types.ts` — `WbTab`, `WbCtx`, `WbData`, `WbTransform`, `WbJob`, `WbDashboard`, `WbCredential`, `WbBackend`, `WbTransform`, `QueryResult`, `LogEntry`, `HistoryEntry`, `SavedQuery`.
- `frontend/src/resolveQuery.ts` — `resolveStorageUris()` scans SQL for `r2://` and `http-ds://` URIs and prepends `CREATE OR REPLACE SECRET` preamble statements before execution.
- `frontend/src/catalogSnapshots.ts` + `snapshotRows.ts` — exposes the catalog's **full snapshot history** to any SQL run in the browser as a plain DuckDB table `catalog_snapshots(table_name, snapshot_id, uri, url, backend, format, created_at TIMESTAMP)`. `url` is directly readable (`s3://backend/key`); it is NULL for `http-ds://` and for snapshots on a backend that no longer exists (checked against `GET /api/storage-backends` at load time), so SQL should filter `WHERE url IS NOT NULL`. Loaded from `GET /catalog/snapshots-all` inside `registerCatalogViews` (best effort) and kept current by `refreshSingleView` (one row per commit event, using the broadcast's `createdAt`). `resolveStorageUris` adds S3 secrets for every backend seen in the table whenever the SQL mentions `catalog_snapshots`. No SQL syntax is added: transforms pick files with plain DuckDB — `SET VARIABLE files = (SELECT list(url) FROM catalog_snapshots WHERE ...)` then `read_json(getvariable('files'), filename = true)` (file lists must be bind-time constants; `read_*` rejects empty/NULL lists). Transform SQL is multi-statement (`runQuery` returns the last result; temp tables and variables live for that one call). See data-shack-config `transforms/transactions-history.sql` for the incremental-merge pattern (watermark in the output, stub parquet for the first run). Verified in duckdb-wasm v1.4.3 under Chromium; `snapshotRows.ts` is unit-tested in `test/snapshot-rows.test.ts`, the DuckDB I/O half is not.
- `frontend/src/cmTheme.ts` — CodeMirror editor theme matching the workbench dark/light palette.
- `frontend/src/dashboardUtils.ts` — `buildIframeHtml()` assembles the sandboxed iframe `srcdoc` (React 18 + Babel + Recharts boilerplate with the user artifact injected).

**Cloudflare Pages Functions** (`frontend/functions/`): file-based serverless handlers deployed alongside the Pages SPA. `frontend/wrangler.toml` (`name = "data-shack"`, `pages_build_output_dir = "dist"`) is required for `wrangler pages deploy` (run from `frontend/`) to discover `frontend/functions/` automatically.

- `frontend/functions/dashboards/[slug]/index.ts` — intercepts all `/dashboards/:slug` requests; fetches the root `index.html` from `ASSETS` (fetching `/` not `/index.html` to avoid an internal Pages redirect), replaces the `<title>` with a slug-derived title (UUID slugs get "Dashboard", real slugs get title-cased), and rewrites the manifest `href` to point to the per-slug manifest endpoint.
- `frontend/functions/dashboards/[slug]/manifest.webmanifest.ts` — returns a per-dashboard Web App Manifest with `name`/`short_name` set to the slug-derived title and `start_url: /dashboards/:slug`. `scope: "/"` is kept so auth and storage are shared with the main PWA context (dashboard shortcuts and the main app operate in one PWA scope).

**PWA assets** (`frontend/public/`): `manifest.webmanifest` (main app manifest with `start_url: /`), `icon-192.png` and `icon-512.png` (solid #1d4ed8 blue squares). `frontend/index.html` links the manifest and sets `<meta name="theme-color">`. Together these enable "Add to Home Screen" for the main app and per-dashboard shortcuts on Android/iOS.

## dshack CLI in Claude Code on the web

In the "Data shack" cloud environment the `dshack` CLI (`cli/`) is pre-built and linked by the environment's setup script, and is already authenticated against **staging** (`https://data-shack-staging.grocery-store.workers.dev`). Just run `dshack plan` / `dshack apply` from a workspace directory — no login needed.

- `DS_WORKER_URL` and `DS_TOKEN` are set as environment variables. `DS_TOKEN` is a real `dsk_` API token (not a proxy placeholder), so it also works where the proxy can't help — notably the WebSocket handshake, which carries the token in `Sec-WebSocket-Protocol`, not the `Authorization` header (e.g. `container/` with `AUTH_MODE=token API_TOKEN=$DS_TOKEN`). Never print the value; to check it, show only its prefix (`${DS_TOKEN:0:4}` should be `dsk_`).
- Check with `dshack auth status` (shows the worker URL) or `curl -H "Authorization: Bearer $DS_TOKEN" $DS_WORKER_URL/me` (should return a `userId`).
- If `dshack` is not found, the setup script didn't run (branch has no `cli/`, or session predates it): `cd cli && npm ci && npm run build && npm link`.
- If requests return 401, the token was revoked/expired — ask the user to create a new one (`dshack auth create-token <name>`) and update the network secret. Production is not configured; don't point the CLI at it without asking.
- Resource secrets referenced in YAML (`$ENV:NAME`) are resolved inside the container, so they need real environment variables — the network secret doesn't cover them.

## Local development

**Worker:**

```bash
# Required .dev.vars (gitignored):
# GOOGLE_CLIENT_ID=<local Google OAuth app>
# GOOGLE_CLIENT_SECRET=<local Google OAuth app>
# JWT_SECRET=<any 32+ char string>
# ALLOWED_ORIGIN=http://localhost:5173
# ENABLE_DEV_AUTH=true
# DEV_TOKEN=some-local-secret
# DEV_USER_ID=usr_local

npm run dev          # Worker on http://localhost:8787
npm run migrate:local  # Apply migrations to local D1
```

**Frontend:**

```bash
# Required frontend/.env.local (gitignored):
# VITE_WORKER_URL=http://localhost:8787
# VITE_DEV_TOKEN=some-local-secret   # optional, skips OAuth
# VITE_DUCKDB_LOG_LEVEL=DEBUG        # optional: DEBUG|INFO|WARNING|ERROR (default: INFO in dev, WARNING in prod)

cd frontend && npm run dev  # SPA on http://localhost:5173
```

## Testing

Tests run in the real Workers runtime via `@cloudflare/vitest-pool-workers` with Miniflare. The `test/setup.ts` runs `applyD1Migrations` once per test file. All bindings (including D1) are in-memory — no Cloudflare account needed.

Run a single test by name:

```bash
npm test -- --reporter=verbose -t "test name substring"
```

## Adding new routes

1. Add the handler to `src/index.ts` behind `requireAuth` for protected routes.
2. Add any D1 queries to a file in `src/db/` (e.g. `src/db/settings.ts` for credentials/backends, `src/db/load-jobs.ts` for load jobs).
3. Add the `Env` binding in `src/types.ts` if a new binding is needed.
4. Add corresponding tests in a new `test/*.test.ts` file — use the `SELF` export from `cloudflare:test` to make real HTTP requests against the worker.

**Worker export shape:** `src/index.ts` exports `{ fetch, scheduled, queue }`. The `scheduled()` handler runs the cron dispatcher; `queue()` is the Cloudflare Queues consumer for `LOAD_JOB_QUEUE`.

## Migrations

```bash
npm run migration:new -- <migration-name>   # creates a new numbered file in migrations/
npm run migrate:local                        # applies to local D1
wrangler d1 migrations apply data-shack-db  # applies to production D1
```

The `TEST_MIGRATIONS` binding in `vitest.config.ts` is populated from the `migrations/` directory at test startup — new migration files are picked up automatically.

**Test files:**
- `test/oauth.test.ts` — OAuth flow, auth middleware
- `test/http-datasource.test.ts` — `http` credential type and `http-ds://` proxy
- `test/storage.test.ts` — Credentials and storage backends CRUD
- `test/proxy.test.ts` — S3 proxy: credential vending, GET/HEAD/PUT/LIST/OPTIONS, path enforcement, CORS, ETags
- `test/proxy-s3client.test.ts` — Functional S3 client tests using `aws4fetch` against Miniflare; exercises the full Sig V4 → proxy → R2 round-trip
- `test/catalog.test.ts` — Catalog DO: tables, snapshots, commits, transform jobs, triggers, `snapshots-latest` batch endpoint, WebSocket broadcast on commit
- `test/session.test.ts` — Session DO: WebSocket upgrade, status endpoint, MCP query relay, transform job dispatch
- `test/load-jobs.test.ts` — Load jobs CRUD, trigger endpoint, scheduler/consumer helpers
- `test/mcp-source.test.ts` — token auth, offset pagination, date placeholders, MCP load jobs, MCP OAuth connect and refresh
- `test/date-range.test.ts` — `date_range_config.time_zone` (NZST, NZDT, clock changes) and queue retry delays
- `test/loader.test.ts` — `runHttpLoadJob` and `runGoogleSheetsLoadJob` unit tests (mocked fetch, both backend types, missing env vars, Sheets API errors)
- `test/dashboard.test.ts` — dashboard CRUD via MCP submit_dashboard/list_dashboards/get_dashboard/update_dashboard tools and REST API; slug auto-generation and lookup; dashboard versioning (snapshot on update/delete); validation (50 KB limit, missing fields, invalid queries array); user isolation in list/get; PATCH /api/dashboards/:id; GET /api/table-data/:tableName (auth, 404 for unknown table, 400 for parquet format, success path with R2 JSON streaming)
- `test/mcp-jobs.test.ts` — load job and transform job MCP tools: create/list/update/set_load_job_enabled/trigger/delete round-trips; credential/storage-backend name-or-id resolution and not-found errors; create/list/update/trigger/delete round-trips for transform jobs; create/list/delete for triggers; partial-update validation (at least one field required)


<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:970c3bf2 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   bd dolt push
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
