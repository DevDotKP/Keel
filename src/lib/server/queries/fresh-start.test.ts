// Fresh Start edge cases E1 to E22 (routing/tasks/F1-design.md section 10).
// Runs on an in-memory SQLite with every migration applied. Only Date is faked, so the
// shim's setImmediate yields keep working. The clock is set per test.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { makeTestDb } from '../test/d1';
import {
	resetLedger,
	previewFreshStart,
	setOpeningBalance,
	undoFreshStart,
	listPastCycles,
	getPastCycle,
	purgeArchive,
	archivedAccountFor,
	welcomeBackState,
	dismissWelcomeBack,
	FreshStartError
} from './fresh-start';
import { getDefaultAccount } from './accounts';
import { getAccountSummary, harbourPeriod, getOrCreateCurrentPeriod } from './periods';
import { listTransactions } from './transactions';
import { syncRecurringExpenses } from './sync-recurring';
import { purgeUsersWhere } from './purge';
import { exportCsv } from '../export-csv';
import { unsettleObligation, settleObligation } from './obligations';

import { POST as resetRoute } from '../../../routes/api/fresh-start/+server';
import { GET as previewRoute } from '../../../routes/api/fresh-start/preview/+server';
import { POST as openingRoute } from '../../../routes/api/fresh-start/[id]/opening-balance/+server';
import { POST as undoRoute } from '../../../routes/api/fresh-start/[id]/undo/+server';
import { GET as exportRoute } from '../../../routes/api/fresh-start/[id]/export/+server';
import { DELETE as archiveRoute } from '../../../routes/api/fresh-start/[id]/archive/+server';
import { POST as addTxRoute } from '../../../routes/api/transactions/+server';
import { PATCH as patchTxRoute, DELETE as deleteTxRoute } from '../../../routes/api/transactions/[id]/+server';

type Raw = DatabaseSync;
const U = 'user-1';
const HH = U; // personal household: id equals the user id
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let d1: D1Database;
let raw: Raw;

/** Clock: only Date is faked. */
function at(iso: string) {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(iso));
}

interface Ids {
	acc: string;
	uncat: string;
	income: string;
	food: string;
	rent: string;
}

function seed(): Ids {
	const run = (sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).run(...a);
	run("INSERT INTO users (id, email) VALUES (?, 'a@example.com')", U);
	run("INSERT INTO households (id, name, created_by) VALUES (?, 'Personal', ?)", HH, U);
	run("INSERT INTO household_members (household_id, user_id, role) VALUES (?, ?, 'admin')", HH, U);
	run("INSERT INTO settings (user_id, harbour_cadence, harbour_day) VALUES (?, 'monthly', 'sunday')", U);
	const cat = (id: string, name: string, kind: string) =>
		run('INSERT INTO categories (id, user_id, household_id, name, kind) VALUES (?, ?, ?, ?, ?)', id, U, HH, name, kind);
	cat('cat-uncat', 'Uncategorized', 'expense');
	cat('cat-income', 'Income', 'income');
	cat('cat-food', 'Food', 'expense');
	cat('cat-rent', 'Rent', 'expense');
	run("INSERT INTO accounts (id, user_id, household_id, name, balance_paise) VALUES ('acc-1', ?, ?, 'Spending', 1000000)", U, HH);
	return { acc: 'acc-1', uncat: 'cat-uncat', income: 'cat-income', food: 'cat-food', rent: 'cat-rent' };
}

