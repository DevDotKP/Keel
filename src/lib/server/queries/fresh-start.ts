// Fresh Start: retire a household's ledger account and open a new one.
// Spec: routing/tasks/F1-design.md (sections 5 to 8). Every write is one D1 batch
// (one SQLite transaction) whose statements are guarded, so a lost race or a replay
// changes nothing. Time is bound from JS (never SQL 'now') so tests control the clock.
import type { Account, HarbourCadence } from '$lib/types';
import { istMidnight, todayIst, addDaysYmd, istNow, formatShortDay } from '$lib/time/ist';
import { planFreshStart, type ScheduleRule } from '$lib/recurring/schedule';
import { computePeriod } from './periods';
import { getDefaultAccount } from './accounts';
import { NOT_UNDONE_GENERATED } from './sync-recurring';

export const UNDO_DAYS = 14;
export const WELCOME_BACK_DAYS = 30;
const MAX_BATCH_STATEMENTS = 50; // D1 Free plan: queries per invocation
const POST_CHUNK = 10; // rows per generated-post INSERT: 7 binds each, under D1's 100 bind cap
const ID_CHUNK = 80;

export class FreshStartError extends Error {
	constructor(
		public code: string,
		public status: 400 | 401 | 403 | 404 | 409,
		message: string
	) {
		super(message);
	}
}

export interface FreshStart {
	id: string;
	household_id: string;
	started_by: string;
	start_date: string;
	archived_account_id: string;
	new_account_id: string;
	archived_entry_count: number;
	archived_to_sort_count: number;
	archived_open_cycle_count: number;
	archived_settle_count: number;
	archive_from: string | null;
	archive_to: string | null;
	opening_balance_set_at: string | null;
	created_at: string;
	undo_until: string;
	undone_at: string | null;
	purged_at: string | null;
}

export interface ResetResult {
	id: string;
	start_date: string;
	undo_until: string;
	archived_entry_count: number;
	needs_opening_balance: boolean;
	moved_count: number;
	posted_count: number;
}

// ── Shared pieces ─────────────────────────────────────────────────────────────

const nowIso = () => new Date().toISOString();
/** accounts.created_at default format ('YYYY-MM-DD HH:MM:SS'), so ordering stays consistent. */
const sqlTime = (iso: string) => iso.replace('T', ' ').slice(0, 19);

/**
 * True when the fresh start has no newer fresh start in its household that was not undone.
 * A purged newer one still counts: its archive is gone, so the older one cannot be undone past it.
 */
const IS_LATEST_LIVE = (f: string) => `NOT EXISTS (
	SELECT 1 FROM fresh_starts n
	WHERE n.household_id = ${f}.household_id AND n.undone_at IS NULL
	  AND (n.created_at > ${f}.created_at OR (n.created_at = ${f}.created_at AND n.rowid > ${f}.rowid)))`;

const NEW_ACCOUNT_SETTLED = (f: string) => `EXISTS (
	SELECT 1 FROM reconciliation_periods p WHERE p.account_id = ${f}.new_account_id AND p.harboured_at IS NOT NULL)`;

async function loadFreshStart(db: D1Database, householdId: string, id: string): Promise<FreshStart> {
	const row = await db
		.prepare('SELECT * FROM fresh_starts WHERE id = ? AND household_id = ?')
		.bind(id, householdId)
		.first<FreshStart>();
	if (!row) throw new FreshStartError('not_found', 404, 'Not found.');
	return row;
}

async function loadCadence(
	db: D1Database,
	householdId: string
): Promise<{ cadence: HarbourCadence; harbourDay: string; cycleBudget: number }> {
	const s = await db
		.prepare('SELECT harbour_cadence, harbour_day, cycle_budget_paise FROM settings WHERE user_id = ?')
		.bind(householdId)
		.first<{ harbour_cadence: HarbourCadence; harbour_day: string; cycle_budget_paise: number }>();
	return {
		cadence: s?.harbour_cadence ?? 'monthly',
		harbourDay: s?.harbour_day ?? 'sunday',
		cycleBudget: s?.cycle_budget_paise ?? 0
	};
}

function validateStartDate(startDate: string, cycleStart: string): void {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(Date.parse(`${startDate}T00:00:00Z`))) {
		throw new FreshStartError('bad_date', 400, 'Pick a valid start date.');
	}
	// Reject impossible dates like 2026-02-31 that Date normalises.
	if (new Date(`${startDate}T00:00:00Z`).toISOString().slice(0, 10) !== startDate) {
		throw new FreshStartError('bad_date', 400, 'Pick a valid start date.');
	}
	if (startDate > todayIst()) {
		throw new FreshStartError('future_date', 400, 'A fresh start cannot begin in the future. Pick today or earlier.');
	}
	if (startDate < cycleStart) {
		throw new FreshStartError(
			'before_cycle',
			400,
			`Pick ${formatShortDay(cycleStart)} or later. That is when this cycle began.`
		);
	}
}

interface RecurringRow extends ScheduleRule {
	id: string;
	name: string;
	amount_paise: number;
	category_id: string | null;
	last_posted_at: string | null;
	skipped_occurrences: number;
	purged_occurrences: number;
	is_active: number;
}

// ── Preview ───────────────────────────────────────────────────────────────────

