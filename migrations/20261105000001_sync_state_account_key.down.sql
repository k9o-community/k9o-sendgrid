DROP INDEX IF EXISTS sg_sync_state_account_id;
ALTER TABLE sg_sync_state DROP COLUMN IF EXISTS account_id;
