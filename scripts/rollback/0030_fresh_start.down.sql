-- Rollback for 0030_fresh_start.sql. Kept in scripts/rollback/, outside migrations/, so wrangler never applies it.
-- Owner approval required. Valid only while SELECT COUNT(*) FROM fresh_starts is 0.
-- After real resets, run scripts/fresh-start-undo-all.sql first (repeat until it reports 0 live rows), then this file.
DROP INDEX IF EXISTS idx_accounts_household_active;
DROP TABLE IF EXISTS fresh_start_recurring;
DROP TABLE IF EXISTS fresh_start_entries;
DROP INDEX IF EXISTS idx_fresh_starts_household;
DROP TABLE IF EXISTS fresh_starts;
ALTER TABLE settings DROP COLUMN welcome_back_dismissed_at;
ALTER TABLE recurring_expenses DROP COLUMN purged_occurrences;
ALTER TABLE recurring_income DROP COLUMN purged_occurrences;
ALTER TABLE recurring_expenses DROP COLUMN skipped_occurrences;
ALTER TABLE recurring_income DROP COLUMN skipped_occurrences;
ALTER TABLE accounts DROP COLUMN cycle_start_date;
ALTER TABLE accounts DROP COLUMN archived_at;
