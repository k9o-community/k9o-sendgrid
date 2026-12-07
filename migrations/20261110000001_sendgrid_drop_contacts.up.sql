-- sg_contacts held one row per recipient address (last seen time and last event type). Nothing read it, and no launch
-- feature writes it, so ingest no longer writes it and the table goes. Personal data nobody reads is not kept.
-- The address-bearing tables that something does use (sg_messages, sg_bounces, sg_unsubscribes) are untouched.

DROP TABLE IF EXISTS sg_contacts;
