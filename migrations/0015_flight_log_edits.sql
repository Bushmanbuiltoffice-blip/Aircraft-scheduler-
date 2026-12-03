-- Who changed a finished flight, and what the old and new values were.
-- Additive only. Existing flights have no rows here.
CREATE TABLE flight_log_edits (
  id TEXT PRIMARY KEY,
  flight_log_id TEXT NOT NULL REFERENCES flight_logs(id) ON DELETE CASCADE,
  edited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  edited_at TEXT NOT NULL,
  note TEXT NOT NULL
);
CREATE INDEX idx_flight_log_edits_log ON flight_log_edits(flight_log_id, edited_at);
