-- Recreates sg_contacts empty, with the columns and key the initial migration gave it.
-- No data is restored: none is kept, so there is nothing to restore.

CREATE TABLE IF NOT EXISTS sg_contacts (
  email             TEXT PRIMARY KEY,
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_type   TEXT NOT NULL DEFAULT 'processed'
);
