export async function addPendingItems(db: D1Database, jobId: string, ids: string[]): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO load_job_items (job_id, item_id) SELECT ?, value FROM json_each(?)",
    )
    .bind(jobId, JSON.stringify(ids))
    .run();
}

// Fewest failures first, then newest (highest numeric id).
export async function listPendingItems(
  db: D1Database,
  jobId: string,
  limit: number,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT item_id FROM load_job_items WHERE job_id = ? AND fetched_at IS NULL
       ORDER BY attempts, CAST(item_id AS INTEGER) DESC, item_id DESC LIMIT ?`,
    )
    .bind(jobId, limit)
    .all<{ item_id: string }>();
  return result.results.map((r) => r.item_id);
}

export async function countPendingItems(db: D1Database, jobId: string): Promise<number> {
  const row = await db
    .prepare("SELECT count(*) AS n FROM load_job_items WHERE job_id = ? AND fetched_at IS NULL")
    .bind(jobId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function markItemsFetched(
  db: D1Database,
  jobId: string,
  ids: string[],
): Promise<void> {
  await db
    .prepare(
      `UPDATE load_job_items SET fetched_at = ?
       WHERE job_id = ? AND item_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(Date.now(), jobId, JSON.stringify(ids))
    .run();
}

export async function recordItemFailure(
  db: D1Database,
  jobId: string,
  itemId: string,
): Promise<void> {
  await db
    .prepare("UPDATE load_job_items SET attempts = attempts + 1 WHERE job_id = ? AND item_id = ?")
    .bind(jobId, itemId)
    .run();
}
