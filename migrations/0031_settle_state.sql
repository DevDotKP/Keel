-- 0031_settle_state.sql. Additive only: three defaulted or nullable columns (design: routing/tasks/Q03.md).
ALTER TABLE reconciliation_periods ADD COLUMN settle_seq INTEGER NOT NULL DEFAULT 0; -- +1 on every settle or amnesty seal
ALTER TABLE reconciliation_periods ADD COLUMN settle_claim TEXT;                      -- token of the batch that last sealed it
ALTER TABLE reconciliation_periods ADD COLUMN sealed_by TEXT;                         -- 'settle' | 'amnesty'; NULL for legacy rows
