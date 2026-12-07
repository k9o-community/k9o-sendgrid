-- sg_sync_state gets the account key the ingest and the account state route address the row by.
--
-- Nullable: the install flow that knows the account id writes it. A row without one is never advanced by ingest.
-- The unique index is a plain column index so `ON CONFLICT (account_id)` can infer it; NULLs do not collide.
-- No backfill columns: nothing in this extension runs a backfill, so there is nothing to record.

ALTER TABLE sg_sync_state ADD COLUMN account_id TEXT;

CREATE UNIQUE INDEX sg_sync_state_account_id ON sg_sync_state (account_id);
