-- The SHA-256 of a paste's Markdown with \n line breaks, so posting Markdown
-- that is already stored returns that paste. NULL for pastes stored before it
-- was kept.
ALTER TABLE pastes ADD COLUMN hash TEXT;
CREATE INDEX pastes_hash ON pastes (hash);

-- New pastes and their bytes in each rate-limit window, across all visitors,
-- for MAX_PASTES_PER_WINDOW and MAX_BYTES_PER_WINDOW. A post deletes the
-- totals of earlier windows.
CREATE TABLE totals (
  window_start INTEGER PRIMARY KEY,
  pastes INTEGER NOT NULL,
  bytes INTEGER NOT NULL
);
