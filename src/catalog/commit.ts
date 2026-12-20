import type { Env } from "../types.ts";

export interface CatalogCommitBody {
  table: string;
  uri: string;
  storageBackend?: string | null;
  format?: string;
  message?: string;
}

export interface CatalogCommitResult {
  ok: boolean;
  status: number;
  /** Response body text on failure, for error messages. */
  error?: string;
  triggeredJobIds: string[];
  /** Parsed success body (snapshotId etc.), for routes that relay it. */
  data?: Record<string, unknown>;
}

/**
 * The one place that commits a snapshot to a user's catalog DO. Load jobs
 * (queue consumer), transform job completion (session DO) and the
 * `POST /catalog/commit` route all go through here, so trigger evaluation and
 * the `triggeredJobIds` contract live in a single code path.
 */
export async function commitToCatalog(
  catalogStub: { fetch(input: string, init?: RequestInit): Promise<Response> },
  body: CatalogCommitBody | Record<string, unknown>,
): Promise<CatalogCommitResult> {
  const res = await catalogStub.fetch("http://do/commit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    return { ok: false, status: res.status, error: await res.text(), triggeredJobIds: [] };
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
    triggeredJobIds?: string[];
  };
  return { ok: true, status: res.status, triggeredJobIds: data.triggeredJobIds ?? [], data };
}

/**
 * Tells the user's session DO that these jobs are pending, so it can hand them
 * to a live socket or wake the container. Best-effort: jobs stay `pending` in
 * the catalog DO either way and are picked up on the next connect.
 * `workerOrigin` is optional — the session DO remembers the last one it saw,
 * which is what lets the queue consumer (no request, no origin) wake a container.
 */
export async function dispatchTriggeredJobs(
  env: Pick<Env, "SESSION_DO">,
  userId: string,
  jobIds: string[],
  workerOrigin?: string,
): Promise<void> {
  if (jobIds.length === 0) return;
  try {
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(userId));
    await stub.fetch("http://do/dispatch-jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, jobIds, workerOrigin }),
    });
  } catch (err) {
    console.warn(`[dispatch] /dispatch-jobs failed for userId=${userId}:`, err);
  }
}

/** A job pending for less than this is assumed to be on its way to a session. */
const STALE_PENDING_MS = 5 * 60_000;

/**
 * Safety net for jobs stranded in `pending` (container killed by a rollout,
 * a dispatch that never reached a session, ...). Re-dispatches the container
 * owner's jobs that have been pending for a while; the session DO hands them to
 * a live socket or wakes the container (subject to its circuit breaker).
 * Called from the cron handler. Never throws.
 */
export async function sweepStalePendingJobs(
  env: Pick<Env, "SESSION_DO" | "CATALOG" | "CONTAINER_OWNER_USER_ID">,
  now = Date.now(),
): Promise<string[]> {
  const userId = env.CONTAINER_OWNER_USER_ID?.trim();
  if (!userId) return [];
  try {
    const catalog = env.CATALOG.get(env.CATALOG.idFromName(userId));
    const res = await catalog.fetch("http://do/jobs/pending");
    if (!res.ok) return [];
    const { jobs } = (await res.json()) as { jobs: { id: string; updated_at: number }[] };
    const stale = jobs.filter((j) => now - j.updated_at >= STALE_PENDING_MS).map((j) => j.id);
    if (stale.length === 0) return [];
    console.log(
      `[sweep] ${stale.length} transform job(s) pending >${STALE_PENDING_MS / 60_000}min for userId=${userId}, re-dispatching`,
    );
    await dispatchTriggeredJobs(env, userId, stale);
    return stale;
  } catch (err) {
    console.warn(`[sweep] failed for userId=${userId}:`, err);
    return [];
  }
}
