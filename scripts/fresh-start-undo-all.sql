-- Fresh Start: undo the latest live fresh start of EVERY household, one layer per run.
-- RUN ONLY WITH OWNER APPROVAL. Needed only before dropping migration 0030 after real resets.
--
-- How to run:
--   1. Replace every @STAMP below with one UTC ISO timestamp, e.g. 2026-12-14T10:00:00.000Z.
--   2. Run it. Then run it again with a NEW stamp until the last SELECT returns 0.
--      (Households that reset twice need two runs: newest layer first, as the app's undo does.)
-- Differences from the in-app undo: no 14-day window and no "settled since" check (this is an
-- administrative rollback). Fresh starts whose archive was deleted permanently (purged_at set)
-- cannot be restored and are left alone, and so is every older fresh start of that household
-- (the final count can stay above 0 for them; restore those by hand or leave them).
-- Bills paid in the new cycle move to the old ledger's open cycle; when the old ledger has no open
-- cycle they stay on the retired account's period (step 4, administrative path only).

-- 1. Pick the latest fresh start per household and mark it undone. A purged newer one still counts
--    as the latest: its archive is gone, so the older ones stay as they are. The newest created_at
--    wins; ties break on rowid, like the app. The new ledger must still be the active one.
UPDATE fresh_starts SET undone_at = '@STAMP'
WHERE undone_at IS NULL AND purged_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM fresh_starts n
    WHERE n.household_id = fresh_starts.household_id AND n.undone_at IS NULL
      AND (n.created_at > fresh_starts.created_at
           OR (n.created_at = fresh_starts.created_at AND n.rowid > fresh_starts.rowid))
  )
  AND EXISTS (SELECT 1 FROM accounts WHERE id = fresh_starts.new_account_id AND archived_at IS NULL AND deleted_at IS NULL);

-- 2. Recurring posts the reset generated: soft delete, never hard delete.
UPDATE transactions SET deleted_at = '@STAMP'
WHERE deleted_at IS NULL AND id IN (
  SELECT e.transaction_id FROM fresh_start_entries e
  JOIN fresh_starts f ON f.id = e.fresh_start_id
  WHERE f.undone_at = '@STAMP' AND e.role = 'generated'
);

-- 3. Everything now in the new ledger goes back to the archived one. Moved rows get their
--    old period back; entries made after the reset get NULL and join the old open cycle.
UPDATE transactions SET
  period_id = (
    SELECT e.prev_period_id FROM fresh_start_entries e
    JOIN fresh_starts f ON f.id = e.fresh_start_id
    WHERE f.undone_at = '@STAMP' AND f.new_account_id = transactions.account_id
      AND e.transaction_id = transactions.id AND e.role = 'moved'
  ),
  account_id = (
    SELECT f.archived_account_id FROM fresh_starts f
    WHERE f.undone_at = '@STAMP' AND f.new_account_id = transactions.account_id
  )
WHERE account_id IN (SELECT new_account_id FROM fresh_starts WHERE undone_at = '@STAMP');

-- 4. Bills marked paid in the new cycle stay paid, in the old ledger's open cycle.
UPDATE OR IGNORE obligation_settlements SET period_id = (
  SELECT p.id FROM reconciliation_periods p
  JOIN fresh_starts f ON f.archived_account_id = p.account_id
  WHERE f.undone_at = '@STAMP' AND p.harboured_at IS NULL
    AND f.new_account_id = (SELECT account_id FROM reconciliation_periods WHERE id = obligation_settlements.period_id)
  ORDER BY p.period_start DESC LIMIT 1
)
WHERE period_id IN (
  SELECT rp.id FROM reconciliation_periods rp
  JOIN fresh_starts f ON f.new_account_id = rp.account_id WHERE f.undone_at = '@STAMP'
)
AND (
  SELECT p.id FROM reconciliation_periods p
  JOIN fresh_starts f ON f.archived_account_id = p.account_id
  WHERE f.undone_at = '@STAMP' AND p.harboured_at IS NULL
    AND f.new_account_id = (SELECT account_id FROM reconciliation_periods WHERE id = obligation_settlements.period_id)
  ORDER BY p.period_start DESC LIMIT 1
) IS NOT NULL;

-- 5. Recurring rules: restore the schedule only if no sync has posted since the reset.
UPDATE recurring_income SET
  next_due_at = (SELECT r.prev_next_due_at FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                 WHERE f.undone_at = '@STAMP' AND r.kind = 'income' AND r.recurring_id = recurring_income.id),
  last_posted_at = (SELECT r.prev_last_posted_at FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                    WHERE f.undone_at = '@STAMP' AND r.kind = 'income' AND r.recurring_id = recurring_income.id),
  skipped_occurrences = (SELECT r.prev_skipped FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                         WHERE f.undone_at = '@STAMP' AND r.kind = 'income' AND r.recurring_id = recurring_income.id)
WHERE id IN (
  SELECT r.recurring_id FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
  WHERE f.undone_at = '@STAMP' AND r.kind = 'income'
    AND recurring_income.last_posted_at IS r.new_last_posted_at AND recurring_income.next_due_at IS r.new_next_due_at
);
UPDATE recurring_expenses SET
  next_due_at = (SELECT r.prev_next_due_at FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                 WHERE f.undone_at = '@STAMP' AND r.kind = 'expense' AND r.recurring_id = recurring_expenses.id),
  last_posted_at = (SELECT r.prev_last_posted_at FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                    WHERE f.undone_at = '@STAMP' AND r.kind = 'expense' AND r.recurring_id = recurring_expenses.id),
  skipped_occurrences = (SELECT r.prev_skipped FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
                         WHERE f.undone_at = '@STAMP' AND r.kind = 'expense' AND r.recurring_id = recurring_expenses.id)
WHERE id IN (
  SELECT r.recurring_id FROM fresh_start_recurring r JOIN fresh_starts f ON f.id = r.fresh_start_id
  WHERE f.undone_at = '@STAMP' AND r.kind = 'expense'
    AND recurring_expenses.last_posted_at IS r.new_last_posted_at AND recurring_expenses.next_due_at IS r.new_next_due_at
);

-- 6. Expense rules point back at the old ledger.
UPDATE recurring_expenses SET account_id = (
  SELECT f.archived_account_id FROM fresh_starts f WHERE f.undone_at = '@STAMP' AND f.new_account_id = recurring_expenses.account_id
)
WHERE account_id IN (SELECT new_account_id FROM fresh_starts WHERE undone_at = '@STAMP');

-- 7. Reopen the old ledger, retire the new one.
UPDATE accounts SET archived_at = NULL
WHERE id IN (SELECT archived_account_id FROM fresh_starts WHERE undone_at = '@STAMP');
UPDATE accounts SET deleted_at = '@STAMP', archived_at = '@STAMP'
WHERE id IN (SELECT new_account_id FROM fresh_starts WHERE undone_at = '@STAMP');

-- 8. Report what is left. Run again (new stamp) until this is 0.
SELECT COUNT(*) AS live_fresh_starts_left FROM fresh_starts WHERE undone_at IS NULL AND purged_at IS NULL;
