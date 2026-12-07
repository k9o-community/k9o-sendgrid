-- sg_events.email was never written (the ledger keeps ids, event type and time) and held nothing about a person. A text column is not a covered type, so the personal-data declaration cannot list it as reviewed. Dropping the column drops its index sg_events_by_email.
ALTER TABLE sg_events DROP COLUMN IF EXISTS email;
