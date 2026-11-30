-- Rollback for 0031_settle_state.sql.
ALTER TABLE reconciliation_periods DROP COLUMN sealed_by;
ALTER TABLE reconciliation_periods DROP COLUMN settle_claim;
ALTER TABLE reconciliation_periods DROP COLUMN settle_seq;
