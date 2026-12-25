-- Items listed by a per-item load job, and which of them have been fetched.
CREATE TABLE load_job_items (
  job_id     TEXT NOT NULL REFERENCES load_jobs(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL,
  fetched_at INTEGER,
  attempts   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, item_id)
);

-- When the follow-up run that works through the backlog is due.
ALTER TABLE load_jobs ADD COLUMN drain_at INTEGER;
