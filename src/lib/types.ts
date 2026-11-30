// Shared domain types for Keel.
// All money is integer paise. Dates are ISO strings.

export type HarbourCadence = 'weekly' | 'fortnightly' | 'monthly';
export type TransactionSource = 'tap' | 'voice';
export type EntitlementStatus = 'trialing' | 'expired' | 'owned';
export type CategoryBucket = 'committed' | 'flexible';
export type CategoryKind = 'expense' | 'income';

// ── Domain types ──────────────────────────────────────────────────────────────

export interface User {
	id: string;
	email: string;
	created_at: string;
	display_name?: string | null;
	avatar?: string | null; // small base64 data URL
}

export interface Household {
	id: string;
	name: string;
	created_by: string;
	created_at: string;
}

export interface HouseholdMember {
	id: string;
	household_id: string;
	user_id: string;
	role: 'admin' | 'member';
	joined_at: string;
	email?: string; // joined from users table
	display_name?: string | null;
	avatar?: string | null;
}

export interface HouseholdInvite {
	id: string;
	household_id: string;
	email: string;
	token: string;
	invited_by: string;
	role: 'admin' | 'member';
	expires_at: string;
	accepted_at: string | null;
	created_at: string;
}

export interface Entitlement {
	user_id: string;
	status: EntitlementStatus;
	trial_ends_at: string | null;
	purchased_at: string | null;
	provider: string | null;
	provider_ref: string | null;
}

export interface Settings {
	user_id: string;
	harbour_cadence: HarbourCadence;
	harbour_day: string; // 'sunday', 'monday', 'payday', etc.
	harbour_notify_at: string; // 'HH:MM'
	cycle_budget_paise: number; // optional overall spending target for the cycle (0 = none)
	home_state: string | null; // user's state, for the bank-holiday calendar (null = not set)
	show_portfolio: 0 | 1; // opt-in: portfolio feature hidden unless enabled
	budget_rollover: BudgetRollover; // how the cycle target carries between cycles
	onboarded: 0 | 1; // 0 until the /welcome first-run setup is done or skipped
	notify_harbour: 0 | 1; // push: one Harbour reminder per cycle
	notify_partner: 0 | 1; // push: when a household member adds an entry
}

// How an unspent surplus or an overspend carries into the next cycle's target.
// Applies to the Insights budget target only, never to safe-to-spend.
export type BudgetRollover = 'fresh' | 'surplus' | 'deficit';

export type HoldingKind =
	| 'mutual_fund'
	| 'stock'
	| 'fd_rd'
	| 'ppf_epf'
	| 'gold'
	| 'crypto'
	| 'real_estate'
	| 'cash'
	| 'other';

export interface Holding {
	id: string;
	household_id: string;
	user_id: string;
	name: string;
	kind: HoldingKind;
	value_paise: number;
	sort_order: number;
	created_at: string;
	updated_at: string;
	deleted_at: string | null;
}

export interface NewHolding {
	household_id: string;
	user_id: string;
	name: string;
	kind: HoldingKind;
	value_paise: number;
}

export interface Account {
	id: string;
	user_id: string;
	name: string;
	currency: string;
	balance_paise: number;
	created_at: string;
	updated_at: string;
	deleted_at: string | null;
	archived_at?: string | null; // set when a fresh start retires this ledger
	cycle_start_date?: string | null; // IST date this ledger starts; null for original ledgers
}

export interface Category {
	id: string;
	user_id: string;
	name: string;
	color: string;
	is_system: 0 | 1;
	sort_order: number;
	parent_id: string | null; // null = top-level; one level of nesting only
	bucket: CategoryBucket; // committed = essential/obligation, flexible = discretionary
	daily_reserve_paise: number; // paise locked per remaining day (0 = none)
	kind: CategoryKind; // expense (default) or income; drives the transaction sign
	budget_paise: number; // optional soft cap for the cycle (0 = none)
	archived_at: string | null; // hidden from pickers, history intact
	deleted_at: string | null;
}

/** A category with its children attached, for grouped display. */
export interface CategoryTree extends Category {
	children: Category[];
}

export interface Obligation {
	id: string;
	user_id: string;
	household_id: string;
	name: string;
	amount_paise: number;
	category_id: string | null;
	cadence: HarbourCadence;
	is_active: 0 | 1;
	created_at: string;
	deleted_at: string | null;
}

/** An obligation plus whether it has been settled in the current period. */
export interface ObligationStatus extends Obligation {
	paid: boolean;
}

export type SalaryAnchorKind = 'end_of_month' | 'start_of_month' | 'day_of_month';

export interface RecurringIncome {
	id: string;
	household_id: string;
	user_id: string;
	name: string;
	amount_paise: number;
	anchor_kind: SalaryAnchorKind | null;
	anchor_day: number | null;
	category_id: string | null;
	frequency: string | null;
	start_date: string | null;
	end_date: string | null;
	occurrence_limit: number | null;
	last_posted_at: string | null;
	next_due_at: string | null;
	due_time: string | null;
	is_active: 0 | 1;
	created_at: string;
	deleted_at: string | null;
}

export interface NewRecurringIncome {
	household_id: string;
	user_id: string;
	name: string;
	amount_paise: number;
	anchor_kind: SalaryAnchorKind;
	anchor_day?: number | null;
	category_id?: string | null;
}