export interface FreshStartPreview {
	start_date: string;
	cycle_start: string;
	entries: number;
	to_sort: number;
	open_cycles: number;
	recurring_count: number;
	members: number;
	moving_forward: number;
}

export async function previewFreshStart(
	db: D1Database,
	opts: { householdId: string; userId: string; startDate: string }
): Promise<FreshStartPreview> {
	const account = await getDefaultAccount(db, opts.householdId);
	if (!account) throw new FreshStartError('no_account', 409, 'No ledger to reset.');
	const { cadence, harbourDay } = await loadCadence(db, opts.householdId);
	const cycle = computePeriod(cadence, harbourDay, istNow());
	validateStartDate(opts.startDate, cycle.start);
	const startInstant = istMidnight(opts.startDate);

	const row = await db
		.prepare(
			`SELECT
			   (SELECT COUNT(*) FROM transactions WHERE account_id = ?1 AND deleted_at IS NULL
			      AND julianday(occurred_at) < julianday(?2)) AS entries,
			   (SELECT COUNT(*) FROM transactions t JOIN categories c ON c.id = t.category_id
			      WHERE t.account_id = ?1 AND t.deleted_at IS NULL AND c.name = 'Uncategorized'
			      AND julianday(t.occurred_at) < julianday(?2)) AS to_sort,
			   (SELECT COUNT(*) FROM reconciliation_periods WHERE account_id = ?1 AND harboured_at IS NULL) AS open_cycles,
			   ((SELECT COUNT(*) FROM recurring_income WHERE household_id = ?3 AND deleted_at IS NULL AND is_active = 1)
			    + (SELECT COUNT(*) FROM recurring_expenses WHERE household_id = ?3 AND deleted_at IS NULL AND is_active = 1)) AS recurring_count,
			   (SELECT COUNT(*) FROM household_members WHERE household_id = ?3 AND user_id <> ?4) AS members,
			   (SELECT COUNT(*) FROM transactions WHERE account_id = ?1 AND deleted_at IS NULL
			      AND julianday(occurred_at) >= julianday(?2)) AS moving_forward`
		)
		.bind(account.id, startInstant, opts.householdId, opts.userId)
		.first<Omit<FreshStartPreview, 'start_date' | 'cycle_start'>>();

	return {
		start_date: opts.startDate,
		cycle_start: cycle.start,
		entries: row?.entries ?? 0,
		to_sort: row?.to_sort ?? 0,
		open_cycles: row?.open_cycles ?? 0,
		recurring_count: row?.recurring_count ?? 0,
		members: row?.members ?? 0,
		moving_forward: row?.moving_forward ?? 0
	};
}

// ── Reset ─────────────────────────────────────────────────────────────────────

async function resultFor(db: D1Database, fs: FreshStart): Promise<ResetResult> {
	const counts = await db
		.prepare(
			`SELECT
			   (SELECT COUNT(*) FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'moved') AS moved,
			   (SELECT COUNT(*) FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'generated') AS posted`
		)
		.bind(fs.id)
		.first<{ moved: number; posted: number }>();
	return {
		id: fs.id,
		start_date: fs.start_date,
		undo_until: fs.undo_until,
		archived_entry_count: fs.archived_entry_count,
		needs_opening_balance: fs.opening_balance_set_at === null,
		moved_count: counts?.moved ?? 0,
		posted_count: counts?.posted ?? 0
	};
}