let n = 0;
function addTx(
	account: string,
	cat: string,
	amount: number,
	occurredAt: string,
	extra: { period?: string | null; enteredBy?: string | null; enteredAt?: string; source?: string | null; deleted?: boolean } = {}
): string {
	const id = `tx-${++n}`;
	raw
		.prepare(
			`INSERT INTO transactions (id, account_id, category_id, period_id, amount_paise, description, occurred_at, entered_at, entered_by, recurring_source, deleted_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			account,
			cat,
			extra.period ?? null,
			amount,
			`entry ${n}`,
			occurredAt,
			extra.enteredAt ?? '2026-11-01 05:00:00',
			extra.enteredBy === undefined ? U : extra.enteredBy,
			extra.source ?? null,
			extra.deleted ? '2026-11-02T00:00:00.000Z' : null
		);
	return id;
}

function addPeriod(account: string, start: string, end: string, opening = 0, harboured = false): string {
	const id = `per-${account}-${start}`;
	raw
		.prepare(
			`INSERT INTO reconciliation_periods (id, account_id, period_start, period_end, cadence, opening_balance_paise, closing_balance_paise, harboured_at)
			 VALUES (?, ?, ?, ?, 'monthly', ?, ?, ?)`
		)
		.run(id, account, start, end, opening, harboured ? opening : null, harboured ? '2026-10-02 00:00:00' : null);
	return id;
}

function addRule(
	kind: 'income' | 'expense',
	over: Partial<{
		id: string;
		name: string;
		amount: number;
		next: string;
		last: string | null;
		limit: number | null;
		end: string | null;
		account: string;
		cat: string;
	}> = {}
): string {
	const id = over.id ?? `rule-${++n}`;
	if (kind === 'income') {
		raw
			.prepare(
				`INSERT INTO recurring_income (id, household_id, user_id, name, amount_paise, category_id, frequency, next_due_at, last_posted_at, occurrence_limit, end_date)
				 VALUES (?, ?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?)`
			)
			.run(id, HH, U, over.name ?? 'Salary', over.amount ?? 8000000, over.cat ?? 'cat-income', over.next ?? '2026-12-01', over.last ?? null, over.limit ?? null, over.end ?? null);
	} else {
		raw
			.prepare(
				`INSERT INTO recurring_expenses (id, household_id, user_id, account_id, name, amount_paise, category_id, frequency, next_due_at, last_posted_at, occurrence_limit, end_date)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?)`
			)
			.run(id, HH, U, over.account ?? 'acc-1', over.name ?? 'Rent', over.amount ?? 1500000, over.cat ?? 'cat-rent', over.next ?? '2026-12-05', over.last ?? null, over.limit ?? null, over.end ?? null);
	}
	return id;
}

const one = <T>(sql: string, ...a: (string | number | null)[]): T => raw.prepare(sql).get(...a) as T;
const all = <T>(sql: string, ...a: (string | number | null)[]): T[] => raw.prepare(sql).all(...a) as T[];
const count = (sql: string, ...a: (string | number | null)[]): number => (one<{ n: number }>(sql, ...a)).n;

const activeAccount = () => getDefaultAccount(d1, HH);
const activeCount = () =>
	count('SELECT COUNT(*) AS n FROM accounts WHERE household_id = ? AND deleted_at IS NULL AND archived_at IS NULL', HH);
const summaryOf = (account: string) => getAccountSummary(d1, account, 'monthly', 'sunday');
const reset = (requestId: string, startDate: string, hh = HH, user = U) =>
	resetLedger(d1, { householdId: hh, userId: user, requestId, startDate });
const txSnapshot = () =>
	all<Record<string, unknown>>(
		'SELECT id, account_id, period_id, deleted_at, amount_paise FROM transactions ORDER BY id'
	);

beforeEach(() => {
	({ d1, raw } = makeTestDb());
	n = 0;
});
afterEach(() => vi.useRealTimers());

// 15:30 IST on 30 Nov 2026.
const NOV30 = '2026-11-30T10:00:00Z';

/** A realistic old ledger: a settled Sep, an open Oct and Nov, 50 entries, 3 recurring rules. */
function bigLedger(ids: Ids) {
	addPeriod(ids.acc, '2026-09-01', '2026-09-30', 1000000, true);
	addPeriod(ids.acc, '2026-10-01', '2026-10-31', 1000000);
	addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
	for (let i = 0; i < 30; i++) addTx(ids.acc, i % 5 === 0 ? ids.uncat : ids.food, -10000, `2026-10-${String(1 + (i % 28)).padStart(2, '0')}T12:00:00+05:30`);
	for (let i = 0; i < 20; i++) addTx(ids.acc, ids.food, -5000, `2026-11-${String(1 + (i % 20)).padStart(2, '0')}T12:00:00+05:30`);
	addRule('income', { next: '2026-12-01' });
	addRule('expense', { name: 'Rent', next: '2026-12-05' });
	addRule('expense', { name: 'Netflix', amount: 64900, next: '2026-12-10' });
}

describe('Fresh Start', () => {
	it('E1: plain reset archives the old ledger, opens one clean cycle, keeps the visits count', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		const before = await summaryOf(ids.acc);
		expect(before.open_periods).toBe(2);
		expect(before.harbour_visits).toBe(1);

		const res = await reset(uuid(1), '2026-11-30');
		expect(res.needs_opening_balance).toBe(true);

		const active = (await activeAccount())!;
		expect(active.id).not.toBe(ids.acc);
		expect(one<{ archived_at: string | null }>('SELECT archived_at FROM accounts WHERE id = ?', ids.acc).archived_at).not.toBeNull();
		expect(await listTransactions(d1, { account_id: active.id })).toHaveLength(0);
		const after = await summaryOf(active.id);
		expect(after.open_periods).toBe(1);
		expect(after.harbour_visits).toBe(1);
		expect(activeCount()).toBe(1);
		// Old entries are untouched in the archive.
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', ids.acc)).toBe(50);
		// Expense rules follow the active ledger; income rules are household-wide.
		expect(count('SELECT COUNT(*) AS n FROM recurring_expenses WHERE account_id = ?', active.id)).toBe(2);
	});

	it('E2: reset twice; undo of the first is refused while the second is live; undoing both restores the original', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const p = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.food, -10000, '2026-11-05T12:00:00+05:30', { period: p });
		addTx(ids.acc, ids.food, -20000, '2026-11-12T12:00:00+05:30');
		addTx(ids.acc, ids.food, -30000, '2026-11-18T12:00:00+05:30');
		const original = txSnapshot();

		await reset(uuid(1), '2026-11-10');
		const first = (await activeAccount())!.id;
		at('2026-11-25T10:00:00Z');
		await reset(uuid(2), '2026-11-25');
		const second = (await activeAccount())!.id;
		expect(second).not.toBe(first);

		await expect(undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) })).rejects.toMatchObject({ code: 'newer_reset', status: 409 });
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(2) });
		expect((await activeAccount())!.id).toBe(first);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		expect((await activeAccount())!.id).toBe(ids.acc);
		expect(activeCount()).toBe(1);
		expect(txSnapshot()).toEqual(original);
	});

	it('E3: reset, add entries, pay a bill, undo: old ledger restored, entries kept, bill still paid, generated posts soft deleted', async () => {
		at('2026-11-15T04:30:00Z'); // 10:00 IST on 15 Nov
		const ids = seed();
		const oldPeriod = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.food, -10000, '2026-11-03T12:00:00+05:30', { period: oldPeriod });
		addRule('expense', { name: 'Rent', next: '2026-11-05' });
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-1', ?, ?, 'Internet', 100000)").run(U, HH);

		await reset(uuid(1), '2026-11-01');
		const fresh = (await activeAccount())!;
		const newPeriod = one<{ id: string }>('SELECT id FROM reconciliation_periods WHERE account_id = ?', fresh.id).id;
		const posted = all<{ id: string }>("SELECT id FROM transactions WHERE recurring_source LIKE 'expense:%'");
		expect(posted).toHaveLength(1);
		const mine = [1, 2, 3].map((i) => addTx(fresh.id, ids.food, -1000 * i, '2026-11-14T12:00:00+05:30'));
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id) VALUES ('ob-1', ?)").run(newPeriod);

		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });

		expect((await activeAccount())!.id).toBe(ids.acc);
		for (const id of mine) {
			const t = one<{ account_id: string; period_id: string | null; deleted_at: string | null }>('SELECT * FROM transactions WHERE id = ?', id);
			expect(t.account_id).toBe(ids.acc);
			expect(t.period_id).toBeNull();
			expect(t.deleted_at).toBeNull();
		}
		expect(one<{ deleted_at: string | null }>('SELECT deleted_at FROM transactions WHERE id = ?', posted[0].id).deleted_at).not.toBeNull();
		const settlement = one<{ period_id: string }>("SELECT period_id FROM obligation_settlements WHERE obligation_id = 'ob-1'");
		expect(settlement.period_id).toBe(oldPeriod);
		// The rule is back on its old schedule and the old ledger.
		const rule = one<{ account_id: string; next_due_at: string; skipped_occurrences: number }>("SELECT * FROM recurring_expenses WHERE name = 'Rent'");
		expect(rule).toMatchObject({ account_id: ids.acc, next_due_at: '2026-11-05', skipped_occurrences: 0 });
	});

	it('E4: reset, settle the new cycle, undo is refused and the archive stays intact', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const fresh = (await activeAccount())!;
		const period = await getOrCreateCurrentPeriod(d1, fresh.id, 'monthly', 'sunday');
		await harbourPeriod(d1, period.id, fresh.id, 500000, { currentStart: period.period_start });

		await expect(undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) })).rejects.toMatchObject({ code: 'settled', status: 409 });
		expect((await activeAccount())!.id).toBe(fresh.id);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', ids.acc)).toBe(50);
	});

	it('E5: a rule created after the reset posts to the new ledger and follows undo back to the old one', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const fresh = (await activeAccount())!;
		const rule = addRule('expense', { name: 'Gym', account: fresh.id, next: '2026-11-29' });
		await syncRecurringExpenses(d1, HH);
		expect(count("SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND account_id = ?", `expense:${rule}`, fresh.id)).toBe(1);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		expect(one<{ account_id: string }>('SELECT account_id FROM recurring_expenses WHERE id = ?', rule).account_id).toBe(ids.acc);
	});

	it('E6: rent due on the 5th, last posted 5 Aug, reset on 15 Nov from 1 Nov: skips Sep and Oct, posts Nov, next due 5 Dec', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'Rent', next: '2026-09-05', last: '2026-08-05T00:00:00.000Z' });

		await reset(uuid(1), '2026-11-01');
		const fresh = (await activeAccount())!;
		const row = one<{ skipped_occurrences: number; next_due_at: string }>('SELECT * FROM recurring_expenses WHERE id = ?', rule);
		expect(row.skipped_occurrences).toBe(2);
		expect(new Date(Date.parse(row.next_due_at) + 330 * 60_000).toISOString().slice(0, 10)).toBe('2026-12-05');
		const posts = all<{ occurred_at: string; amount_paise: number; account_id: string; entered_by: string | null }>(
			'SELECT occurred_at, amount_paise, account_id, entered_by FROM transactions WHERE recurring_source = ?',
			`expense:${rule}`
		);
		expect(posts).toEqual([{ occurred_at: '2026-11-05T00:00:00+05:30', amount_paise: -1500000, account_id: fresh.id, entered_by: null }]);
	});

	it('E7: a 12-occurrence EMI counts skipped occurrences, so it stops after 12 in total', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-08-05', limit: 12 });
		for (let i = 0; i < 6; i++) addTx(ids.acc, ids.rent, -100000, `2026-0${2 + i}-05T00:00:00+05:30`, { source: `expense:${rule}` });

		await reset(uuid(1), '2026-11-01');
		expect(one<{ skipped_occurrences: number }>('SELECT skipped_occurrences FROM recurring_expenses WHERE id = ?', rule).skipped_occurrences).toBe(3);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`)).toBe(7);

		for (const day of ['2026-12-06T04:30:00Z', '2027-01-07T04:30:00Z', '2027-02-08T04:30:00Z', '2027-03-09T04:30:00Z']) {
			at(day);
			await syncRecurringExpenses(d1, HH);
		}
		// 6 posted + 3 skipped + 3 more posts (Nov by the reset, Dec, Jan) = 12; Feb and Mar post nothing.
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`)).toBe(9);
	});

	it('E8: a future, early or malformed start date is a 400 and writes nothing', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		for (const bad of ['2026-11-16', '2026-10-31', '2026-13-45', '2026-02-31', 'abc', '']) {
			await expect(reset(uuid(9), bad)).rejects.toMatchObject({ status: 400 });
		}
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts')).toBe(0);
		expect((await activeAccount())!.id).toBe(ids.acc);
		expect(count('SELECT COUNT(*) AS n FROM accounts')).toBe(1);
	});

	it('E9: starting at the cycle start moves this cycle forward; the typed balance becomes the remaining', async () => {
		at('2026-11-20T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		addTx(ids.acc, ids.food, -150000, '2026-11-03T12:00:00+05:30');
		addTx(ids.acc, ids.income, 200000, '2026-11-10T12:00:00+05:30');
		addTx(ids.acc, ids.food, -999, '2026-10-25T12:00:00+05:30'); // before the start: stays archived

		const preview = await previewFreshStart(d1, { householdId: HH, userId: U, startDate: '2026-11-01' });
		expect(preview).toMatchObject({ entries: 1, moving_forward: 2 });
		const res = await reset(uuid(1), '2026-11-01');
		expect(res.moved_count).toBe(2);
		const fresh = (await activeAccount())!;
		const out = await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: 2500000 });
		expect(out.opening_balance_paise).toBe(2500000 - 50000);
		expect((await summaryOf(fresh.id)).remaining_paise).toBe(2500000);
	});

	it('E10: a reset at 00:15 IST on 1 Dec opens the December cycle once and moves entries near the boundary', async () => {
		at('2026-11-30T18:45:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const user = addTx(ids.acc, ids.food, -1000, '2026-12-01T00:05:00+05:30');
		const recurring = addTx(ids.acc, ids.food, -2000, '2026-11-30T18:40:00.000Z', { enteredBy: null });
		const before = addTx(ids.acc, ids.food, -3000, '2026-11-30T18:20:00.000Z'); // 23:50 IST on 30 Nov

		await reset(uuid(1), '2026-12-01');
		const fresh = (await activeAccount())!;
		expect(one<{ account_id: string }>('SELECT account_id FROM transactions WHERE id = ?', user).account_id).toBe(fresh.id);
		expect(one<{ account_id: string }>('SELECT account_id FROM transactions WHERE id = ?', recurring).account_id).toBe(fresh.id);
		expect(one<{ account_id: string }>('SELECT account_id FROM transactions WHERE id = ?', before).account_id).toBe(ids.acc);
		const summary = await summaryOf(fresh.id);
		expect(summary.current_period.period_start).toBe('2026-12-01');
		expect(count('SELECT COUNT(*) AS n FROM reconciliation_periods WHERE account_id = ?', fresh.id)).toBe(1);
		expect(summary.open_periods).toBe(1);
	});

	it('E11: two concurrent resets with different ids: one wins, one gets 409, one active account remains', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		const results = await Promise.allSettled([reset(uuid(1), '2026-11-30'), reset(uuid(2), '2026-11-30')]);
		const ok = results.filter((r) => r.status === 'fulfilled');
		const bad = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
		expect(ok).toHaveLength(1);
		expect(bad).toHaveLength(1);
		expect(bad[0].reason).toBeInstanceOf(FreshStartError);
		expect(bad[0].reason).toMatchObject({ code: 'already_reset', status: 409 });
		expect(activeCount()).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM accounts')).toBe(2);
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts')).toBe(1);
	});

	it('E12: the same request id twice returns the first result and makes no second fresh start', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		const first = await reset(uuid(1), '2026-11-30');
		const second = await reset(uuid(1), '2026-11-30');
		expect(second).toEqual(first);
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts')).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM accounts')).toBe(2);
	});

	it('E13: a statement failing mid-batch changes nothing', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		const real = d1.batch.bind(d1);
		(d1 as unknown as { batch: unknown }).batch = (stmts: D1PreparedStatement[]) =>
			real([...stmts, d1.prepare('INSERT INTO table_that_does_not_exist VALUES (1)')]);
		await expect(reset(uuid(1), '2026-11-30')).rejects.toThrow();
		(d1 as unknown as { batch: unknown }).batch = real;
		expect((await activeAccount())!.id).toBe(ids.acc);
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts')).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM accounts')).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', ids.acc)).toBe(50);
	});

	// Route-level: a fake event with the same shape SvelteKit passes.
	function event(userId: string | null, over: Record<string, unknown> = {}) {
		return {
			platform: { env: { DB: d1, FRESH_START_ENABLED: 'true' } },
			locals: { userId, householdId: userId ? HH : null },
			params: {},
			url: new URL('http://localhost/api/fresh-start'),
			request: new Request('http://localhost/api/fresh-start', { method: 'POST', body: '{}' }),
			...over
		} as never;
	}
	const jsonReq = (body: unknown, method = 'POST') =>
		new Request('http://localhost/x', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

	function addMember(id: string, role: 'admin' | 'member') {
		raw.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(id, `${id}@example.com`);
		raw.prepare('INSERT INTO household_members (household_id, user_id, role) VALUES (?, ?, ?)').run(HH, id, role);
	}
	const asMember = (userId: string, over: Record<string, unknown> = {}) =>
		event(userId, { locals: { userId, householdId: HH }, ...over });

	it('E14: a non-admin member gets 403 on reset, opening balance, undo and delete; preview and export work', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		addMember('member-1', 'member');

		const forbidden = [
			await resetRoute(asMember('member-1', { request: jsonReq({ request_id: uuid(2), start_date: '2026-11-30' }) })),
			await openingRoute(asMember('member-1', { params: { id: uuid(1) }, request: jsonReq({ balance_paise: 100 }) })),
			await undoRoute(asMember('member-1', { params: { id: uuid(1) } })),
			await archiveRoute(asMember('member-1', { params: { id: uuid(1) }, request: jsonReq({ confirm: true }, 'DELETE') }))
		];
		expect(forbidden.map((r) => r.status)).toEqual([403, 403, 403, 403]);
		expect((await activeAccount())!.id).not.toBe(ids.acc);
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts WHERE undone_at IS NOT NULL OR purged_at IS NOT NULL')).toBe(0);

		const preview = await previewRoute(asMember('member-1', { url: new URL('http://localhost/api/fresh-start/preview?start_date=2026-11-30') }));
		expect(preview.status).toBe(200);
		const exported = await exportRoute(asMember('member-1', { params: { id: uuid(1) }, url: new URL('http://localhost/x?format=csv') }));
		expect(exported.status).toBe(200);
		expect(exported.headers.get('content-type')).toContain('text/csv');
	});

	it('E14 (flag and session): 404 when the flag is off, 401 without a session', async () => {
		at(NOV30);
		seed();
		const off = event(U, { platform: { env: { DB: d1 } } });
		expect((await previewRoute(off)).status).toBe(404);
		expect((await previewRoute(event(null))).status).toBe(401);
	});

	it('E15: a foreign household\'s fresh start id is a 404 on every route and changes nothing', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		// A second household with its own account, admin of itself.
		raw.prepare("INSERT INTO users (id, email) VALUES ('user-2', 'b@example.com')").run();
		raw.prepare("INSERT INTO households (id, name, created_by) VALUES ('user-2', 'Personal', 'user-2')").run();
		raw.prepare("INSERT INTO household_members (household_id, user_id, role) VALUES ('user-2', 'user-2', 'admin')").run();
		raw.prepare("INSERT INTO settings (user_id, harbour_cadence, harbour_day) VALUES ('user-2', 'monthly', 'sunday')").run();
		const stranger = (over: Record<string, unknown>) =>
			event('user-2', { locals: { userId: 'user-2', householdId: 'user-2' }, ...over });
		const p = { id: uuid(1) };
		const res = [
			await openingRoute(stranger({ params: p, request: jsonReq({ balance_paise: 100 }) })),
			await undoRoute(stranger({ params: p })),
			await exportRoute(stranger({ params: p, url: new URL('http://localhost/x?format=csv') })),
			await archiveRoute(stranger({ params: p, request: jsonReq({ confirm: true }, 'DELETE') }))
		];
		expect(res.map((r) => r.status)).toEqual([404, 404, 404, 404]);
		const row = one<{ undone_at: string | null; purged_at: string | null; opening_balance_set_at: string | null }>('SELECT * FROM fresh_starts');
		expect(row).toMatchObject({ undone_at: null, purged_at: null, opening_balance_set_at: null });
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', ids.acc)).toBe(50);
	});

	it('E16: an archived transaction id on PATCH and DELETE is a 404', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		const archivedTx = one<{ id: string }>('SELECT id FROM transactions WHERE account_id = ? LIMIT 1', ids.acc).id;
		await reset(uuid(1), '2026-11-30');
		const patch = patchTxRoute(
			event(U, {
				params: { id: archivedTx },
				request: jsonReq({ amount_paise: 100, category_id: ids.food, description: 'x', note: '', occurred_at: '2026-11-30T10:00:00+05:30' }, 'PATCH')
			})
		);
		await expect(patch).rejects.toMatchObject({ status: 404 });
		await expect(deleteTxRoute(event(U, { params: { id: archivedTx } }))).rejects.toMatchObject({ status: 404 });
		expect(one<{ deleted_at: string | null; amount_paise: number }>('SELECT deleted_at, amount_paise FROM transactions WHERE id = ?', archivedTx)).toEqual({ deleted_at: null, amount_paise: -10000 });
	});

	it('E17: adding an entry dated before the fresh start is a 409 before_fresh_start', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const body = { amount_paise: 100, description: 'old', occurred_at: '2026-11-29T23:59:00+05:30' };
		const res = await addTxRoute(event(U, { request: jsonReq(body) }));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: 'before_fresh_start', message: 'That date is before your fresh start on 30 Nov. Pick 30 Nov or later.' });
		const ok = await addTxRoute(event(U, { request: jsonReq({ ...body, occurred_at: '2026-11-30T00:00:00+05:30' }) }));
		expect(ok.status).toBe(201);
	});

	it('E18: an overdrawn opening balance is stored negative, with no -0', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const fresh = (await activeAccount())!;
		const out = await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: -500000 });
		expect(out.opening_balance_paise).toBe(-500000);
		const summary = await summaryOf(fresh.id);
		expect(summary.remaining_paise).toBe(-500000);
		expect(one<{ balance_paise: number }>('SELECT balance_paise FROM accounts WHERE id = ?', fresh.id).balance_paise).toBe(-500000);
		const zero = await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: 0 });
		expect(Object.is(zero.opening_balance_paise, -0)).toBe(false);
		expect(zero.opening_balance_paise).toBe(0);
	});

	it('E19: permanent delete removes only that archive; visits stay; the export id is a 404', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const fresh = (await activeAccount())!;
		addTx(fresh.id, ids.food, -777, '2026-11-30T12:00:00+05:30');
		const visitsBefore = (await summaryOf(fresh.id)).harbour_visits;
		expect(await listPastCycles(d1, HH)).toHaveLength(1);

		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(1) });

		expect(count('SELECT COUNT(*) AS n FROM accounts WHERE id = ?', ids.acc)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', ids.acc)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM reconciliation_periods WHERE account_id = ?', ids.acc)).toBe(0);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', fresh.id)).toBe(1);
		expect((await activeAccount())!.id).toBe(fresh.id);
		expect((await summaryOf(fresh.id)).harbour_visits).toBe(visitsBefore);
		expect(await listPastCycles(d1, HH)).toHaveLength(0);
		await expect(archivedAccountFor(d1, HH, uuid(1))).rejects.toMatchObject({ status: 404 });
		await expect(undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) })).rejects.toMatchObject({ status: 409 });
	});

	it('E20: account deletion after a fresh start leaves no row in any table for the household', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		await reset(uuid(2), '2026-11-30');
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts')).toBe(2);

		await d1.batch(purgeUsersWhere(d1, `id = '${U}'`));

		for (const t of ['fresh_starts', 'fresh_start_entries', 'fresh_start_recurring', 'accounts', 'transactions', 'reconciliation_periods', 'recurring_expenses', 'recurring_income', 'households', 'users']) {
			expect(count(`SELECT COUNT(*) AS n FROM ${t}`), t).toBe(0);
		}
	});

	it('E22: welcome back appears at 30 IST days of silence, not at 29; dismissal holds until a new entry and 30 more days; recurring posts do not reset the clock', async () => {
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		addTx(ids.acc, ids.food, -100, '2026-10-01T12:00:00+05:30', { enteredBy: U, enteredAt: '2026-10-01 06:00:00' });
		// A recurring auto-post a few days ago must not count as the user being around.
		addTx(ids.acc, ids.food, -100, '2026-10-28T12:00:00+05:30', { enteredBy: null, enteredAt: '2026-10-28 06:00:00' });

		at('2026-10-30T10:00:00Z'); // 29 days after 1 Oct
		expect((await welcomeBackState(d1, { householdId: HH, userId: U })).show).toBe(false);
		at('2026-10-31T10:00:00Z'); // 30 days
		const state = await welcomeBackState(d1, { householdId: HH, userId: U });
		expect(state).toEqual({ show: true, days_since_entry: 30 });

		await dismissWelcomeBack(d1, U);
		expect((await welcomeBackState(d1, { householdId: HH, userId: U })).show).toBe(false);

		// A new entry, then another 29 days: still hidden; at 30: shown again.
		at('2026-11-05T10:00:00Z');
		addTx(ids.acc, ids.food, -100, '2026-11-05T12:00:00+05:30', { enteredBy: U, enteredAt: '2026-11-05 06:00:00' });
		at('2026-12-04T10:00:00Z');
		expect((await welcomeBackState(d1, { householdId: HH, userId: U })).show).toBe(false);
		at('2026-12-05T10:00:00Z');
		expect((await welcomeBackState(d1, { householdId: HH, userId: U })).show).toBe(true);
	});
});

describe('Fresh Start extras', () => {
	it('D-F1: with no budget, safe to spend starts from the confirmed balance plus income (Example B: at most minus 15,000)', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		raw.prepare("UPDATE accounts SET balance_paise = -500000 WHERE id = ?").run(ids.acc);
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', -500000);
		addTx(ids.acc, ids.food, -1000000, '2026-11-10T12:00:00+05:30');
		const s = await summaryOf(ids.acc);
		expect(s.safe_to_spend_paise).toBe(-1500000);
	});

	it('D-F1: with a budget set, the budget still anchors safe to spend (Example A style, unchanged)', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		raw.prepare('UPDATE settings SET cycle_budget_paise = 4000000 WHERE user_id = ?').run(U);
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 7000000);
		addTx(ids.acc, ids.income, 8000000, '2026-11-01T12:00:00+05:30');
		addTx(ids.acc, ids.food, -1800000, '2026-11-10T12:00:00+05:30');
		const s = await summaryOf(ids.acc);
		expect(s.safe_to_spend_paise).toBe(4000000 - 1800000);
	});

	it('SEC-08: exported text cells starting with = + - @ are prefixed so spreadsheets do not run them', async () => {
		const ids = seed();
		const evil = ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', 'plain'];
		for (const d of evil) {
			const id = addTx(ids.acc, ids.food, -100, '2026-11-05T12:00:00+05:30');
			raw.prepare('UPDATE transactions SET description = ? WHERE id = ?').run(d, id);
		}
		const csv = await exportCsv(d1, ids.acc);
		expect(csv).toContain('"\'=HYPERLINK(""http://x"")"');
		expect(csv).toContain('"\'+1+1"');
		expect(csv).toContain('"\'-2+3"');
		expect(csv).toContain('"\'@SUM(A1)"');
		expect(csv).toContain('"plain"');
		// Amounts stay plain numbers.
		expect(csv).toMatch(/,1\.00,Expense/);
	});

	it('past cycle detail reports totals by category and can_undo while the window is open', async () => {
		at(NOV30);
		const ids = seed();
		bigLedger(ids);
		await reset(uuid(1), '2026-11-30');
		const detail = await getPastCycle(d1, HH, uuid(1));
		expect(detail.fresh_start.can_undo).toBe(true);
		expect(detail.totals.reduce((s, t) => s + t.entries, 0)).toBe(50);
		expect(detail.settles).toHaveLength(1);
	});
});

describe('Fresh Start review fixes (F1F)', () => {
	const fkViolations = () => all('PRAGMA foreign_key_check');

	it('B1: after the newer archive is purged, undoing the older reset is refused and one account stays active', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.food, -10000, '2026-11-05T12:00:00+05:30');
		await reset(uuid(1), '2026-11-10');
		at('2026-11-25T10:00:00Z');
		await reset(uuid(2), '2026-11-25');
		const current = (await activeAccount())!.id;
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(2) });

		await expect(undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) })).rejects.toMatchObject({ code: 'newer_reset', status: 409 });
		expect(activeCount()).toBe(1);
		expect((await activeAccount())!.id).toBe(current);
	});

	it('B1: the undo-all script leaves one active account on the same state', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.food, -10000, '2026-11-05T12:00:00+05:30');
		await reset(uuid(1), '2026-11-10');
		at('2026-11-25T10:00:00Z');
		await reset(uuid(2), '2026-11-25');
		const current = (await activeAccount())!.id;
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(2) });

		raw.exec(readFileSync('scripts/fresh-start-undo-all.sql', 'utf8').replaceAll('@STAMP', '2026-12-01T00:00:00.000Z'));
		expect(activeCount()).toBe(1);
		expect((await activeAccount())!.id).toBe(current);
	});

	it('N1: the undo-all script undoes only one of two fresh starts that share a created_at stamp', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		await reset(uuid(1), '2026-11-10');
		await reset(uuid(2), '2026-11-12');
		raw.exec("UPDATE fresh_starts SET created_at = '2026-11-20T10:00:00.000Z'");
		raw.exec(readFileSync('scripts/fresh-start-undo-all.sql', 'utf8').replaceAll('@STAMP', '2026-12-01T00:00:00.000Z'));
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts WHERE undone_at IS NOT NULL')).toBe(1);
		expect(activeCount()).toBe(1);
	});

	it('B2: a bill paid earlier this cycle stays paid after a mid-cycle reset, and undo then a second reset then purge leave no FK error', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-05T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);

		await reset(uuid(1), '2026-11-20');
		const fresh = (await activeAccount())!;
		await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: 2000000 });
		const s = await summaryOf(fresh.id);
		expect(s.locked_obligations_paise).toBe(0);
		expect(s.safe_to_spend_paise).toBe(2000000);
		expect(fkViolations()).toEqual([]);

		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		expect(fkViolations()).toEqual([]);
		await reset(uuid(2), '2026-11-20');
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(2) });
		expect(fkViolations()).toEqual([]);
	});

	it('B2: purging the archive does not unlock the copied settlement', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-05T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);
		await reset(uuid(1), '2026-11-20');
		const fresh = (await activeAccount())!;
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(1) });
		expect((await summaryOf(fresh.id)).locked_obligations_paise).toBe(0);
		expect(fkViolations()).toEqual([]);
	});

	it('B3: with no budget, an unsettled earlier cycle does not carry its stale opening into safe to spend', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-10-01', '2026-10-31', 1000000);
		addTx(ids.acc, ids.food, -600000, '2026-10-10T12:00:00+05:30');
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000); // stale copy of the account balance
		addTx(ids.acc, ids.income, 5000000, '2026-11-01T12:00:00+05:30');
		expect((await summaryOf(ids.acc)).safe_to_spend_paise).toBe(5000000);
	});

	it('B3: after a Settle the confirmed opening counts', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-10-01', '2026-10-31', 1000000, true);
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.income, 5000000, '2026-11-01T12:00:00+05:30');
		expect((await summaryOf(ids.acc)).safe_to_spend_paise).toBe(6000000);
	});

	it('B4: a limited rule never passes its limit across two resets', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-08-05', limit: 12 });
		for (let i = 0; i < 6; i++) addTx(ids.acc, ids.rent, -100000, `2026-0${2 + i}-05T00:00:00+05:30`, { source: `expense:${rule}` });
		await reset(uuid(1), '2026-11-01');

		at('2027-03-20T10:00:00Z');
		await reset(uuid(2), '2027-03-01');
		const skipped = one<{ skipped_occurrences: number }>('SELECT skipped_occurrences FROM recurring_expenses WHERE id = ?', rule).skipped_occurrences;
		const posted = count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`);
		expect(posted + skipped).toBeLessThanOrEqual(12);
		expect(posted).toBe(7);
	});

	it('B5: undoing a reset does not use up a limited rule', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-11-05', limit: 3 });
		await reset(uuid(1), '2026-11-01');
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`)).toBe(1);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });

		for (const day of ['2026-11-16T04:30:00Z', '2026-12-06T04:30:00Z', '2027-01-07T04:30:00Z', '2027-02-08T04:30:00Z']) {
			at(day);
			await syncRecurringExpenses(d1, HH);
		}
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND deleted_at IS NULL', `expense:${rule}`)).toBe(3);
	});

	it('S1: an undo that loses a race writes no period on the archived account', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-10-01', '2026-10-31', 1000000);
		await reset(uuid(1), '2026-11-10');
		at('2026-11-25T10:00:00Z');
		const before = count('SELECT COUNT(*) AS n FROM reconciliation_periods WHERE account_id = ?', ids.acc);
		const realBatch = d1.batch.bind(d1);
		d1.batch = ((w: D1PreparedStatement[]) => {
			raw.prepare("UPDATE fresh_starts SET undone_at = '2026-11-25T09:59:59.000Z' WHERE id = ?").run(uuid(1));
			return realBatch(w);
		}) as typeof d1.batch;
		await expect(undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) })).rejects.toMatchObject({ code: 'not_undoable' });
		expect(count('SELECT COUNT(*) AS n FROM reconciliation_periods WHERE account_id = ?', ids.acc)).toBe(before);
	});

	it('S1: a successful undo still gives the paid bill an open cycle on the old ledger', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-10-01', '2026-10-31', 1000000);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-1', ?, ?, 'Internet', 100000)").run(U, HH);
		await reset(uuid(1), '2026-11-10');
		const fresh = (await activeAccount())!;
		const newPeriod = one<{ id: string }>('SELECT id FROM reconciliation_periods WHERE account_id = ?', fresh.id).id;
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id) VALUES ('ob-1', ?)").run(newPeriod);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		const row = one<{ account_id: string; period_start: string }>(
			"SELECT p.account_id, p.period_start FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id WHERE s.obligation_id = 'ob-1'"
		);
		expect(row).toEqual({ account_id: ids.acc, period_start: '2026-11-01' });
	});

	it('S2: the opening balance equals the typed balance minus the entries already in the new cycle', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		await reset(uuid(1), '2026-11-10');
		const fresh = (await activeAccount())!;
		addTx(fresh.id, ids.food, -30000, '2026-11-15T12:00:00+05:30');
		addTx(fresh.id, ids.income, 100000, '2026-11-16T12:00:00+05:30');
		const res = await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: 2000000 });
		expect(res.opening_balance_paise).toBe(2000000 - (100000 - 30000));
		expect(one<{ balance_paise: number }>('SELECT balance_paise FROM accounts WHERE id = ?', fresh.id).balance_paise).toBe(res.opening_balance_paise);
		expect(one<{ opening_balance_paise: number }>('SELECT opening_balance_paise FROM reconciliation_periods WHERE account_id = ?', fresh.id).opening_balance_paise).toBe(res.opening_balance_paise);
	});

	it('S3: setting the opening balance touches only the first cycle of the new ledger', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		await reset(uuid(1), '2026-11-10');
		const fresh = (await activeAccount())!;
		const next = addPeriod(fresh.id, '2026-12-01', '2026-12-31', 0);
		await setOpeningBalance(d1, { householdId: HH, freshStartId: uuid(1), balancePaise: 2000000 });
		expect(one<{ opening_balance_paise: number }>('SELECT opening_balance_paise FROM reconciliation_periods WHERE id = ?', next).opening_balance_paise).toBe(0);
	});

	it('S4: a paused rule is skipped past the reset, so reactivating it later backfills nothing', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'Rent', next: '2026-09-05' });
		raw.prepare('UPDATE recurring_expenses SET is_active = 0 WHERE id = ?').run(rule);

		await reset(uuid(1), '2026-11-01');
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`)).toBe(0);
		raw.prepare('UPDATE recurring_expenses SET is_active = 1 WHERE id = ?').run(rule);
		at('2026-11-16T04:30:00Z');
		await syncRecurringExpenses(d1, HH);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ?', `expense:${rule}`)).toBe(0);

		// Undo restores the paused rule's old schedule.
		at('2026-11-17T04:30:00Z');
		raw.prepare('UPDATE recurring_expenses SET is_active = 0 WHERE id = ?').run(rule);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		expect(one<{ next_due_at: string; skipped_occurrences: number }>('SELECT * FROM recurring_expenses WHERE id = ?', rule)).toMatchObject({ next_due_at: '2026-09-05', skipped_occurrences: 0 });
	});
});

