import { istNow, todayIst, addDaysYmd } from '$lib/time/ist';
import type { ReconciliationPeriod, AccountSummary, HarbourCadence, RunwaySummary } from '$lib/types';

// ── Date helpers (local, not UTC, so period boundaries match the user's day) ───
// occurred_at is stored with IST offset (+05:30) so the date portion of the
// ISO string matches the user's calendar day. Period boundaries are YYYY-MM-DD
// strings; D1's lexicographic comparison is therefore exact for IST users.

function ymdLocal(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

function mondayOf(date: Date): Date {
	const d = new Date(date);
	const day = d.getDay(); // 0 = Sun
	const diff = day === 0 ? -6 : 1 - day;
	d.setDate(d.getDate() + diff);
	d.setHours(0, 0, 0, 0);
	return d;
}

/** Day after the given 'YYYY-MM-DD', as 'YYYY-MM-DD'. Used as an exclusive upper bound. */
export function nextDay(ymd: string): string {
	const d = new Date(`${ymd}T00:00:00`);
	d.setDate(d.getDate() + 1);
	return ymdLocal(d);
}

/** 'YYYY-MM-DD HH:MM:SS' in UTC, the shape of SQLite's datetime('now'). Bind this instead of SQL 'now'. */
export function sqlDateTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Money carried into a cycle that starts at `xStart` (SQL expressions, e.g. '?1', 'rp.period_start').
 * A settled earlier cycle carries its confirmed closing plus anything logged into its window after the
 * seal; an open one carries its opening plus everything in its window. NULL when no earlier cycle exists.
 * One level only: two unsettled cycles in a row are rebased in order by amnesty.
 */
export function carrySql(acct: string, xStart: string): string {
	return `(SELECT CASE WHEN p.harboured_at IS NOT NULL THEN p.closing_balance_paise
	             ELSE p.opening_balance_paise
	                  + (SELECT COALESCE(SUM(t.amount_paise), 0) FROM transactions t
	                      WHERE t.account_id = p.account_id AND t.deleted_at IS NULL AND t.period_id = p.id)
	        END
	        + (SELECT COALESCE(SUM(t.amount_paise), 0) FROM transactions t
	            WHERE t.account_id = p.account_id AND t.deleted_at IS NULL AND t.period_id IS NULL
	              AND t.occurred_at >= p.period_start AND t.occurred_at < ${xStart})
	   FROM reconciliation_periods p
	  WHERE p.account_id = ${acct} AND p.period_start < ${xStart}
	  ORDER BY p.period_start DESC LIMIT 1)`;
}

/** Opening of a cycle row aliased `rp`: open cycles follow the carry, sealed ones keep their stored opening. */
const effectiveOpeningSql = `(CASE WHEN rp.harboured_at IS NULL
	THEN COALESCE(${carrySql('rp.account_id', 'rp.period_start')}, rp.opening_balance_paise)
	ELSE rp.opening_balance_paise END)`;

export function computePeriod(
	cadence: HarbourCadence,
	harbourDay: string,
	now: Date
): { start: string; end: string } {
	if (cadence === 'monthly') {
		// Resolve the payday day-of-month for a given month from the anchor:
		//  'last_working_day' | 'first_working_day' | a specific day (1-31, clamped).
		// Working-day anchors skip Sat/Sun so the cycle lands on a real payday.
		const boundaryDom = (yy: number, mm: number): number | null => {
			const total = new Date(yy, mm + 1, 0).getDate();
			const isWeekend = (d: number) => {
				const w = new Date(yy, mm, d).getDay();
				return w === 0 || w === 6;
			};
			if (harbourDay === 'last_working_day') {
				let d = total;
				while (isWeekend(d)) d--;
				return d;
			}
			if (harbourDay === 'first_working_day') {
				let d = 1;
				while (isWeekend(d)) d++;
				return d;
			}
			const n = parseInt(harbourDay, 10);
			if (!isNaN(n) && n >= 1 && n <= 31) return Math.min(n, total);
			return null; // not a payday anchor → calendar month
		};

		const y = now.getFullYear();
		const m = now.getMonth();
		const today = now.getDate();
		const thisDom = boundaryDom(y, m);

		if (thisDom !== null) {
			// If today is before this month's payday, we're still in last month's period.
			const prev = today < thisDom;
			const startY = prev ? (m === 0 ? y - 1 : y) : y;
			const startM = prev ? (m === 0 ? 11 : m - 1) : m;
			const startDom = boundaryDom(startY, startM)!;
			const start = new Date(startY, startM, startDom);
			// End = day before the next month's payday.
			const nextY = startM === 11 ? startY + 1 : startY;
			const nextM = startM === 11 ? 0 : startM + 1;
			const end = new Date(nextY, nextM, boundaryDom(nextY, nextM)! - 1);
			return { start: ymdLocal(start), end: ymdLocal(end) };
		}

		// Default: calendar month (1st to last day).
		const start = new Date(now.getFullYear(), now.getMonth(), 1);
		const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
		return { start: ymdLocal(start), end: ymdLocal(end) };
	}
	const blockDays = cadence === 'fortnightly' ? 14 : 7;
	const monday = mondayOf(now);
	if (cadence === 'fortnightly') {
		// Anchor fortnights to a fixed Monday epoch so the blocks are stable week to week.
		const epoch = new Date(2024, 0, 1); // Mon 2024-01-01 (local)
		const weeks = Math.floor((monday.getTime() - epoch.getTime()) / (7 * 86400000));
		if (weeks % 2 === 1) monday.setDate(monday.getDate() - 7);
	}
	const end = new Date(monday);
	end.setDate(end.getDate() + blockDays - 1);
	return { start: ymdLocal(monday), end: ymdLocal(end) };
}

/**
 * Return the current open period for an account, creating it if it doesn't exist.
 * The opening_balance_paise of a new period is the carry from the cycle before it (DATA-04),
 * or the account balance when there is no earlier cycle (first cycle of a ledger).
 */
export async function getOrCreateCurrentPeriod(
	db: D1Database,
	account_id: string,
	cadence: HarbourCadence,
	harbourDay = 'sunday'
): Promise<ReconciliationPeriod> {
	const { start, end } = computePeriod(cadence, harbourDay, istNow());

	// One round trip: insert-if-absent (opening carried from the earlier cycle, else the account),
	// then read the row back. D1 batch runs these as a sequential transaction.
	const [, selectRes] = await db.batch<ReconciliationPeriod>([
		db
			.prepare(
				`INSERT OR IGNORE INTO reconciliation_periods
				   (account_id, period_start, period_end, cadence, opening_balance_paise)
				 VALUES (?1, ?2, ?3, ?4, COALESCE(${carrySql('?1', '?2')}, (SELECT balance_paise FROM accounts WHERE id = ?1)))`
			)
			.bind(account_id, start, end, cadence),
		db
			.prepare('SELECT * FROM reconciliation_periods WHERE account_id = ? AND period_start = ?')
			.bind(account_id, start)
	]);

	const period = selectRes.results?.[0];
	if (!period) throw new Error('getOrCreateCurrentPeriod: upsert returned no row');

	// Self-heal a stale boundary, same as getAccountSummary: if this open period
	// was created under a different cadence or harbour day, its stored end is
	// wrong. Every caller (dashboard, insights, budgets) must see the SAME
	// window, or their numbers silently disagree.
	if (period.harboured_at === null && (period.period_end !== end || period.cadence !== cadence)) {
		await db
			.prepare(
				'UPDATE reconciliation_periods SET period_end = ?, cadence = ? WHERE id = ? AND harboured_at IS NULL'
			)
			.bind(end, cadence, period.id)
			.run();
		period.period_end = end;
		period.cadence = cadence;
	}
	return period;
}

/**
 * Recent settled cycles, newest first. Used to group ledger history on the
 * dashboard under per-cycle collapsible bars.
 */
export async function listRecentClosedPeriods(
	db: D1Database,
	account_id: string,
	limit = 6
): Promise<Array<Pick<ReconciliationPeriod, 'id' | 'period_start' | 'period_end'>>> {
	const { results } = await db
		.prepare(
			`SELECT id, period_start, period_end FROM reconciliation_periods
			 WHERE account_id = ? AND harboured_at IS NOT NULL
			 ORDER BY period_start DESC LIMIT ?`
		)
		.bind(account_id, limit)
		.all<Pick<ReconciliationPeriod, 'id' | 'period_start' | 'period_end'>>();
	return results ?? [];
}

/** Settling a past cycle again would rewind the balance to an old figure. */
export class PastCycleSettledError extends Error {
	constructor() {
		super('harbourPeriod: a newer cycle exists; settle that one instead');
	}
}

/** Stale or lost claim: someone else settled this cycle first. -> 409 settle_conflict */
export class SettleConflictError extends Error {
	constructor() {
		super('harbourPeriod: this cycle was settled by someone else');
	}
}

/** Outside the grace window, a newer cycle is settled, or too many newer cycles. -> 409 not_settleable */
export class NotSettleableError extends Error {
	constructor() {
		super('harbourPeriod: this cycle can no longer be settled; settle the current one');
	}
}

/** Days after a cycle ends during which Settle still targets it (D-Q03a). Shorter than the cycle. */
export const SETTLE_GRACE_DAYS: Record<HarbourCadence, number> = { weekly: 3, fortnightly: 7, monthly: 7 };

type CycleRow = ReconciliationPeriod;

/** Guard: the statement only acts if this batch holds the claim on the target cycle. */
const CLAIM_GUARD = (target: string, token: string) =>
	`EXISTS (SELECT 1 FROM reconciliation_periods g WHERE g.id = ${target} AND g.settle_claim = ${token})`;

/**
 * Statements 2a to 2c: seal one older open cycle at Keel's count. `oNext` is the start of the row
 * after it (the next older cycle, or the cycle being settled), so entries in a gap are not lost.
 * With a claim token each statement is guarded; amnesty passes none and relies on `harboured_at IS NULL`.
 */
function sealOlderStatements(
	db: D1Database,
	acct: string,
	o: CycleRow,
	oNext: string,
	now: string,
	claim: { target: string; token: string } | null
): D1PreparedStatement[] {
	const g = (t: string, n: string) => (claim ? ` AND ${CLAIM_GUARD(t, n)}` : '');
	const extra = claim ? [claim.target, claim.token] : [];
	return [
		db
			.prepare(
				`UPDATE transactions SET period_id = ?1
				  WHERE account_id = ?2 AND period_id IS NULL AND deleted_at IS NULL
				    AND occurred_at >= ?3 AND occurred_at < ?4${g('?5', '?6')}`
			)
			.bind(o.id, acct, o.period_start, oNext, ...extra),
		db
			.prepare(
				`UPDATE reconciliation_periods
				    SET opening_balance_paise = COALESCE(${carrySql('?2', '?3')}, opening_balance_paise)
				  WHERE id = ?1 AND harboured_at IS NULL${g('?4', '?5')}`
			)
			.bind(o.id, acct, o.period_start, ...extra),
		db
			.prepare(
				`UPDATE reconciliation_periods
				    SET closing_balance_paise = opening_balance_paise
				          + (SELECT COALESCE(SUM(amount_paise), 0) FROM transactions WHERE period_id = ?1 AND deleted_at IS NULL),
				        harboured_at = ?2, sealed_by = 'amnesty', settle_seq = settle_seq + 1
				  WHERE id = ?1 AND harboured_at IS NULL${g('?3', '?4')}`
			)
			.bind(o.id, now, ...extra)
	];
}

function hex16(): string {
	const b = new Uint8Array(8);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Settle (close) a cycle. The server chooses what is settleable; the client only names the target.
 *
 * Miss-tolerant by design: existing categories are preserved. The gap between Keel's estimate and
 * the user's real balance (the drift) is recorded as one Uncategorized adjustment, computed in SQL
 * so a concurrent entry cannot skew it. Older open cycles are sealed at Keel's count in the same
 * batch (amnesty), so a settle from any state leaves no older open cycle. A sealed cycle is never
 * written into: entries logged after a settle stay unassigned and are picked up by the carry or by
 * a settle-again correction. The balance may be negative.
 *
 * Two devices settling at once: the batch claims the row with `settle_seq` first; the loser's
 * guarded statements do nothing and it gets SettleConflictError.
 */
export async function harbourPeriod(
	db: D1Database,
	period_id: string,
	account_id: string,
	closing_balance_paise: number,
	opts: { currentStart: string; expectedSeq?: number; now?: Date; freshStart?: boolean }
): Promise<{ sealedOlder: number }> {
	const target = await db
		.prepare('SELECT * FROM reconciliation_periods WHERE id = ? AND account_id = ?')
		.bind(period_id, account_id)
		.first<CycleRow>();
	if (!target) throw new Error('harbourPeriod: period not found');

	const { results: all } = await db
		.prepare('SELECT * FROM reconciliation_periods WHERE account_id = ? ORDER BY period_start ASC')
		.bind(account_id)
		.all<CycleRow>();
	const rows = all ?? [];
	const cur = rows.find((r) => r.period_start === opts.currentStart);
	if (!cur) throw new Error('harbourPeriod: current cycle not found');

	const newer = rows.filter((r) => r.period_start > target.period_start);
	if (target.harboured_at && newer.length > 0) throw new PastCycleSettledError();
	if (target.id !== cur.id) {
		if (newer.some((r) => r.harboured_at)) throw new NotSettleableError();
		if (newer.length > 1) throw new NotSettleableError();
		if (todayIst() > addDaysYmd(target.period_end, SETTLE_GRACE_DAYS[target.cadence])) throw new NotSettleableError();
	}

	const older = rows.filter((r) => r.period_start < target.period_start && !r.harboured_at);
	const next = newer[0] ?? null;
	const expectedSeq = opts.expectedSeq ?? (target.harboured_at ? (target.settle_seq ?? 0) : 0);

	const uncat = await db
		.prepare(
			"SELECT id FROM categories WHERE household_id = (SELECT household_id FROM accounts WHERE id = ?) AND name = 'Uncategorized' AND deleted_at IS NULL"
		)
		.bind(account_id)
		.first<{ id: string }>();
	if (!uncat) throw new Error('harbourPeriod: Uncategorized category missing');

	const token = crypto.randomUUID();
	const now = sqlDateTime(opts.now ?? new Date());
	const guard = CLAIM_GUARD('?1', '?2'); // ?1 target id, ?2 token
	const writes: D1PreparedStatement[] = [];

	// 1. Claim.
	writes.push(
		db
			.prepare(
				`UPDATE reconciliation_periods SET settle_claim = ?1, settle_seq = settle_seq + 1
				  WHERE id = ?2 AND account_id = ?3 AND settle_seq = ?4
				    AND NOT EXISTS (SELECT 1 FROM reconciliation_periods n
				                     WHERE n.account_id = ?3 AND n.period_start > ?5 AND n.harboured_at IS NOT NULL)`
			)
			.bind(token, target.id, account_id, expectedSeq, target.period_start)
	);

	// 2. Amnesty: seal older open cycles at Keel's count, oldest first.
	older.forEach((o, i) => {
		const oNext = older[i + 1]?.period_start ?? target.period_start;
		writes.push(...sealOlderStatements(db, account_id, o, oNext, now, { target: target.id, token }));
	});

	// 3. Assign the target window's unassigned entries; categories stay.
	writes.push(
		db
			.prepare(
				`UPDATE transactions SET period_id = ?1
				  WHERE account_id = ?2 AND period_id IS NULL AND deleted_at IS NULL
				    AND occurred_at >= ?3 AND occurred_at < ?4
				    AND ${CLAIM_GUARD('?1', '?5')}`
			)
			.bind(target.id, account_id, target.period_start, nextDay(target.period_end), token)
	);

	// 4. Rebase the target's opening onto the carry (open cycles only).
	writes.push(
		db
			.prepare(
				`UPDATE reconciliation_periods
				    SET opening_balance_paise = COALESCE(${carrySql('?2', '?3')}, opening_balance_paise)
				  WHERE id = ?1 AND harboured_at IS NULL AND ${CLAIM_GUARD('?1', '?4')}`
			)
			.bind(target.id, account_id, target.period_start, token)
	);

	// 5. Adjustment: the drift, computed in SQL. Zero drift inserts nothing.
	const gap = `?3 - (rp.opening_balance_paise + (SELECT COALESCE(SUM(amount_paise), 0) FROM transactions WHERE period_id = rp.id AND deleted_at IS NULL))`;
	writes.push(
		db
			.prepare(
				`INSERT INTO transactions (account_id, category_id, period_id, amount_paise, description, occurred_at, source, is_uncategorized_fallback)
				 SELECT ?4, ?5, rp.id, ${gap}, 'Harbour adjustment', ?6 || 'T23:59:59.000Z', 'tap', 1
				   FROM reconciliation_periods rp
				  WHERE rp.id = ?1 AND ${CLAIM_GUARD('?1', '?2')}
				    AND ${gap} <> 0`
			)
			.bind(target.id, token, closing_balance_paise, account_id, uncat.id, target.period_end)
	);

	// 6. Seal the target.
	writes.push(
		db
			.prepare(
				`UPDATE reconciliation_periods SET closing_balance_paise = ?3, harboured_at = ?4, sealed_by = 'settle'
				  WHERE id = ?1 AND ${CLAIM_GUARD('?1', '?2')}`
			)
			.bind(target.id, token, closing_balance_paise, now)
	);

	// 7. Account balance.
	writes.push(
		db
			.prepare(
				`UPDATE accounts SET balance_paise = ?3, updated_at = ?4
				  WHERE id = ?5 AND ${CLAIM_GUARD('?1', '?2')}`
			)
			.bind(target.id, token, closing_balance_paise, now, account_id)
	);

	// 8. Late case: rebase the open cycle after the target onto the new carry.
	if (next && !next.harboured_at) {
		writes.push(
			db
				.prepare(
					`UPDATE reconciliation_periods
					    SET opening_balance_paise = COALESCE(${carrySql('?2', '?3')}, opening_balance_paise)
					  WHERE id = ?1 AND harboured_at IS NULL AND ${CLAIM_GUARD('?4', '?5')}`
				)
				.bind(next.id, account_id, next.period_start, target.id, token)
		);
	}

	await db.batch(writes);

	const won = await db
		.prepare('SELECT settle_claim FROM reconciliation_periods WHERE id = ?')
		.bind(target.id)
		.first<{ settle_claim: string | null }>();
	if (won?.settle_claim !== token) throw new SettleConflictError();
	return { sealedOlder: older.length };
}

/**
 * Amnesty: seal every open cycle before the current one at Keel's count, in one batch.
 * Never fails, never inserts an adjustment, never touches the account balance or a sealed cycle.
 * Entries keep their ids and categories. Not Fresh Start (that archives the ledger).
 */
export async function amnestyOlderPeriods(
	db: D1Database,
	account_id: string,
	currentStart: string,
	opts: { now?: Date } = {}
): Promise<{ sealed: number }> {
	const { results } = await db
		.prepare(
			`SELECT * FROM reconciliation_periods
			  WHERE account_id = ? AND harboured_at IS NULL AND period_start < ?
			  ORDER BY period_start ASC`
		)
		.bind(account_id, currentStart)
		.all<CycleRow>();
	const older = results ?? [];
	if (older.length === 0) return { sealed: 0 };

	const now = sqlDateTime(opts.now ?? new Date());
	const writes: D1PreparedStatement[] = [];
	const sealIdx: number[] = [];
	older.forEach((o, i) => {
		const oNext = older[i + 1]?.period_start ?? currentStart;
		const stmts = sealOlderStatements(db, account_id, o, oNext, now, null);
		writes.push(...stmts);
		sealIdx.push(writes.length - 1); // the 2c statement
	});
	writes.push(
		db
			.prepare(
				`UPDATE reconciliation_periods
				    SET opening_balance_paise = COALESCE(${carrySql('?1', '?2')}, opening_balance_paise)
				  WHERE account_id = ?1 AND period_start = ?2 AND harboured_at IS NULL`
			)
			.bind(account_id, currentStart)
	);
	const res = await db.batch(writes);
	const sealed = sealIdx.reduce((n, i) => n + Number(res[i]?.meta?.changes ?? 0), 0);
	return { sealed };
}

export type SettleState = 'open' | 'due' | 'overdue' | 'settled' | 'catch_up';
export interface SettleTarget {
	id: string;
	period_start: string;
	period_end: string;
	harboured_at: string | null;
	settle_seq: number;
	estimate_paise: number;
}
export interface SettleView {
	state: SettleState;
	target: SettleTarget | null;
	older_open: number;
	grace_until: string | null;
	next_settle_on: string;
}

/** What the Settle card and sheet show. Reads the primary: the view right after a settle must not lag. */
export async function getSettleView(
	db: D1Database,
	account_id: string,
	cadence: HarbourCadence,
	harbourDay = 'sunday'
): Promise<SettleView> {
	const cur = await getOrCreateCurrentPeriod(db, account_id, cadence, harbourDay);
	const today = todayIst();
	const { results } = await db
		.prepare(
			`SELECT * FROM reconciliation_periods
			  WHERE account_id = ? AND harboured_at IS NULL AND period_start < ?
			  ORDER BY period_start ASC`
		)
		.bind(account_id, cur.period_start)
		.all<CycleRow>();
	const older = results ?? [];
	const L = older[older.length - 1] ?? null;

	const estimate = async (r: CycleRow): Promise<SettleTarget> => {
		const row = await db
			.prepare(
				`SELECT ${effectiveOpeningSql}
				        + (SELECT COALESCE(SUM(t.amount_paise), 0) FROM transactions t
				            WHERE t.account_id = rp.account_id AND t.deleted_at IS NULL
				              AND (t.period_id = rp.id
				                   OR (t.period_id IS NULL AND t.occurred_at >= rp.period_start AND t.occurred_at < ?2))) AS estimate
				   FROM reconciliation_periods rp WHERE rp.id = ?1`
			)
			.bind(r.id, nextDay(r.period_end))
			.first<{ estimate: number }>();
		return {
			id: r.id,
			period_start: r.period_start,
			period_end: r.period_end,
			harboured_at: r.harboured_at,
			settle_seq: r.settle_seq ?? 0,
			estimate_paise: row?.estimate ?? 0
		};
	};

	const base = { older_open: older.length, next_settle_on: cur.period_end };
	if (older.length === 0) {
		const state: SettleState = cur.harboured_at ? 'settled' : today >= addDaysYmd(cur.period_end, -2) ? 'due' : 'open';
		return { ...base, state, target: await estimate(cur), grace_until: null };
	}
	if (older.length === 1 && !cur.harboured_at && L) {
		const until = addDaysYmd(L.period_end, SETTLE_GRACE_DAYS[L.cadence]);
		if (today <= until) return { ...base, state: 'overdue', target: await estimate(L), grace_until: until };
	}
	return {
		...base,
		state: 'catch_up',
		target: cur.harboured_at ? null : await estimate(cur),
		grace_until: null
	};
}

/**
 * Account summary: remaining for the current period, plus harbour visit counts.
 * remaining = opening_balance + income - expenses, over the current period window.
 */
export async function getAccountSummary(
	db: D1Database,
	account_id: string,
	cadence: HarbourCadence,
	rdbOrHarbourDay?: D1Database | string,
	rdb?: D1Database
): Promise<AccountSummary> {
	// Overloaded signature for backward compat:
	//   getAccountSummary(db, account_id, cadence, rdb?)            — legacy
	//   getAccountSummary(db, account_id, cadence, harbourDay, rdb?) — new
	let harbourDay = 'sunday';
	let readDbArg: D1Database | undefined;
	if (typeof rdbOrHarbourDay === 'string') {
		harbourDay = rdbOrHarbourDay;
		readDbArg = rdb;
	} else {
		readDbArg = rdbOrHarbourDay;
	}

	// Hot path: one read-only SELECT via the nearest replica. Cold path
	// (first load of a new cycle): INSERT on the primary then re-read from it.
	const readDb = readDbArg ?? db;
	const { start, end } = computePeriod(cadence, harbourDay, istNow());
	const to = nextDay(end);
	const days_remaining = daysUntil(end);

	type SummaryRow = ReconciliationPeriod & {
		income: number;
		found: number;
		expense: number;
		balance_paise: number;
		harbour_visits: number;
		open_periods: number;
		daily_reserve_paise: number;
		locked_obligations_paise: number;
		prev_unsettled: number | null;
		cycle_budget_paise: number;
		carry_in: number | null;
	};

	// One read-only SELECT computes everything. Reads are far cheaper than the
	// write-commit latency D1 charges for a batch containing an INSERT. The period
	// row already exists on every load except the first of a new cycle, so we only
	// pay the write cost once per cycle (handled in the fallback below).
	// A positive settle adjustment (the bank had more than Keel counted, e.g. a
	// missing starting balance) is found money, not income: it moves the balance
	// but must not inflate "Income this cycle" or safe-to-spend. Negative ones
	// stay in expense: missed spending is still spending. Same predicate as the
	// runway's exclusion. Renamed or re-categorised, it counts as a normal entry.
	const summarySql = `SELECT
		   rp.*,
		   (SELECT COALESCE(SUM(CASE WHEN amount_paise > 0 THEN amount_paise ELSE 0 END), 0)
		      FROM transactions
		      WHERE account_id = ?1 AND deleted_at IS NULL AND occurred_at >= ?2 AND occurred_at < ?3
		        AND NOT (is_uncategorized_fallback = 1 AND description = 'Harbour adjustment')) AS income,
		   (SELECT COALESCE(SUM(amount_paise), 0)
		      FROM transactions
		      WHERE account_id = ?1 AND deleted_at IS NULL AND occurred_at >= ?2 AND occurred_at < ?3
		        AND amount_paise > 0 AND is_uncategorized_fallback = 1 AND description = 'Harbour adjustment') AS found,
		   (SELECT COALESCE(SUM(CASE WHEN amount_paise < 0 THEN amount_paise ELSE 0 END), 0)
		      FROM transactions
		      WHERE account_id = ?1 AND deleted_at IS NULL AND occurred_at >= ?2 AND occurred_at < ?3) AS expense,
		   (SELECT balance_paise FROM accounts WHERE id = ?1) AS balance_paise,
		   ((SELECT COUNT(*) FROM reconciliation_periods hp
		       JOIN accounts ha ON ha.id = hp.account_id
		       WHERE ha.household_id = (SELECT household_id FROM accounts WHERE id = ?1)
		         AND ha.deleted_at IS NULL AND hp.harboured_at IS NOT NULL)
		    + (SELECT COALESCE(SUM(archived_settle_count), 0) FROM fresh_starts
		       WHERE household_id = (SELECT household_id FROM accounts WHERE id = ?1) AND purged_at IS NOT NULL)
		   ) AS harbour_visits,
		   (SELECT COUNT(*) FROM reconciliation_periods WHERE account_id = ?1 AND harboured_at IS NULL) AS open_periods,
		   (SELECT COALESCE(SUM(daily_reserve_paise), 0) FROM categories
		      WHERE household_id = (SELECT household_id FROM accounts WHERE id = ?1) AND deleted_at IS NULL) AS daily_reserve_paise,
		   (SELECT COALESCE(SUM(o.amount_paise), 0) FROM obligations o
		      WHERE o.household_id = (SELECT household_id FROM accounts WHERE id = ?1) AND o.is_active = 1 AND o.deleted_at IS NULL
		        AND NOT EXISTS (SELECT 1 FROM obligation_settlements s WHERE s.obligation_id = o.id AND s.period_id = rp.id)) AS locked_obligations_paise,
		   (SELECT pp.harboured_at IS NULL FROM reconciliation_periods pp
		      WHERE pp.account_id = ?1 AND pp.period_start < rp.period_start
		      ORDER BY pp.period_start DESC LIMIT 1) AS prev_unsettled,
		   (SELECT COALESCE(cycle_budget_paise, 0) FROM settings
		      WHERE user_id = (SELECT household_id FROM accounts WHERE id = ?1)) AS cycle_budget_paise,
		   ${carrySql('?1', 'rp.period_start')} AS carry_in
		 FROM reconciliation_periods rp
		 WHERE rp.account_id = ?1 AND rp.period_start = ?4`;

	// Bind order: ?1 account_id, ?2 window-from (period_start), ?3 window-to, ?4 period_start.
	// Read from replica on the hot path; primary on the cold write path for consistency.
	let row = await readDb.prepare(summarySql).bind(account_id, start, to, start).first<SummaryRow>();

	// First load of a new cycle: the period does not exist yet. Create it on primary, re-read.
	if (!row) {
		await db
			.prepare(
				`INSERT OR IGNORE INTO reconciliation_periods
				   (account_id, period_start, period_end, cadence, opening_balance_paise)
				 VALUES (?1, ?2, ?3, ?4, COALESCE(${carrySql('?1', '?2')}, (SELECT balance_paise FROM accounts WHERE id = ?1)))`
			)
			.bind(account_id, start, end, cadence)
			.run();
		row = await db.prepare(summarySql).bind(account_id, start, to, start).first<SummaryRow>();
	}
	if (!row) throw new Error('getAccountSummary: period upsert returned no row');

	// Self-heal a stale boundary: if the open current period was created under a
	// different cadence or harbour day, its stored end is wrong (for example a
	// weekly Sunday left behind after switching to monthly). Re-point the open
	// period to the current boundary so a cadence change reflects immediately.
	if (row.harboured_at === null && (row.period_end !== end || row.cadence !== cadence)) {
		await db
			.prepare(
				'UPDATE reconciliation_periods SET period_end = ?, cadence = ? WHERE id = ? AND harboured_at IS NULL'
			)
			.bind(end, cadence, row.id)
			.run();
		row.period_end = end;
		row.cadence = cadence;
	}

	// An open cycle follows the carry, so a backdated entry in the previous cycle moves "By Keel's
	// count" (DATA-04). Nothing is written on read; a sealed cycle keeps its stored opening.
	const opening = row.harboured_at === null && row.carry_in !== null ? row.carry_in : row.opening_balance_paise;

	const period: ReconciliationPeriod = {
		id: row.id,
		account_id: row.account_id,
		period_start: row.period_start,
		period_end: row.period_end,
		cadence: row.cadence,
		opening_balance_paise: opening,
		closing_balance_paise: row.closing_balance_paise,
		harboured_at: row.harboured_at,
		settle_seq: row.settle_seq ?? 0,
		sealed_by: row.sealed_by ?? null
	};

	const remaining = period.opening_balance_paise + row.income + (row.found ?? 0) + row.expense;
	const balance_paise = row.balance_paise ?? 0;
	const harbour_visits = row.harbour_visits ?? 0;
	const open_periods = row.open_periods ?? 0;
	const daily_reserve_paise = row.daily_reserve_paise ?? 0;
	const locked_obligations_paise = row.locked_obligations_paise ?? 0;
	const period_income_paise = row.income ?? 0;
	const period_expense_paise = row.expense ?? 0;

	const locked_reserve_paise = daily_reserve_paise * days_remaining;

	// Budget-anchored safe-to-spend: each cycle starts fresh from the budget cap.
	// With no budget set it starts from the cycle's opening balance plus income, so a
	// confirmed balance counts (D-F1, interim DATA-01 fix; the full ledger is Q09). The opening
	// counts only when the latest earlier cycle is settled (or none exists): a cycle that opened without a
	// Settle copied the stale account balance, which would overstate the hero.
	const cycle_budget_paise = row.cycle_budget_paise ?? 0;
	const effective_budget_paise =
		cycle_budget_paise > 0
			? cycle_budget_paise
			: (row.prev_unsettled ? 0 : period.opening_balance_paise) + period_income_paise;
	const safe_to_spend_paise = effective_budget_paise + period_expense_paise - locked_obligations_paise - locked_reserve_paise;

	return {
		balance_paise,
		remaining_paise: remaining,
		current_period: period,
		harbour_visits,
		open_periods,
		safe_to_spend_paise,
		locked_obligations_paise,
		locked_reserve_paise,
		daily_reserve_paise,
		days_remaining,
		cycle_budget_paise,
		effective_budget_paise,
		period_expense_paise,
		period_income_paise
	};
}

/**
 * Runway: how many days the current balance lasts at the trailing burn rate.
 * Two windows (30-day and 7-day) bound the estimate. A committed-only 30-day
 * figure powers the "cut discretionary: +X days" secondary line.
 */
export async function getRunway(
	db: D1Database,
	account_id: string,
	cadence: HarbourCadence,
	harbourDay = 'sunday'
): Promise<RunwaySummary> {
	type RunwayRow = {
		balance_paise: number;
		period_net: number;
		spend_30d: number;
		spend_7d: number;
		committed_spend_30d: number;
		first_entry: string | null;
	};

	// Runway is based on money actually left now (a cushion: "if income stopped,
	// this lasts X days"), not the stale start-of-period balance. Live balance =
	// the current cycle's effective opening (the carry) + net of this period's transactions.
	const { start, end } = computePeriod(cadence, harbourDay, istNow());
	const to = nextDay(end);

	const row = await db
		.prepare(
			`SELECT
			   COALESCE(
			     (SELECT ${effectiveOpeningSql} FROM reconciliation_periods rp WHERE rp.account_id = ?1 AND rp.period_start = ?2),
			     (SELECT balance_paise FROM accounts WHERE id = ?1)) AS balance_paise,
			   (SELECT COALESCE(SUM(amount_paise), 0) FROM transactions
			      WHERE account_id = ?1 AND deleted_at IS NULL
			        AND occurred_at >= ?2 AND occurred_at < ?3) AS period_net,
			   (SELECT COALESCE(SUM(CASE WHEN t.amount_paise < 0 THEN ABS(t.amount_paise) ELSE 0 END), 0)
			      FROM transactions t
			      WHERE t.account_id = ?1 AND t.deleted_at IS NULL
			        AND NOT (t.is_uncategorized_fallback = 1 AND t.description = 'Harbour adjustment')
			        AND t.occurred_at >= datetime('now', '-30 days')) AS spend_30d,
			   (SELECT COALESCE(SUM(CASE WHEN t.amount_paise < 0 THEN ABS(t.amount_paise) ELSE 0 END), 0)
			      FROM transactions t
			      WHERE t.account_id = ?1 AND t.deleted_at IS NULL
			        AND NOT (t.is_uncategorized_fallback = 1 AND t.description = 'Harbour adjustment')
			        AND t.occurred_at >= datetime('now', '-7 days')) AS spend_7d,
			   (SELECT COALESCE(SUM(CASE WHEN t.amount_paise < 0 THEN ABS(t.amount_paise) ELSE 0 END), 0)
			      FROM transactions t
			      JOIN categories c ON c.id = t.category_id
			      WHERE t.account_id = ?1 AND t.deleted_at IS NULL
			        AND c.bucket = 'committed'
			        AND t.occurred_at >= datetime('now', '-30 days')) AS committed_spend_30d,
			   (SELECT MIN(occurred_at) FROM transactions
			      WHERE account_id = ?1 AND deleted_at IS NULL) AS first_entry`
		)
		.bind(account_id, start, to)
		.first<RunwayRow>();

	// Daily spend buckets for the blended estimate. substr keeps the IST
	// calendar day (occurred_at is stored with the +05:30 offset). Harbour
	// drift adjustments are excluded everywhere here: they are reconciliation
	// corrections, not spending pace, and one big one wrecks the estimate.
	const { results: dailyRows } = await db
		.prepare(
			`SELECT substr(occurred_at, 1, 10) AS d,
			        SUM(CASE WHEN amount_paise < 0 THEN ABS(amount_paise) ELSE 0 END) AS spend
			 FROM transactions
			 WHERE account_id = ?1 AND deleted_at IS NULL
			   AND NOT (is_uncategorized_fallback = 1 AND description = 'Harbour adjustment')
			   AND occurred_at >= datetime('now', '-31 days')
			 GROUP BY substr(occurred_at, 1, 10)`
		)
		.bind(account_id)
		.all<{ d: string; spend: number }>();

	const balance = (row?.balance_paise ?? 0) + (row?.period_net ?? 0);
	const spend30 = row?.spend_30d ?? 0;
	const spend7 = row?.spend_7d ?? 0;
	const committed30 = row?.committed_spend_30d ?? 0;

	const daily30 = spend30 / 30;
	const daily7 = spend7 / 7;
	const dailyCommitted = committed30 / 30;

	// Blended daily burn: exponentially weighted average over recent days
	// (half-life 14), zero-spend days included. The window is capped by how much
	// history exists, so a new user gets an honest short-window estimate instead
	// of a 30-day average diluted by empty pre-signup days, and the estimate
	// sharpens automatically as history accumulates. Today is excluded: a
	// half-finished day reads as low spend and would inflate the runway.
	const spendByDay = new Map((dailyRows ?? []).map((r) => [r.d, r.spend]));
	const historyDays = row?.first_entry
		? Math.max(1, Math.ceil((Date.now() - Date.parse(row.first_entry)) / 86_400_000))
		: 0;
	const windowDays = Math.max(3, Math.min(30, historyDays));
	const HALF_LIFE = 14;
	let wSum = 0;
	let spendSum = 0;
	for (let i = 1; i <= windowDays; i++) {
		const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
		const w = 0.5 ** (i / HALF_LIFE);
		wSum += w;
		spendSum += w * (spendByDay.get(d) ?? 0);
	}
	const dailyEst = wSum > 0 ? spendSum / wSum : 0;

	const runway = (bal: number, daily: number): number | null => {
		if (daily <= 0) return null;
		return bal <= 0 ? 0 : Math.min(Math.floor(bal / daily), 9999);
	};

	return {
		balance_paise: balance,
		days_est: runway(balance, dailyEst),
		daily_burn_est_paise: Math.round(dailyEst),
		window_days: windowDays,
		days_30: runway(balance, daily30),
		daily_burn_30_paise: Math.round(daily30),
		days_7: runway(balance, daily7),
		daily_burn_7_paise: Math.round(daily7),
		days_committed: runway(balance, dailyCommitted),
		daily_burn_committed_paise: Math.round(dailyCommitted),
		has_data: spend30 > 0 || spend7 > 0
	};
}

/** Whole days from today (midnight) to an ISO date 'YYYY-MM-DD', floored at 0. */
function daysUntil(isoDate: string): number {
	const today = istNow();
	today.setHours(0, 0, 0, 0);
	const end = new Date(`${isoDate}T00:00:00`);
	const diff = Math.round((end.getTime() - today.getTime()) / 86_400_000);
	return Math.max(0, diff);
}
