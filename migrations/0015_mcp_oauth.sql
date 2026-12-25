-- In-flight "Connect MCP server" authorisations; data holds the encrypted PKCE verifier and client details.
CREATE TABLE mcp_oauth_states (
  state      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  data       TEXT NOT NULL,
  expires_at INTEGER NOT NULL -- Unix milliseconds
);

-- Lease so concurrent load jobs don't spend the same rotating refresh token twice.
ALTER TABLE credentials ADD COLUMN refresh_lock_until INTEGER;
