export async function insertMcpOAuthState(
  db: D1Database,
  row: { state: string; userId: string; data: string; expiresAt: number },
): Promise<void> {
  await db.prepare("DELETE FROM mcp_oauth_states WHERE expires_at < ?").bind(Date.now()).run();
  await db
    .prepare("INSERT INTO mcp_oauth_states (state, user_id, data, expires_at) VALUES (?, ?, ?, ?)")
    .bind(row.state, row.userId, row.data, row.expiresAt)
    .run();
}

// Single use, and only for the user who started the flow.
export async function takeMcpOAuthState(
  db: D1Database,
  state: string,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      "DELETE FROM mcp_oauth_states WHERE state = ? AND user_id = ? AND expires_at >= ? RETURNING data",
    )
    .bind(state, userId, Date.now())
    .first<{ data: string }>();
  return row?.data ?? null;
}

export async function acquireRefreshLock(
  db: D1Database,
  credentialId: string,
  until: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE credentials SET refresh_lock_until = ? WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)",
    )
    .bind(until, credentialId, Date.now())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function releaseRefreshLock(db: D1Database, credentialId: string): Promise<void> {
  await db
    .prepare("UPDATE credentials SET refresh_lock_until = NULL WHERE id = ?")
    .bind(credentialId)
    .run();
}

export async function getRotatedState(
  db: D1Database,
  credentialId: string,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT rotated_state FROM credentials WHERE id = ? AND user_id = ?")
    .bind(credentialId, userId)
    .first<{ rotated_state: string | null }>();
  return row?.rotated_state ?? null;
}

export async function setRotatedState(
  db: D1Database,
  credentialId: string,
  userId: string,
  state: string,
): Promise<void> {
  await db
    .prepare("UPDATE credentials SET rotated_state = ? WHERE id = ? AND user_id = ?")
    .bind(state, credentialId, userId)
    .run();
}
