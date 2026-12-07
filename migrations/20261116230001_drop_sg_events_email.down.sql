-- Restores the column empty, as it always was, with the index the init migration created.
ALTER TABLE sg_events ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS sg_events_by_email
  ON sg_events (lower(email), received_at DESC);
