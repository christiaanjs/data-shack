// Per-item load jobs: the job's own request lists items, then each new item is fetched
// with one or more requests of its own, a batch at a time.
import {
  addPendingItems,
  countPendingItems,
  listPendingItems,
  markItemsFetched,
  recordItemFailure,
} from "../db/load-job-items.ts";
import { type LoadJob, setLoadJobDrainAt } from "../db/load-jobs.ts";
import type { Env } from "../types.ts";
import { type LoadResult, commitLoad, writePages } from "./write.ts";

export interface EachConfig {
  id_field: string;
  // Output field → path, with {id} standing for the item's id.
  requests: Record<string, string>;
  batch_size: number;
  interval_minutes: number;
}

export function validateEachConfig(raw: unknown): EachConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const requests = c.requests as Record<string, unknown> | null | undefined;
  if (!requests || typeof requests !== "object" || Array.isArray(requests)) return null;
  const entries = Object.entries(requests);
  if (entries.length === 0 || entries.length > 5) return null;
  for (const [name, path] of entries) {
    if (name === "id" || typeof path !== "string" || !path.includes("{id}")) return null;
  }
  const id_field = c.id_field ?? "id";
  const batch_size = c.batch_size ?? 40;
  const interval_minutes = c.interval_minutes ?? 120;
  const inRange = (n: unknown, max: number) =>
    typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= max;
  if (typeof id_field !== "string" || !id_field) return null;
  if (!inRange(batch_size, 200) || !inRange(interval_minutes, 720)) return null;
  return {
    id_field,
    requests: requests as Record<string, string>,
    batch_size: batch_size as number,
    interval_minutes: interval_minutes as number,
  };
}

// True when another request might go over a limit the source reports (Strava's
// "15-minute,daily" headers). Keeps 5% spare for other jobs sharing the limit.
export function nearRateLimit(headers: Headers, needed: number): boolean {
  for (const prefix of ["X-ReadRateLimit", "X-RateLimit"]) {
    const limits = headers.get(`${prefix}-Limit`)?.split(",").map(Number);
    const used = headers.get(`${prefix}-Usage`)?.split(",").map(Number);
    if (!limits || !used) continue;
    for (const [i, limit] of limits.entries()) {
      const spare = limit - (used[i] ?? 0);
      if (Number.isFinite(spare) && spare < needed + Math.ceil(limit * 0.05)) return true;
    }
  }
  return false;
}

export async function runEachLoad(
  job: LoadJob,
  env: Env,
  cfg: EachConfig,
  source: {
    baseUrl: string;
    headers: Record<string, string>;
    // The listing; null on a follow-up run, which only works through the backlog.
    list: AsyncGenerator<unknown[]> | null;
  },
): Promise<LoadResult> {
  if (job.format !== "json" && job.format !== "ndjson") {
    throw new Error("Per-item jobs need format json or ndjson");
  }
  if (source.list) {
    const ids: string[] = [];
    for await (const items of source.list) {
      for (const item of items) {
        const id = (item as Record<string, unknown> | null)?.[cfg.id_field];
        if (typeof id === "string" || typeof id === "number") ids.push(String(id));
      }
    }
    await addPendingItems(env.DB, job.id, ids);
  }

  const rows: unknown[] = [];
  const fetched: string[] = [];
  const perItem = Object.keys(cfg.requests).length;
  let failure = "";
  batch: for (const id of await listPendingItems(env.DB, job.id, cfg.batch_size)) {
    const row: Record<string, unknown> = { id };
    let limited = false;
    for (const [name, template] of Object.entries(cfg.requests)) {
      const path = template.replaceAll("{id}", encodeURIComponent(id));
      const url = source.baseUrl.replace(/\/$/, "") + (path.startsWith("/") ? path : `/${path}`);
      const res = await fetch(url, { method: job.http_method, headers: source.headers });
      limited ||= nearRateLimit(res.headers, perItem);
      if (res.status === 404 || res.status === 204) {
        // Nothing of this kind for this item (e.g. no streams on a manual activity).
        await res.body?.cancel();
        row[name] = null;
      } else if (res.ok) {
        row[name] = await res.json();
      } else {
        await res.body?.cancel();
        failure = `Upstream HTTP error: ${res.status} ${res.statusText}`;
        if (res.status === 429 || res.status === 401 || res.status === 403) break batch;
        await recordItemFailure(env.DB, job.id, id);
        continue batch;
      }
    }
    rows.push(row);
    fetched.push(id);
    if (limited) break;
  }

  // Hitting the limit is expected: the follow-up run carries on.
  if (rows.length === 0 && failure && !failure.includes("429")) throw new Error(failure);

  let result: LoadResult = { uri: "", triggeredJobIds: [] };
  if (rows.length > 0) {
    const uri = await writePages(
      job,
      env,
      (async function* () {
        yield rows;
      })(),
    );
    result = await commitLoad(job, env, uri);
    // Only after the commit, so a failed write fetches them again.
    await markItemsFetched(env.DB, job.id, fetched);
  }

  // One follow-up chain per job: a scheduled or manual run doesn't start a second one.
  const now = Date.now();
  const chainPending = source.list !== null && (job.drain_at ?? 0) > now;
  if (!chainPending && (await countPendingItems(env.DB, job.id)) > 0) {
    const delaySeconds = cfg.interval_minutes * 60;
    await setLoadJobDrainAt(env.DB, job.id, now + delaySeconds * 1000);
    result.followUp = { delaySeconds };
  }
  return result;
}