describe('Fresh Start review fixes (F1F2)', () => {
	async function syncMonthly(from: Date, months: number) {
		for (let i = 0; i < months; i++) {
			const d = new Date(from.getTime());
			d.setUTCMonth(d.getUTCMonth() + i);
			at(d.toISOString());
			await syncRecurringExpenses(d1, HH);
		}
	}
	const liveNew = (rule: string) =>
		count("SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND deleted_at IS NULL", `expense:${rule}`);

	it('C1: purging the archive does not give a limited rule its payments back', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-08-05', limit: 12 });
		for (let i = 0; i < 6; i++) addTx(ids.acc, ids.rent, -100000, `2026-0${2 + i}-05T00:00:00+05:30`, { source: `expense:${rule}` });
		await reset(uuid(1), '2026-11-01');
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(1) });
		await syncMonthly(new Date('2026-12-06T04:30:00Z'), 14);
		const row = one<{ skipped_occurrences: number; purged_occurrences: number }>(
			'SELECT skipped_occurrences, purged_occurrences FROM recurring_expenses WHERE id = ?', rule);
		expect(row.purged_occurrences).toBe(6);
		expect(liveNew(rule) + row.skipped_occurrences + row.purged_occurrences).toBe(12);
		expect(liveNew(rule)).toBe(3);
	});

	it('C1: reset, reset, purge the first archive, undo the second: the limit still holds', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-08-05', limit: 12 });
		for (let i = 0; i < 6; i++) addTx(ids.acc, ids.rent, -100000, `2026-0${2 + i}-05T00:00:00+05:30`, { source: `expense:${rule}` });
		await reset(uuid(1), '2026-11-01');
		at('2026-12-10T10:00:00Z');
		await reset(uuid(2), '2026-12-01');
		await purgeArchive(d1, { householdId: HH, freshStartId: uuid(1) });
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(2) });
		await syncMonthly(new Date('2026-12-12T04:30:00Z'), 14);
		const row = one<{ skipped_occurrences: number; purged_occurrences: number }>(
			'SELECT skipped_occurrences, purged_occurrences FROM recurring_expenses WHERE id = ?', rule);
		expect(row.purged_occurrences).toBe(6);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND deleted_at IS NULL', `expense:${rule}`) + row.skipped_occurrences + row.purged_occurrences).toBe(12);
	});

	it('S6: a bill paid after the start date can be un-marked in the new cycle, and the entry goes with it', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-05T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);
		await reset(uuid(1), '2026-11-01');
		const fresh = (await activeAccount())!;
		const row = one<{ transaction_id: string | null }>(
			`SELECT s.transaction_id FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id WHERE p.account_id = ?`, fresh.id);
		expect(row.transaction_id).toBe(paid);
		// S8: un-marking in the new cycle soft deletes the moved entry.
		const newPeriod = one<{ period_id: string }>(
			'SELECT s.period_id FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id WHERE p.account_id = ?', fresh.id).period_id;
		await unsettleObligation(d1, 'ob-rent', newPeriod);
		expect(one<{ deleted_at: string | null }>('SELECT deleted_at FROM transactions WHERE id = ?', paid).deleted_at).not.toBeNull();
	});

	it('D1: un-mark a moved bill in the new cycle, then undo: the bill is unpaid again, no settlement points at a deleted entry', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-05T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);
		await reset(uuid(1), '2026-11-01');
		const fresh = (await activeAccount())!;
		const newPeriod = one<{ period_id: string }>(
			'SELECT s.period_id FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id WHERE p.account_id = ?', fresh.id).period_id;
		await unsettleObligation(d1, 'ob-rent', newPeriod);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		const s = await summaryOf(ids.acc);
		expect(s.safe_to_spend_paise).toBe(-1500000);
		expect(s.locked_obligations_paise).toBe(1500000);
		expect(count(
			`SELECT COUNT(*) AS n FROM obligation_settlements s JOIN transactions t ON t.id = s.transaction_id WHERE t.deleted_at IS NOT NULL`)).toBe(0);
		expect(all('PRAGMA foreign_key_check')).toEqual([]);
	});

	it('D1: un-mark, re-mark, undo: one settlement in the old cycle pointing at the live entry; un-marking it deletes that entry', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-05T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);
		await reset(uuid(1), '2026-11-01');
		const fresh = (await activeAccount())!;
		const newPeriod = one<{ period_id: string }>(
			'SELECT s.period_id FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id WHERE p.account_id = ?', fresh.id).period_id;
		await unsettleObligation(d1, 'ob-rent', newPeriod);
		await settleObligation(d1, 'ob-rent', U, newPeriod, fresh.id, '2026-11-06T12:00:00+05:30', HH);
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		const rows = all<{ period_id: string; transaction_id: string; deleted_at: string | null; period_account: string }>(
			`SELECT s.period_id, s.transaction_id, t.deleted_at, p.account_id AS period_account
			 FROM obligation_settlements s JOIN transactions t ON t.id = s.transaction_id JOIN reconciliation_periods p ON p.id = s.period_id
			 WHERE s.obligation_id = 'ob-rent'`);
		expect(rows).toHaveLength(1);
		expect(rows[0].deleted_at).toBeNull();
		expect(rows[0].period_account).toBe(ids.acc);
		await unsettleObligation(d1, 'ob-rent', rows[0].period_id);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE id = ? AND deleted_at IS NULL', rows[0].transaction_id)).toBe(0);
	});

	it('D2: undo after the cycle rolls over keeps last cycle\'s bill mark in last cycle, so the new cycle still locks the bill', async () => {
		at('2026-11-28T10:00:00Z');
		const ids = seed();
		const old = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		const paid = addTx(ids.acc, ids.rent, -1500000, '2026-11-26T12:00:00+05:30', { period: old });
		raw.prepare("INSERT INTO obligation_settlements (obligation_id, period_id, transaction_id) VALUES ('ob-rent', ?, ?)").run(old, paid);
		await reset(uuid(1), '2026-11-25');
		at('2026-12-03T10:00:00Z');
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		const rows = all<{ period_start: string; transaction_id: string | null }>(
			`SELECT p.period_start, s.transaction_id FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id
			 WHERE s.obligation_id = 'ob-rent' AND p.account_id = ?`, ids.acc);
		expect(rows).toEqual([{ period_start: '2026-11-01', transaction_id: paid }]);
		expect((await summaryOf(ids.acc)).locked_obligations_paise).toBe(1500000);
		expect(all('PRAGMA foreign_key_check')).toEqual([]);
	});

	it('D2: a bill marked in the new cycle before a rollover undo lands in the old ledger\'s same cycle, not the current one', async () => {
		at('2026-11-28T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 0);
		raw.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise) VALUES ('ob-rent', ?, ?, 'Rent', 1500000)").run(U, HH);
		await reset(uuid(1), '2026-11-25');
		const fresh = (await activeAccount())!;
		const newPeriod = one<{ id: string }>('SELECT id FROM reconciliation_periods WHERE account_id = ?', fresh.id).id;
		at('2026-11-27T10:00:00Z');
		await settleObligation(d1, 'ob-rent', U, newPeriod, fresh.id, '2026-11-27T12:00:00+05:30', HH);
		at('2026-12-03T10:00:00Z');
		await undoFreshStart(d1, { householdId: HH, freshStartId: uuid(1) });
		const rows = all<{ period_start: string }>(
			`SELECT p.period_start FROM obligation_settlements s JOIN reconciliation_periods p ON p.id = s.period_id
			 WHERE s.obligation_id = 'ob-rent' AND p.account_id = ?`, ids.acc);
		expect(rows).toEqual([{ period_start: '2026-11-01' }]);
		expect((await summaryOf(ids.acc)).locked_obligations_paise).toBe(1500000);
	});

	it('S7: after "Settle only this cycle" an older open cycle does not switch the confirmed opening off', async () => {
		at('2026-12-10T10:00:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-10-01', '2026-10-31', 500000);
		addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000, true);
		addPeriod(ids.acc, '2026-12-01', '2026-12-31', 1000000);
		expect((await summaryOf(ids.acc)).safe_to_spend_paise).toBe(1000000);
	});

	it('N5: a paused limited rule keeps its remaining payments after a reset', async () => {
		at('2026-11-15T04:30:00Z');
		const ids = seed();
		addPeriod(ids.acc, '2026-11-01', '2026-11-30');
		const rule = addRule('expense', { name: 'EMI', next: '2026-09-05', limit: 12 });
		for (let i = 0; i < 6; i++) addTx(ids.acc, ids.rent, -100000, `2026-0${3 + i}-05T00:00:00+05:30`, { source: `expense:${rule}` });
		raw.prepare('UPDATE recurring_expenses SET is_active = 0 WHERE id = ?').run(rule);
		await reset(uuid(1), '2026-11-01');
		raw.prepare('UPDATE recurring_expenses SET is_active = 1 WHERE id = ?').run(rule);
		await syncMonthly(new Date('2026-12-06T04:30:00Z'), 14);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE recurring_source = ? AND deleted_at IS NULL', `expense:${rule}`)).toBe(12);
	});
});

