-- k9o-sendgrid: three small tables, no personal data.
--   sendgrid_rate_counters: SendGrid calls made in one minute of the install (outbound_api_rate_limit_per_minute); minute_bucket is whole minutes since the epoch.
--   sendgrid_dropped_counts: events acknowledged and dropped because their type is not in enabled_event_types, one row per event type.
--   sendgrid_send_claims: one row per platform email send, keyed by the frame's message id (send id and recipient index), written before the call and given SendGrid's message id after it. A send record is kept for 7 days so a repeated delivery of the same message is not sent twice, then deleted. Only the key, a state word (SendGrid's id, or null while unanswered) and a timestamp; no address, subject or text.
CREATE TABLE sendgrid_rate_counters (
  minute_bucket BIGINT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sendgrid_dropped_counts (
  event_type TEXT PRIMARY KEY,
  count      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sendgrid_send_claims (
  send_key   TEXT PRIMARY KEY,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
