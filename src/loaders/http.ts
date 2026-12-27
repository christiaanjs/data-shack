import type { LoadJob } from "../db/load-jobs.ts";
import { getCredentialConfig } from "../db/settings.ts";
import { decryptHttpConfig, resolveHttpHeaders } from "../http-config.ts";
import { r2BoundKey, signS3Request } from "../storage/resolve.ts";
import type { Env } from "../types.ts";
import {
  type PaginationConfig,
  dateWindows,
  fillDatePlaceholders,
  validateDateRangeConfig,
  validatePaginationConfig,
} from "./config-types.ts";
import { type EachConfig, runEachLoad, validateEachConfig } from "./each.ts";
import { fetchRetrying429 } from "./rate-limit.ts";
import {
  type LoadResult,
  commitLoad,
  decryptS3Config,
  destinationPath,
  loadBackend,
  writePages,
} from "./write.ts";

export function getAtPath(obj: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce(
      (acc, key) =>
        acc !== null && acc !== undefined && typeof acc === "object"
          ? (acc as Record<string, unknown>)[key]
          : undefined,
      obj,
    );
}

async function toFixedLengthBody(response: Response): Promise<ReadableStream | ArrayBuffer> {
  const len = response.headers.get("Content-Length");
  if (len && response.body) {
    const fixed = new FixedLengthStream(Number(len));
    response.body.pipeTo(fixed.writable);
    return fixed.readable;
  }
  return response.arrayBuffer();
}

// ── Main loader ───────────────────────────────────────────────────────────────