describe('Fresh Start rollback scripts', () => {
	const runScript = (file: string, stamp?: string) => {
		let sql = readFileSync(file, 'utf8');
		if (stamp) sql = sql.replaceAll('@STAMP', stamp);
		raw.exec(sql);
	};

	it('undo-all restores the original ledger, one layer per run, then the down file drops the schema', async () => {
		at('2026-11-20T10:00:00Z');
		const ids = seed();
		const p = addPeriod(ids.acc, '2026-11-01', '2026-11-30', 1000000);
		addTx(ids.acc, ids.food, -10000, '2026-11-05T12:00:00+05:30', { period: p });
		addTx(ids.acc, ids.food, -20000, '2026-11-12T12:00:00+05:30');
		addRule('expense', { name: 'Rent', next: '2026-11-05' });
		const original = txSnapshot();
		const rule = one<Record<string, unknown>>("SELECT next_due_at, last_posted_at, skipped_occurrences, account_id FROM recurring_expenses WHERE name = 'Rent'");

		await reset(uuid(1), '2026-11-10');
		at('2026-11-25T10:00:00Z');
		await reset(uuid(2), '2026-11-25');
		expect(activeCount()).toBe(1);

		runScript('scripts/fresh-start-undo-all.sql', '2026-12-01T00:00:00.000Z');
		runScript('scripts/fresh-start-undo-all.sql', '2026-12-01T00:00:01.000Z');
		expect(count('SELECT COUNT(*) AS n FROM fresh_starts WHERE undone_at IS NULL AND purged_at IS NULL')).toBe(0);
		expect((await activeAccount())!.id).toBe(ids.acc);
		expect(txSnapshot().filter((t) => original.some((o) => o.id === t.id))).toEqual(original);
		expect(one("SELECT next_due_at, last_posted_at, skipped_occurrences, account_id FROM recurring_expenses WHERE name = 'Rent'")).toEqual(rule);

		runScript('scripts/rollback/0030_fresh_start.down.sql');
		expect(count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'fresh_start%' OR name = 'idx_accounts_household_active'")).toBe(0);
		expect(all<{ name: string }>("SELECT name FROM pragma_table_info('accounts')").map((c) => c.name)).not.toContain('archived_at');
	});

	it('the down file works on a fresh install with no fresh starts', () => {
		runScript('scripts/rollback/0030_fresh_start.down.sql');
		expect(count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'fresh_start%'")).toBe(0);
	});
});