export interface ReconciliationPeriod {
	id: string;
	account_id: string;
	period_start: string; // 'YYYY-MM-DD'
	period_end: string; // 'YYYY-MM-DD'
	cadence: HarbourCadence;
	opening_balance_paise: number;
	closing_balance_paise: number | null; // null until harboured
	harboured_at: string | null; // null until harboured
	settle_seq: number; // +1 on every settle or amnesty seal
	sealed_by: string | null; // 'settle' | 'amnesty'; null for legacy rows
}

export interface Transaction {
	id: string;
	account_id: string;
	category_id: string;
	period_id: string | null; // null = unassigned, swept at harbour
	amount_paise: number; // negative = expense, positive = income
	description: string;
	note: string; // optional free-text context, separate from description
	occurred_at: string; // ISO datetime, user-supplied
	entered_at: string;
	updated_at: string; // updated on edit; matches entered_at on first insert
	entered_by: string | null; // user_id of who logged this entry
	source: TransactionSource;
	is_uncategorized_fallback: 0 | 1;
	deleted_at: string | null;
	recurring_source?: string | null; // 'income:<id>' | 'expense:<id>' when a recurring item posted it
	repeats?: 0 | 1; // list queries only: 1 while that recurring item still runs
}

export interface VoiceSample {
	id: string;
	user_id: string;
	raw_transcript: string;
	parsed_json: string; // JSON of AnchorParseResult
	final_json: string; // JSON of the confirmed TransactionDraft
	was_corrected: 0 | 1;
	created_at: string;
}

// ── Input/draft types ─────────────────────────────────────────────────────────

export interface NewTransaction {
	account_id: string;
	category_id: string;
	amount_paise: number;
	description: string;
	note?: string;
	occurred_at: string;
	source: TransactionSource;
	entered_by?: string | null;
}

/** Prefill state shared between voice and tap paths. */
export interface TransactionDraft {
	amount_paise: number | null;
	category_id: string | null;
	description: string;
	note: string;
	occurred_at: string; // defaults to now
}

export interface NewCategory {
	user_id: string;
	household_id: string;
	name: string;
	color: string;
	parent_id?: string | null;
	bucket?: CategoryBucket;
	daily_reserve_paise?: number;
	kind?: CategoryKind;
	budget_paise?: number;
}

export interface NewObligation {
	user_id: string;
	household_id: string;
	name: string;
	amount_paise: number;
	category_id?: string | null;
	cadence?: HarbourCadence;
}

// ── View/aggregate types ──────────────────────────────────────────────────────

export interface AccountSummary {
	balance_paise: number;
	remaining_paise: number; // opening_balance + income - expenses for current period
	current_period: ReconciliationPeriod;
	harbour_visits: number; // count of harboured periods, never resets
	open_periods: number; // periods not yet harboured (>1 = amnesty needed)

	// The control view: what is actually free to spend.
	safe_to_spend_paise: number; // effective_budget - spent - unpaid obligations - reserved essentials
	locked_obligations_paise: number; // unpaid obligations due this period
	locked_reserve_paise: number; // days_remaining * total daily reserve
	daily_reserve_paise: number; // sum of per-category daily reserves
	days_remaining: number; // days from today to period end (today excluded)

	// Budget-anchored fields. Refreshes each cycle.
	cycle_budget_paise: number; // set in settings (0 = none)
	effective_budget_paise: number; // cycle_budget_paise if set, else period income
	period_expense_paise: number; // total expenses logged this period (negative)
	period_income_paise: number; // total income logged this period (positive)
}

export interface PeriodSummary {
	period: ReconciliationPeriod;
	by_category: CategoryTotal[];
	total_expense_paise: number;
	total_income_paise: number;
	uncategorized_paise: number;
}

export interface CategoryTotal {
	category: Category;
	total_paise: number;
	transaction_count: number;
}

export interface DriftPoint {
	period_start: string;
	drift_paise: number; // closing_balance_paise - keel_estimate_paise
}

// ── Budgets (soft caps) ─────────────────────────────────────────────────────────

export interface CategoryBudget {
	category_id: string;
	name: string;
	color: string;
	spent_paise: number; // expenses this cycle, positive magnitude
	budget_paise: number; // 0 = no budget set
}

export interface BudgetOverview {
	by_category: CategoryBudget[];
	total_spent_paise: number; // all expenses this cycle, positive magnitude
	cycle_budget_paise: number; // overall target (0 = none)
	period: ReconciliationPeriod;
}

export interface RunwaySummary {
	balance_paise: number;
	// Blended estimate: exponentially weighted daily burn (recent days count
	// more) over a window that grows with the user's history. One number that
	// sharpens as more data arrives.
	days_est: number | null; // null = no spend yet
	daily_burn_est_paise: number;
	window_days: number; // how much history backs the estimate
	// Trailing 30-day window (kept for insights and internals)
	days_30: number | null; // null = no spend yet
	daily_burn_30_paise: number;
	// Trailing 7-day window (recent pace)
	days_7: number | null;
	daily_burn_7_paise: number;
	// Committed-only burn (30-day): flexible spend removed
	days_committed: number | null;
	daily_burn_committed_paise: number;
	has_data: boolean; // false until the user has logged anything
}
