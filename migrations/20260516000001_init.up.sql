-- k9o-sendgrid initial schema (6 tables).
--
-- All tables live in k9o_<proj_id>_ext_sendgrid schema.
-- search_path set by platform applicator.
--
-- Raw event ledger + 4 materialised entity tables + sync state.

CREATE TABLE sg_events (
  id              BIGSERIAL PRIMARY KEY,
  sg_message_id   TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  email           TEXT NOT NULL DEFAULT '',
  timestamp_sg    BIGINT NOT NULL,
  payload         JSONB NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX sg_events_dedupe
  ON sg_events (sg_message_id, event_type, timestamp_sg);
CREATE INDEX sg_events_by_email
  ON sg_events (lower(email), received_at DESC);
CREATE INDEX sg_events_by_type
  ON sg_events (event_type, received_at DESC);

CREATE TABLE sg_messages (
  sg_message_id   TEXT PRIMARY KEY,
  email           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'processed',
  ip_address      TEXT NOT NULL DEFAULT '',
  user_agent      TEXT NOT NULL DEFAULT '',
  timestamp_sg    BIGINT NOT NULL,
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sg_messages_by_email
  ON sg_messages (lower(email));
CREATE INDEX sg_messages_by_status
  ON sg_messages (status);

CREATE TABLE sg_bounces (
  sg_message_id   TEXT PRIMARY KEY,
  email           TEXT NOT NULL,
  bounce_type     TEXT NOT NULL DEFAULT 'bounce',
  reason          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT '',
  timestamp_sg    BIGINT NOT NULL,
  last_event_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sg_bounces_by_email
  ON sg_bounces (lower(email));
CREATE INDEX sg_bounces_by_type
  ON sg_bounces (bounce_type);

CREATE TABLE sg_unsubscribes (
  id               BIGSERIAL PRIMARY KEY,
  sg_message_id    TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL,
  unsubscribe_type TEXT NOT NULL,
  group_id         BIGINT NOT NULL DEFAULT 0,
  timestamp_sg     BIGINT NOT NULL,
  last_event_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX sg_unsubscribes_dedupe
  ON sg_unsubscribes (lower(email), unsubscribe_type, group_id);
CREATE INDEX sg_unsubscribes_by_email
  ON sg_unsubscribes (lower(email));

CREATE TABLE sg_contacts (
  email             TEXT PRIMARY KEY,
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_type   TEXT NOT NULL DEFAULT 'processed'
);

CREATE TABLE sg_sync_state (
  id                  BIGSERIAL PRIMARY KEY,
  installed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_at       TIMESTAMPTZ,
  total_events_seen   BIGINT NOT NULL DEFAULT 0
);