export async function resetLedger(
	db: D1Database,
	opts: { householdId: string; userId: string; requestId: string; startDate: string }
): Promise<ResetResult> {
	const { householdId: hh, userId, requestId: fsId, startDate } = opts;

	// 1. Idempotency: the same request id returns the first result.
	const existing = await db.prepare('SELECT * FROM fresh_starts WHERE id = ?').bind(fsId).first<FreshStart>();
	if (existing) {
		if (existing.household_id !== hh) throw new FreshStartError('request_conflict', 409, 'That request id is taken.');
		return resultFor(db, existing);
	}

	// 2. Validate against the live ledger and cycle.
	const old = await getDefaultAccount(db, hh);
	if (!old) throw new FreshStartError('no_account', 409, 'No ledger to reset.');
	const { cadence, harbourDay } = await loadCadence(db, hh);
	const cycle = computePeriod(cadence, harbourDay, istNow());
	validateStartDate(startDate, cycle.start);

	const now = nowIso();
	const nowMs = Date.parse(now);
	const startInstant = istMidnight(startDate);
	const startMs = Date.parse(startInstant);
	const undoUntil = new Date(nowMs + UNDO_DAYS * 86_400_000).toISOString();
	const newAccountId = crypto.randomUUID();
	const archiveTo = addDaysYmd(startDate, -1);

	// 3. Plan every active recurring rule.
	const [incomeRes, expenseRes, incomeCat] = await Promise.all([
		db
			.prepare('SELECT * FROM recurring_income WHERE household_id = ? AND deleted_at IS NULL')
			.bind(hh)
			.all<RecurringRow>(),
		db
			.prepare('SELECT * FROM recurring_expenses WHERE household_id = ? AND deleted_at IS NULL')
			.bind(hh)
			.all<RecurringRow>(),
		db
			.prepare("SELECT id FROM categories WHERE household_id = ? AND name = 'Income' AND deleted_at IS NULL LIMIT 1")
			.bind(hh)
			.first<{ id: string }>()
	]);

	interface Planned {
		kind: 'income' | 'expense';
		rule: RecurringRow;
		skipped: number;
		posts: Array<{ id: string; date: string; at: string; amount: number; category: string }>;
		newNext: string;
		lastPost: string | null;
	}
	const planned: Planned[] = [];
	const rules: Array<['income' | 'expense', RecurringRow]> = [
		...((incomeRes.results ?? []).map((r) => ['income', r]) as Array<['income', RecurringRow]>),
		...((expenseRes.results ?? []).map((r) => ['expense', r]) as Array<['expense', RecurringRow]>)
	];
	for (const [kind, rule] of rules) {
		const paused = rule.is_active === 0;
		const category = rule.category_id ?? (kind === 'income' ? (incomeCat?.id ?? null) : null);
		if (!category && !paused) continue; // sync skips these too
		// Posts that an undone fresh start generated and soft deleted do not count toward the limit.
		const posted = await db
			.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND ${NOT_UNDONE_GENERATED}`)
			.bind(`${kind}:${rule.id}`)
			.first<{ n: number }>();
		// Occurrences an earlier fresh start skipped count toward the limit too.
		const postedCount = (posted?.n ?? 0) + (rule.skipped_occurrences ?? 0) + (rule.purged_occurrences ?? 0);
		// A paused rule only skips: a start after now turns every occurrence up to now into a skip.
		const plan = planFreshStart(rule, paused ? nowMs + 1 : startMs, nowMs, postedCount);
		if (plan.skipped === 0 && plan.toPost.length === 0) continue;
		planned.push({
			kind,
			rule,
			// A paused rule moves its schedule but uses up no payments (a moratorium ends on time).
			skipped: paused ? 0 : plan.skipped,
			posts: plan.toPost.map((p) => ({
				id: crypto.randomUUID(),
				date: p.date,
				at: p.at,
				amount: kind === 'income' ? rule.amount_paise : -rule.amount_paise,
				category: category as string
			})),
			newNext: plan.nextDueAt,
			lastPost: plan.toPost.length ? plan.toPost[plan.toPost.length - 1].at : null
		});
	}

	// 4. Build the batch.
	const GUARD = `EXISTS (SELECT 1 FROM fresh_starts WHERE id = ?1 AND new_account_id = ?2)`;
	const g = (sql: string, ...rest: unknown[]) => db.prepare(sql).bind(fsId, newAccountId, ...rest);
	const writes: D1PreparedStatement[] = [];

	// 1. The fresh start row. Inserts nothing when another reset already archived `old`.
	writes.push(
		db
			.prepare(
				`INSERT INTO fresh_starts
				   (id, household_id, started_by, start_date, archived_account_id, new_account_id,
				    archived_entry_count, archived_to_sort_count, archived_open_cycle_count, archived_settle_count,
				    archive_from, archive_to, created_at, undo_until)
				 SELECT ?1, ?2, ?3, ?4, a.id, ?5,
				   (SELECT COUNT(*) FROM transactions WHERE account_id = a.id AND deleted_at IS NULL
				      AND julianday(occurred_at) < julianday(?6)),
				   (SELECT COUNT(*) FROM transactions t JOIN categories c ON c.id = t.category_id
				      WHERE t.account_id = a.id AND t.deleted_at IS NULL AND c.name = 'Uncategorized'
				      AND julianday(t.occurred_at) < julianday(?6)),
				   (SELECT COUNT(*) FROM reconciliation_periods WHERE account_id = a.id AND harboured_at IS NULL),
				   (SELECT COUNT(*) FROM reconciliation_periods WHERE account_id = a.id AND harboured_at IS NOT NULL),
				   (SELECT MIN(occurred_at) FROM transactions WHERE account_id = a.id AND deleted_at IS NULL
				      AND julianday(occurred_at) < julianday(?6)),
				   ?7, ?8, ?9
				 FROM accounts a
				 WHERE a.id = ?10 AND a.household_id = ?2 AND a.archived_at IS NULL AND a.deleted_at IS NULL`
			)
			.bind(fsId, hh, userId, startDate, newAccountId, startInstant, archiveTo, now, undoUntil, old.id)
	);
	// 2. Archive the old ledger.
	writes.push(g(`UPDATE accounts SET archived_at = ?3, updated_at = ?3 WHERE id = ?4 AND ${GUARD}`, now, old.id));
	// 3. Open the new ledger.
	writes.push(
		g(
			`INSERT INTO accounts (id, user_id, household_id, name, currency, balance_paise, cycle_start_date, created_at, updated_at)
			 SELECT ?2, user_id, household_id, name, currency, 0, ?3, ?4, ?4 FROM accounts WHERE id = ?5 AND ${GUARD}`,
			startDate,
			sqlTime(now),
			old.id
		)
	);
	// 4. Remember which entries move forward (soft-deleted rows move too, so they stay consistent).
	writes.push(
		g(
			`INSERT INTO fresh_start_entries (fresh_start_id, transaction_id, role, prev_period_id)
			 SELECT ?1, id, 'moved', period_id FROM transactions
			 WHERE account_id = ?3 AND julianday(occurred_at) >= julianday(?4) AND ${GUARD}`,
			old.id,
			startInstant
		)
	);
	// 5. Move them.
	writes.push(
		g(
			`UPDATE transactions SET account_id = ?2, period_id = NULL
			 WHERE id IN (SELECT transaction_id FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'moved')
			   AND ${GUARD}`
		)
	);
	// 6. The new ledger's first cycle uses the computed cycle start, so no duplicate period appears later.
	writes.push(
		g(
			`INSERT INTO reconciliation_periods (account_id, period_start, period_end, cadence, opening_balance_paise)
			 SELECT ?2, ?3, ?4, ?5, 0 WHERE ${GUARD}`,
			cycle.start,
			cycle.end,
			cadence
		)
	);
	// 6b. Bills already paid this cycle stay paid. transaction_id is kept only when that entry moved to the new ledger; otherwise NULL so a later purge of the archive does not unlock them.
	writes.push(
		g(
			`INSERT OR IGNORE INTO obligation_settlements (obligation_id, period_id, transaction_id, settled_at)
			 SELECT s.obligation_id,
			   (SELECT id FROM reconciliation_periods WHERE account_id = ?2 AND period_start = ?3),
			   CASE WHEN s.transaction_id IN (SELECT transaction_id FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'moved')
			        THEN s.transaction_id END, s.settled_at
			 FROM obligation_settlements s JOIN reconciliation_periods op ON op.id = s.period_id
			 WHERE op.account_id = ?4 AND op.period_start = ?3 AND ${GUARD}`,
			cycle.start,
			old.id
		)
	);
	// 7. Expense rules follow the active ledger.
	writes.push(g(`UPDATE recurring_expenses SET account_id = ?2 WHERE account_id = ?3 AND ${GUARD}`, old.id));

	// 8 to 10. Recurring rules: snapshot, move the schedule, post start-to-now occurrences.
	for (const p of planned) {
		const tbl = p.kind === 'income' ? 'recurring_income' : 'recurring_expenses';
		const newLast = p.lastPost ?? p.rule.last_posted_at;
		writes.push(
			g(
				`INSERT INTO fresh_start_recurring
				   (fresh_start_id, kind, recurring_id, prev_next_due_at, prev_last_posted_at, prev_skipped, new_next_due_at, new_last_posted_at)
				 SELECT ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9
				 WHERE ${GUARD} AND EXISTS (SELECT 1 FROM ${tbl} WHERE id = ?4 AND next_due_at = ?5)`,
				p.kind,
				p.rule.id,
				p.rule.next_due_at,
				p.rule.last_posted_at,
				p.rule.skipped_occurrences ?? 0,
				p.newNext,
				newLast
			)
		);
		writes.push(
			g(
				`UPDATE ${tbl}
				 SET next_due_at = ?3, skipped_occurrences = skipped_occurrences + ?4, last_posted_at = ?5
				 WHERE id = ?6 AND next_due_at = ?7 AND ${GUARD}`,
				p.newNext,
				p.skipped,
				newLast,
				p.rule.id,
				p.rule.next_due_at
			)
		);
	}
	for (const kind of ['income', 'expense'] as const) {
		const posts = planned
			.filter((p) => p.kind === kind)
			.flatMap((p) => p.posts.map((post) => ({ ...post, rule: p.rule, newNext: p.newNext })));
		for (let i = 0; i < posts.length; i += POST_CHUNK) {
			const chunk = posts.slice(i, i + POST_CHUNK);
			const values = chunk.map(() => '(?,?,?,?,?,?,?)').join(',');
			const binds: unknown[] = [];
			for (const c of chunk) binds.push(c.id, c.rule.id, c.category, c.amount, c.rule.name, c.at, c.newNext);
			const tbl = kind === 'income' ? 'recurring_income' : 'recurring_expenses';
			writes.push(
				db
					.prepare(
						`WITH v(id, rid, cat, amt, descr, occ, nxt) AS (VALUES ${values})
						 INSERT INTO transactions
						   (id, account_id, category_id, amount_paise, description, occurred_at, entered_at, source, is_recurring_sync, recurring_source)
						 SELECT v.id, ?, v.cat, v.amt, v.descr, v.occ, ?, 'tap', 1, '${kind}:' || v.rid FROM v
						 WHERE EXISTS (SELECT 1 FROM ${tbl} WHERE id = v.rid AND next_due_at = v.nxt)
						   AND EXISTS (SELECT 1 FROM fresh_starts WHERE id = ? AND new_account_id = ?)`
					)
					.bind(...binds, newAccountId, sqlTime(now), fsId, newAccountId)
			);
		}
		for (let i = 0; i < posts.length; i += ID_CHUNK) {
			const ids = posts.slice(i, i + ID_CHUNK).map((p) => p.id);
			writes.push(
				db
					.prepare(
						`WITH v(id) AS (VALUES ${ids.map(() => '(?)').join(',')})
						 INSERT INTO fresh_start_entries (fresh_start_id, transaction_id, role, prev_period_id)
						 SELECT ?, v.id, 'generated', NULL FROM v
						 WHERE EXISTS (SELECT 1 FROM transactions WHERE id = v.id)
						   AND EXISTS (SELECT 1 FROM fresh_starts WHERE id = ? AND new_account_id = ?)`
					)
					.bind(...ids, fsId, fsId, newAccountId)
			);
		}
	}
	// 11. Event for the metrics funnel.
	writes.push(g(`INSERT INTO app_events (user_id, name) SELECT ?3, 'fresh_start' WHERE ${GUARD}`, userId));

	if (writes.length > MAX_BATCH_STATEMENTS) {
		throw new FreshStartError(
			'too_many_rules',
			409,
			'You have too many recurring items for one step. Pause some, then try again.'
		);
	}

	// 5. Run it. A replayed id fails on the primary key; treat that as the first call's result.
	try {
		await db.batch(writes);
	} catch (e) {
		const again = await db.prepare('SELECT * FROM fresh_starts WHERE id = ?').bind(fsId).first<FreshStart>();
		if (again && again.household_id === hh) return resultFor(db, again);
		throw e;
	}

	const created = await db.prepare('SELECT * FROM fresh_starts WHERE id = ?').bind(fsId).first<FreshStart>();
	if (!created) {
		throw new FreshStartError('already_reset', 409, 'This ledger was just reset on another device. Refresh.');
	}
	return resultFor(db, created);
}

// ── Opening balance ───────────────────────────────────────────────────────────

export async function setOpeningBalance(
	db: D1Database,
	opts: { householdId: string; freshStartId: string; balancePaise: number }
): Promise<{ opening_balance_paise: number }> {
	const fs = await loadFreshStart(db, opts.householdId, opts.freshStartId);
	if (fs.purged_at || fs.undone_at) throw new FreshStartError('not_active', 409, 'This fresh start was undone.');

	const now = nowIso();
	// The bank balance already includes every entry up to now, so subtract them to get the opening.
	// The subtraction runs inside each UPDATE, so an entry added mid-request cannot skew it.
	const OPENING = `?2 - (SELECT COALESCE(SUM(amount_paise), 0) FROM transactions
		WHERE account_id = ?3 AND deleted_at IS NULL AND julianday(occurred_at) <= julianday(?5))`;

	const G = `EXISTS (SELECT 1 FROM fresh_starts f WHERE f.id = ?1 AND f.undone_at IS NULL AND f.purged_at IS NULL
		AND ${IS_LATEST_LIVE('f')} AND NOT ${NEW_ACCOUNT_SETTLED('f')})`;
	const first = `period_start = (SELECT MIN(period_start) FROM reconciliation_periods WHERE account_id = ?3)`;
	const res = await db.batch([
		// Only the new ledger's first cycle: a later cycle's opening is not this balance's to rewrite.
		db
			.prepare(
				`UPDATE reconciliation_periods SET opening_balance_paise = ${OPENING}
				 WHERE account_id = ?3 AND harboured_at IS NULL AND ${first} AND ${G}`
			)
			.bind(fs.id, opts.balancePaise, fs.new_account_id, sqlTime(now), now),
		db
			.prepare(`UPDATE accounts SET balance_paise = ${OPENING}, updated_at = ?4 WHERE id = ?3 AND ${G}`)
			.bind(fs.id, opts.balancePaise, fs.new_account_id, sqlTime(now), now),
		db.prepare(`UPDATE fresh_starts SET opening_balance_set_at = ?2 WHERE id = ?1 AND ${G}`).bind(fs.id, now)
	]);

	// The guard failed (settled, undone or superseded between the check and the write): nothing changed.
	if (!res.every((r) => (r.meta?.changes ?? 0) >= 1)) {
		const after = await loadFreshStart(db, opts.householdId, opts.freshStartId);
		if (after.undone_at || after.purged_at) throw new FreshStartError('not_active', 409, 'This fresh start was undone.');
		throw new FreshStartError(
			'settled',
			409,
			"You've settled since your fresh start, so the opening balance is locked. Use Settle to correct it."
		);
	}
	const stored = await db
		.prepare('SELECT balance_paise FROM accounts WHERE id = ?')
		.bind(fs.new_account_id)
		.first<{ balance_paise: number }>();
	return { opening_balance_paise: stored?.balance_paise ?? 0 };
}

// ── Undo ──────────────────────────────────────────────────────────────────────

interface SnapshotRow {
	kind: 'income' | 'expense';
	recurring_id: string;
	prev_next_due_at: string | null;
	prev_last_posted_at: string | null;
	prev_skipped: number;
	new_next_due_at: string | null;
	new_last_posted_at: string | null;
}

export async function undoFreshStart(
	db: D1Database,
	opts: { householdId: string; freshStartId: string }
): Promise<{ id: string; restored_account_id: string }> {
	const fs = await loadFreshStart(db, opts.householdId, opts.freshStartId);
	const now = nowIso();

	if (fs.purged_at) throw new FreshStartError('purged', 409, 'That archive was deleted, so it cannot be undone.');
	if (fs.undone_at) throw new FreshStartError('already_undone', 409, 'This fresh start was already undone.');
	if (fs.undo_until <= now) {
		throw new FreshStartError('expired', 409, 'The 14 days to undo are over. Your old entries are safe in Past cycles.');
	}
	const newer = await db
		.prepare(`SELECT 1 FROM fresh_starts f WHERE f.id = ? AND NOT ${IS_LATEST_LIVE('f')}`)
		.bind(fs.id)
		.first();
	if (newer) throw new FreshStartError('newer_reset', 409, 'You started fresh again since. Undo that one first.');
	const settled = await db
		.prepare(`SELECT 1 FROM fresh_starts f WHERE f.id = ? AND ${NEW_ACCOUNT_SETTLED('f')}`)
		.bind(fs.id)
		.first();
	if (settled) {
		throw new FreshStartError(
			'settled',
			409,
			"You've settled since your fresh start, so undo is closed. Your old entries are safe in Past cycles."
		);
	}

	const { cadence, harbourDay } = await loadCadence(db, opts.householdId);
	const cycle = computePeriod(cadence, harbourDay, istNow());
	const { results: snaps } = await db
		.prepare('SELECT * FROM fresh_start_recurring WHERE fresh_start_id = ?')
		.bind(fs.id)
		.all<SnapshotRow>();

	const stamp = now;
	const U = `EXISTS (SELECT 1 FROM fresh_starts WHERE id = ?1 AND undone_at = ?2)`;
	const w = (sql: string, ...rest: unknown[]) => db.prepare(sql).bind(fs.id, stamp, ...rest);
	const writes: D1PreparedStatement[] = [
		// 1. Claim the undo. Fails closed on every rule above, now as a race guard.
		db
			.prepare(
				`UPDATE fresh_starts SET undone_at = ?2
				 WHERE id = ?1 AND household_id = ?3 AND undone_at IS NULL AND purged_at IS NULL AND undo_until > ?2
				   AND ${IS_LATEST_LIVE('fresh_starts')} AND NOT ${NEW_ACCOUNT_SETTLED('fresh_starts')}
					   AND EXISTS (SELECT 1 FROM accounts WHERE id = fresh_starts.new_account_id AND archived_at IS NULL AND deleted_at IS NULL)`
			)
			.bind(fs.id, stamp, opts.householdId),
		// 1b. The old ledger's current cycle, created only once the undo is claimed.
		w(
			`INSERT OR IGNORE INTO reconciliation_periods (account_id, period_start, period_end, cadence, opening_balance_paise)
			 SELECT ?3, ?4, ?5, ?6, balance_paise FROM accounts WHERE id = ?3 AND ${U}`,
			fs.archived_account_id,
			cycle.start,
			cycle.end,
			cadence
		),
		// 2. Generated posts: soft delete, never hard delete.
		w(
			`UPDATE transactions SET deleted_at = ?3
			 WHERE deleted_at IS NULL AND id IN (SELECT transaction_id FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'generated')
			   AND ${U}`,
			stamp
		),
		// 3. Everything in the new ledger goes back; moved rows get their old period back.
		w(
			`UPDATE transactions SET
			   account_id = ?3,
			   period_id = (SELECT e.prev_period_id FROM fresh_start_entries e
			                WHERE e.fresh_start_id = ?1 AND e.transaction_id = transactions.id AND e.role = 'moved')
			 WHERE account_id = ?4 AND ${U}`,
			fs.archived_account_id,
			fs.new_account_id
		),
		// 3b. An old-cycle settlement for a moved entry whose new-cycle copy is gone (un-marked, entry
		// deleted) is stale: drop it so it cannot point at a deleted entry. Step 4 then moves any
		// new-cycle settlement without a UNIQUE clash.
		w(
			`DELETE FROM obligation_settlements
			 WHERE period_id IN (SELECT id FROM reconciliation_periods WHERE account_id = ?3)
			   AND transaction_id IN (SELECT transaction_id FROM fresh_start_entries WHERE fresh_start_id = ?1 AND role = 'moved')
			   AND NOT EXISTS (SELECT 1 FROM obligation_settlements s2 JOIN reconciliation_periods p2 ON p2.id = s2.period_id
			                   WHERE p2.account_id = ?4 AND s2.transaction_id = obligation_settlements.transaction_id)
			   AND ${U}`,
			fs.archived_account_id,
			fs.new_account_id
		),
		// 4. Bills paid in the new ledger stay paid, in the old ledger's period of the same cycle (never
		// the current one: after a rollover that would mark last cycle's bills paid this cycle). A mark
		// with no matching old period stays on the retired ledger.
		w(
			`UPDATE OR IGNORE obligation_settlements
			 SET period_id = (SELECT o.id FROM reconciliation_periods o JOIN reconciliation_periods n ON n.period_start = o.period_start
			                  WHERE n.id = obligation_settlements.period_id AND o.account_id = ?3)
			 WHERE period_id IN (SELECT id FROM reconciliation_periods WHERE account_id = ?4)
			   AND EXISTS (SELECT 1 FROM reconciliation_periods o JOIN reconciliation_periods n ON n.period_start = o.period_start
			               WHERE n.id = obligation_settlements.period_id AND o.account_id = ?3)
			   AND ${U}`,
			fs.archived_account_id,
			fs.new_account_id
		)
	];
	// 5. Recurring rules: restore only when no sync has posted since the reset.
	for (const s of snaps ?? []) {
		const tbl = s.kind === 'income' ? 'recurring_income' : 'recurring_expenses';
		writes.push(
			w(
				`UPDATE ${tbl} SET next_due_at = ?3, last_posted_at = ?4, skipped_occurrences = ?5
				 WHERE id = ?6 AND next_due_at IS ?7 AND last_posted_at IS ?8 AND ${U}`,
				s.prev_next_due_at,
				s.prev_last_posted_at,
				s.prev_skipped,
				s.recurring_id,
				s.new_next_due_at,
				s.new_last_posted_at
			)
		);
	}
	writes.push(
		// 6. Expense rules point back at the old ledger.
		w(`UPDATE recurring_expenses SET account_id = ?3 WHERE account_id = ?4 AND ${U}`, fs.archived_account_id, fs.new_account_id),
		// 7. Reopen the old ledger, retire the new one.
		w(`UPDATE accounts SET archived_at = NULL WHERE id = ?3 AND ${U}`, fs.archived_account_id),
		w(`UPDATE accounts SET deleted_at = ?3, archived_at = ?3 WHERE id = ?4 AND ${U}`, stamp, fs.new_account_id),
		// 8. Event.
		w(`INSERT INTO app_events (user_id, name) SELECT started_by, 'fresh_start_undo' FROM fresh_starts WHERE id = ?1 AND undone_at = ?2`)
	);
	if (writes.length > MAX_BATCH_STATEMENTS) {
		throw new FreshStartError('too_many_rules', 409, 'Too many recurring items to undo in one step. Contact support.');
	}
	const res = await db.batch(writes);
	if ((res[0].meta?.changes ?? 0) !== 1) {
		throw new FreshStartError('not_undoable', 409, 'This fresh start can no longer be undone.');
	}
	return { id: fs.id, restored_account_id: fs.archived_account_id };
}

// ── Past cycles ───────────────────────────────────────────────────────────────

export async function listPastCycles(db: D1Database, householdId: string): Promise<FreshStart[]> {
	const { results } = await db
		.prepare(
			`SELECT * FROM fresh_starts WHERE household_id = ? AND undone_at IS NULL AND purged_at IS NULL
			 ORDER BY created_at DESC, rowid DESC`
		)
		.bind(householdId)
		.all<FreshStart>();
	return results ?? [];
}

export interface PastCycle {
	fresh_start: FreshStart & { can_undo: boolean };
	totals: Array<{ category_id: string; name: string; expense_paise: number; income_paise: number; entries: number }>;
	months: Array<{ month: string; expense_paise: number; income_paise: number; entries: number }>;
	settles: Array<{ period_start: string; period_end: string; closing_balance_paise: number | null; harboured_at: string }>;
}

export async function getPastCycle(db: D1Database, householdId: string, id: string): Promise<PastCycle> {
	const fs = await loadFreshStart(db, householdId, id);
	if (fs.purged_at || fs.undone_at) throw new FreshStartError('not_found', 404, 'Not found.');
	const acc = fs.archived_account_id;
	const now = nowIso();

	const [totals, months, settles, undoable] = await Promise.all([
		db
			.prepare(
				`SELECT t.category_id, c.name,
				   COALESCE(SUM(CASE WHEN t.amount_paise < 0 THEN -t.amount_paise ELSE 0 END), 0) AS expense_paise,
				   COALESCE(SUM(CASE WHEN t.amount_paise > 0 THEN t.amount_paise ELSE 0 END), 0) AS income_paise,
				   COUNT(*) AS entries
				 FROM transactions t JOIN categories c ON c.id = t.category_id
				 WHERE t.account_id = ? AND t.deleted_at IS NULL
				 GROUP BY t.category_id, c.name ORDER BY expense_paise DESC`
			)
			.bind(acc)
			.all<PastCycle['totals'][number]>(),
		db
			.prepare(
				`SELECT substr(occurred_at, 1, 7) AS month,
				   COALESCE(SUM(CASE WHEN amount_paise < 0 THEN -amount_paise ELSE 0 END), 0) AS expense_paise,
				   COALESCE(SUM(CASE WHEN amount_paise > 0 THEN amount_paise ELSE 0 END), 0) AS income_paise,
				   COUNT(*) AS entries
				 FROM transactions WHERE account_id = ? AND deleted_at IS NULL
				 GROUP BY month ORDER BY month DESC`
			)
			.bind(acc)
			.all<PastCycle['months'][number]>(),
		db
			.prepare(
				`SELECT period_start, period_end, closing_balance_paise, harboured_at FROM reconciliation_periods
				 WHERE account_id = ? AND harboured_at IS NOT NULL ORDER BY period_start DESC`
			)
			.bind(acc)
			.all<PastCycle['settles'][number]>(),
		db
			.prepare(
				`SELECT 1 FROM fresh_starts f WHERE f.id = ? AND f.undo_until > ? AND ${IS_LATEST_LIVE('f')}
				 AND NOT ${NEW_ACCOUNT_SETTLED('f')}`
			)
			.bind(fs.id, now)
			.first()
	]);

	return {
		fresh_start: { ...fs, can_undo: !!undoable },
		totals: totals.results ?? [],
		months: months.results ?? [],
		settles: settles.results ?? []
	};
}

/** The archived ledger's account id, only for a live fresh start of this household (used by export). */
export async function archivedAccountFor(db: D1Database, householdId: string, id: string): Promise<string> {
	const fs = await loadFreshStart(db, householdId, id);
	if (fs.purged_at || fs.undone_at) throw new FreshStartError('not_found', 404, 'Not found.');
	return fs.archived_account_id;
}

// ── Permanent delete of one archive ───────────────────────────────────────────

export async function purgeArchive(
	db: D1Database,
	opts: { householdId: string; freshStartId: string }
): Promise<{ id: string }> {
	const fs = await loadFreshStart(db, opts.householdId, opts.freshStartId);
	if (fs.purged_at) throw new FreshStartError('not_found', 404, 'Not found.');
	if (fs.undone_at) throw new FreshStartError('not_archived', 409, 'That ledger is active again, so it is not an archive.');

	const old = fs.archived_account_id;
	const now = nowIso();
	const LIVE = `EXISTS (SELECT 1 FROM fresh_starts WHERE id = ?1 AND household_id = ?2 AND undone_at IS NULL AND purged_at IS NULL)`;
	const w = (sql: string, ...rest: unknown[]) => db.prepare(sql).bind(fs.id, opts.householdId, ...rest);
	const res = await db.batch([
		w(
			`DELETE FROM obligation_settlements
			 WHERE (period_id IN (SELECT id FROM reconciliation_periods WHERE account_id = ?3)
			     OR transaction_id IN (SELECT id FROM transactions WHERE account_id = ?3)) AND ${LIVE}`,
			old
		),
		...(['income', 'expense'] as const).map((kind) => {
			const tbl = kind === 'income' ? 'recurring_income' : 'recurring_expenses';
			return w(
				`UPDATE ${tbl} SET purged_occurrences = purged_occurrences + (
				   SELECT COUNT(*) FROM transactions t
				   WHERE t.account_id = ?3 AND t.recurring_source = '${kind}:' || ${tbl}.id
				     AND t.id NOT IN (SELECT e.transaction_id FROM fresh_start_entries e JOIN fresh_starts f ON f.id = e.fresh_start_id
				                      WHERE e.role = 'generated' AND f.undone_at IS NOT NULL))
				 WHERE household_id = ?2 AND ${LIVE}`,
				old
			);
		}),
		w(`DELETE FROM transactions WHERE account_id = ?3 AND ${LIVE}`, old),
		w(`DELETE FROM reconciliation_periods WHERE account_id = ?3 AND ${LIVE}`, old),
		w(`DELETE FROM fresh_start_entries WHERE fresh_start_id = ?1 AND ${LIVE}`),
		w(`DELETE FROM fresh_start_recurring WHERE fresh_start_id = ?1 AND ${LIVE}`),
		w(`DELETE FROM accounts WHERE id = ?3 AND household_id = ?2 AND archived_at IS NOT NULL AND ${LIVE}`, old),
		w(`UPDATE fresh_starts SET purged_at = ?3 WHERE id = ?1 AND household_id = ?2 AND undone_at IS NULL AND purged_at IS NULL`, now)
	]);

	if ((res[res.length - 1].meta?.changes ?? 0) !== 1) {
		throw new FreshStartError('not_archived', 409, 'That archive could not be deleted. Refresh and try again.');
	}
	return { id: fs.id };
}

// ── Welcome back ──────────────────────────────────────────────────────────────

/** IST calendar day of a stored timestamp ('YYYY-MM-DD HH:MM:SS' UTC or ISO). */
function istDayOf(stored: string): string {
	const iso = stored.includes('T') ? stored : `${stored.replace(' ', 'T')}Z`;
	const ms = /[zZ]|[+-]\d\d:\d\d$/.test(iso) ? Date.parse(iso) : Date.parse(`${iso}Z`);
	return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export async function welcomeBackState(
	db: D1Database,
	opts: { householdId: string; userId: string }
): Promise<{ show: boolean; days_since_entry: number | null }> {
	const account: Account | null = await getDefaultAccount(db, opts.householdId);
	if (!account) return { show: false, days_since_entry: null };

	const [last, recentReset, settings] = await Promise.all([
		db
			.prepare(
				`SELECT MAX(entered_at) AS last_at FROM transactions
				 WHERE account_id = ? AND deleted_at IS NULL AND entered_by IS NOT NULL`
			)
			.bind(account.id)
			.first<{ last_at: string | null }>(),
		db
			.prepare(
				`SELECT 1 FROM fresh_starts WHERE household_id = ? AND undone_at IS NULL AND created_at > ? LIMIT 1`
			)
			.bind(opts.householdId, new Date(Date.now() - WELCOME_BACK_DAYS * 86_400_000).toISOString())
			.first(),
		db
			.prepare('SELECT welcome_back_dismissed_at FROM settings WHERE user_id = ?')
			.bind(opts.userId)
			.first<{ welcome_back_dismissed_at: string | null }>()
	]);

	if (!last?.last_at) return { show: false, days_since_entry: null };
	const days = daysBetween(istDayOf(last.last_at), todayIst());
	if (days < WELCOME_BACK_DAYS || recentReset) return { show: false, days_since_entry: days };

	const dismissed = settings?.welcome_back_dismissed_at ?? null;
	const lastMs = Date.parse(last.last_at.includes('T') ? last.last_at : `${last.last_at.replace(' ', 'T')}Z`);
	const dismissedMs = dismissed ? Date.parse(dismissed) : null;
	return { show: dismissedMs === null || dismissedMs < lastMs, days_since_entry: days };
}

export async function dismissWelcomeBack(db: D1Database, userId: string): Promise<void> {
	await db
		.prepare('UPDATE settings SET welcome_back_dismissed_at = ? WHERE user_id = ?')
		.bind(nowIso(), userId)
		.run();
}