export function maxPages(env: Env): number {
  const raw = Number.parseInt(env.MAX_PAGINATION_PAGES ?? "45", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 45;
}

const MAX_WINDOWS = 400;

export async function runHttpLoadJob(
  job: LoadJob,
  env: Env,
  overrides: { lookbackDays?: number; drain?: boolean } = {},
): Promise<LoadResult> {
  // 1. Fetch and decrypt HTTP credential
  const credRow = await getCredentialConfig(env.DB, job.credential_id, job.user_id);
  if (!credRow || credRow.type !== "http") {
    throw new Error(`HTTP credential not found: ${job.credential_id}`);
  }
  const httpConfig = await decryptHttpConfig(credRow.encrypted_config, env.JWT_SECRET);
  if (!httpConfig) {
    throw new Error(`Invalid HTTP config for credential: ${job.credential_id}`);
  }

  // 2. Parse job config. A backfill asks for a longer lookback than the job's own.
  const storedRange = parseJobConfig(job, "date_range_config", validateDateRangeConfig);
  const dateRangeCfg =
    storedRange && overrides.lookbackDays !== undefined
      ? { ...storedRange, lookback_days: overrides.lookbackDays }
      : storedRange;
  const paginationCfg = parseJobConfig(job, "pagination_config", validatePaginationConfig);
  const windows = dateRangeCfg ? dateWindows(dateRangeCfg) : [null];
  if (windows.length > MAX_WINDOWS) {
    throw new Error(`Date range needs ${windows.length} requests; the limit is ${MAX_WINDOWS}`);
  }

  // 3. Build a URL per window: {from}/{to} placeholders and/or date query params
  const urls = windows.map((range) => {
    const rawPath = range ? fillDatePlaceholders(job.http_path, range) : job.http_path;
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const url = new URL(httpConfig.baseUrl.replace(/\/$/, "") + path);
    if (range && dateRangeCfg?.param_from && dateRangeCfg.param_to) {
      url.searchParams.set(dateRangeCfg.param_from, range.from);
      url.searchParams.set(dateRangeCfg.param_to, range.to);
    }
    return url;
  });

  // 4. Resolve header templates (fetching an access token if the credential needs one)
  const headers = await resolveHttpHeaders(httpConfig, {
    env,
    userId: job.user_id,
    credentialId: job.credential_id,
  });

  // Per-item jobs list with the same request, then fetch each item (see each.ts).
  const each = parseEachConfig(job);
  if (each) {
    const list = overrides.drain
      ? null
      : listPages(urls, job, env, headers, paginationCfg ?? { type: "single" });
    return runEachLoad(job, env, each, { baseUrl: httpConfig.baseUrl, headers, list });
  }

  // 5. Execute. Rows are extracted when paginating or windowing; otherwise one raw response.
  let uri: string;
  if (paginationCfg || dateRangeCfg?.window_days) {
    if (job.format !== "json" && job.format !== "ndjson") {
      throw new Error("Pagination and date windows need format json or ndjson");
    }
    const cfg = paginationCfg ?? { type: "single" as const };
    const pages = listPages(urls, job, env, headers, cfg);
    uri = await writePages(job, env, pages);
  } else {
    let upstream = await fetchRetrying429(urls[0]!.toString(), {
      method: job.http_method,
      headers,
    });
    // 204 means "nothing for this period" (Garmin): load it as no rows.
    if (upstream.status === 204 && (job.format === "json" || job.format === "ndjson")) {
      upstream = new Response(job.format === "json" ? "[]" : "");
    }
    if (!upstream.ok) {
      throw new Error(`Upstream HTTP error: ${upstream.status} ${upstream.statusText}`);
    }
    if (!upstream.body) {
      throw new Error("Upstream response has no body");
    }
    uri = await writeResponse(job, env, upstream);
  }

  return commitLoad(job, env, uri);
}

function parseEachConfig(job: LoadJob): EachConfig | null {
  const each = JSON.parse(job.source_config ?? "null")?.each;
  if (each === undefined) return null;
  const cfg = validateEachConfig(each);
  if (!cfg) throw new Error(`Invalid source_config.each for job: ${job.id}`);
  return cfg;
}

// Every window's pages, one request after another. A backfill is many requests in a
// row; spacing them keeps under the source's rate limit.
async function* listPages(
  urls: URL[],
  job: LoadJob,
  env: Env,
  headers: Record<string, string>,
  cfg: PaginationConfig,
): AsyncGenerator<unknown[]> {
  const limit = maxPages(env);
  const pause = Number(env.WINDOW_PAUSE_MS ?? "2000");
  for (const [i, url] of urls.entries()) {
    if (i > 0 && pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
    yield* fetchPages(url, job.http_method, headers, cfg, limit);
  }
}

function parseJobConfig<T>(
  job: LoadJob,
  field: "date_range_config" | "pagination_config",
  validate: (raw: unknown) => T | null,
): T | null {
  const raw = job[field];
  if (!raw) return null;
  let parsed: T | null = null;
  try {
    parsed = validate(JSON.parse(raw));
  } catch {
    /* fall through to null */
  }
  if (!parsed) throw new Error(`Invalid ${field} for job: ${job.id}`);
  return parsed;
}

async function* fetchPages(
  baseUrl: URL,
  method: string,
  headers: Record<string, string>,
  cfg: PaginationConfig,
  limit: number,
): AsyncGenerator<unknown[]> {
  let cursor: string | undefined;
  let offset = 0;
  let pageCount = 0;
  const pageUrl = new URL(baseUrl.toString());

  while (true) {
    if (cfg.type === "offset") {
      pageUrl.searchParams.set(cfg.offset_param, String(offset));
      pageUrl.searchParams.set(cfg.limit_param, String(cfg.limit));
    } else if (cfg.type === "page") {
      pageUrl.searchParams.set(cfg.page_param, String(pageCount + 1));
      pageUrl.searchParams.set(cfg.limit_param, String(cfg.limit));
    } else if (cfg.type === "cursor" && cursor) {
      pageUrl.searchParams.set(cfg.cursor_param, cursor);
    }

    const res = await fetchRetrying429(pageUrl.toString(), { method, headers });
    if (!res.ok) {
      throw new Error(`Upstream HTTP error: ${res.status} ${res.statusText}`);
    }

    if (res.status === 204) break;

    const json = await res.json<unknown>();
    // "$" keeps a whole reply as one row (e.g. one day per request).
    const items =
      cfg.type === "single" && cfg.data_path === "$"
        ? [json]
        : cfg.data_path
          ? getAtPath(json, cfg.data_path)
          : json;
    if (!Array.isArray(items)) {
      throw new Error(
        `Paginated response data is not an array${cfg.data_path ? ` at path "${cfg.data_path}"` : ""}`,
      );
    }

    yield items;

    if (cfg.type === "single") break;
    if (cfg.type === "offset") {
      if (items.length < cfg.limit) break;
      offset += items.length;
    } else if (cfg.type === "page") {
      // Some APIs (Strava) return short pages before the last one, so stop on an empty page.
      if (items.length === 0) break;
    } else {
      const next = getAtPath(json, cfg.cursor_path);
      if (!next || typeof next !== "string") break;
      cursor = next;
    }

    pageCount++;
    if (pageCount >= limit) {
      throw new Error(
        `Pagination exceeded MAX_PAGINATION_PAGES (${limit}). Increase MAX_PAGINATION_PAGES env var or reduce the lookback window.`,
      );
    }
  }
}

// Unpaginated responses are stored byte-for-byte, so any format works.
async function writeResponse(job: LoadJob, env: Env, upstream: Response): Promise<string> {
  const backendRow = await loadBackend(job, env);
  const path = destinationPath(job);

  if (backendRow.type === "r2-bound") {
    await env.R2.put(r2BoundKey(job.user_id, path), await toFixedLengthBody(upstream));
    return `r2://r2-bound/${path}`;
  }
  if (backendRow.type !== "r2-s3compat") {
    throw new Error(`Unsupported storage backend type: ${backendRow.type}`);
  }
  const raw = await decryptS3Config(job, env, backendRow.encrypted_config);
  const putBody = await toFixedLengthBody(upstream);
  const contentLength =
    putBody instanceof ArrayBuffer
      ? String(putBody.byteLength)
      : upstream.headers.get("Content-Length")!;
  const { url, headers } = await signS3Request({ method: "PUT", ...raw, key: path });
  const putRes = await fetch(url, {
    method: "PUT",
    headers: { ...headers, "Content-Length": contentLength },
    body: putBody,
  });
  if (!putRes.ok) {
    throw new Error(`S3 PUT failed: ${putRes.status} ${putRes.statusText}`);
  }
  return `r2-s3compat://${job.storage_backend_id}/${path}`;
}
