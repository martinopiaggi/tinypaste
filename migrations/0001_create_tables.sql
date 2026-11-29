-- Pastes are never edited. created_at is an ISO 8601 time in UTC, or empty for
-- the few pastes from before the app recorded one.
CREATE TABLE pastes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  markdown TEXT NOT NULL
);

-- Posts per visitor IP in the current rate-limit window. A post deletes the
-- counts of earlier windows.
CREATE TABLE rate_limits (
  window_start INTEGER NOT NULL,
  ip TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (window_start, ip)
) WITHOUT ROWID;
