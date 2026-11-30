-- 0030_fresh_start.sql. Additive only: new columns are nullable or defaulted; new tables only.
-- Fresh Start retires a household's ledger account and opens a new one (design: routing/tasks/F1-design.md).
ALTER TABLE accounts ADD COLUMN archived_at TEXT;        -- set when a fresh start retires this ledger
ALTER TABLE accounts ADD COLUMN cycle_start_date TEXT;   -- IST YYYY-MM-DD the ledger starts; NULL for original ledgers
ALTER TABLE recurring_income   ADD COLUMN skipped_occurrences INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recurring_expenses ADD COLUMN skipped_occurrences INTEGER NOT NULL DEFAULT 0;
-- Payments a permanent delete of an archive removed; they still count toward the occurrence limit.
ALTER TABLE recurring_income   ADD COLUMN purged_occurrences INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recurring_expenses ADD COLUMN purged_occurrences INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN welcome_back_dismissed_at TEXT;

CREATE TABLE IF NOT EXISTS fresh_starts (
  id                         TEXT PRIMARY KEY,          -- client-generated UUID: the idempotency key
  household_id               TEXT NOT NULL,
  started_by                 TEXT NOT NULL,             -- users.id
  start_date                 TEXT NOT NULL,             -- IST YYYY-MM-DD
  archived_account_id        TEXT NOT NULL,
  new_account_id             TEXT NOT NULL,
  archived_entry_count       INTEGER NOT NULL DEFAULT 0,
  archived_to_sort_count     INTEGER NOT NULL DEFAULT 0,
  archived_open_cycle_count  INTEGER NOT NULL DEFAULT 0,
  archived_settle_count      INTEGER NOT NULL DEFAULT 0,  -- keeps "settled N times" right after a permanent delete
  archive_from               TEXT,                      -- earliest occurred_at in the archive, for the list label
  archive_to                 TEXT,                      -- day before start_date
  opening_balance_set_at     TEXT,
  created_at                 TEXT NOT NULL DEFAULT (datetime('now')),
  undo_until                 TEXT NOT NULL,             -- created_at + 14 days, UTC ISO
  undone_at                  TEXT,
  purged_at                  TEXT
);
CREATE INDEX IF NOT EXISTS idx_fresh_starts_household ON fresh_starts(household_id, created_at);

-- Entries the reset moved (role 'moved') or created (role 'generated' recurring posts).
CREATE TABLE IF NOT EXISTS fresh_start_entries (
  fresh_start_id  TEXT NOT NULL,
  transaction_id  TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('moved', 'generated')),
  prev_period_id  TEXT,
  PRIMARY KEY (fresh_start_id, transaction_id)
);

-- Recurring rule state before the reset, for undo.
CREATE TABLE IF NOT EXISTS fresh_start_recurring (
  fresh_start_id       TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  recurring_id         TEXT NOT NULL,
  prev_next_due_at     TEXT,
  prev_last_posted_at  TEXT,
  prev_skipped         INTEGER NOT NULL,
  new_next_due_at      TEXT,
  new_last_posted_at   TEXT,
  PRIMARY KEY (fresh_start_id, kind, recurring_id)
);

-- The active-account lookup runs on every request (also covers part of DATA-18).
CREATE INDEX IF NOT EXISTS idx_accounts_household_active
  ON accounts(household_id, created_at) WHERE deleted_at IS NULL AND archived_at IS NULL;
