// Q03 settle state (routing/tasks/Q03.md section 10, worked examples E1 to E11).
// In-memory SQLite with every migration applied; only Date is faked so the shim's yields keep working.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeTestDb } from '../test/d1';
import {
	harbourPeriod,
	amnestyOlderPeriods,
	getSettleView,
	getAccountSummary,
	getRunway,
	getOrCreateCurrentPeriod,
	SettleConflictError,
	NotSettleableError,
	PastCycleSettledError
} from './periods';
import { settleObligation } from './obligations';
import { POST as harbourRoute } from '../../../routes/api/periods/[id]/harbour/+server';
import { POST as amnestyRoute } from '../../../routes/api/periods/amnesty/+server';

const U = 'user-1';
const HH = U;
const ACC = 'acc-1';
const R = (rupees: number) => rupees * 100;

let d1: D1Database;
let raw: DatabaseSync;
let n = 0;

function at(iso: string) {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(iso));
}
// 09:00 IST on the given 2026 day.
const ist9 = (md: string) => `2026-${md}T03:30:00Z`;

const one = <T>(sql: string, ...a: (string | number | null)[]): T => raw.prepare(sql).get(...a) as T;
const all = <T>(sql: string, ...a: (string | number | null)[]): T[] => raw.prepare(sql).all(...a) as T[];
const count = (sql: string, ...a: (string | number | null)[]): number => one<{ n: number }>(sql, ...a).n;

function seed() {
	const run = (sql: string, ...a: (string | number | null)[]) => raw.prepare(sql).run(...a);
	run("INSERT INTO users (id, email) VALUES (?, 'a@example.com')", U);
	run("INSERT INTO households (id, name, created_by) VALUES (?, 'Personal', ?)", HH, U);
	run("INSERT INTO household_members (household_id, user_id, role) VALUES (?, ?, 'admin')", HH, U);
	run("INSERT INTO settings (user_id, harbour_cadence, harbour_day, onboarded) VALUES (?, 'monthly', 'sunday', 1)", U);
	const cat = (id: string, name: string, kind: string) =>
		run('INSERT INTO categories (id, user_id, household_id, name, kind) VALUES (?, ?, ?, ?, ?)', id, U, HH, name, kind);
	cat('cat-uncat', 'Uncategorized', 'expense');
	cat('cat-income', 'Income', 'income');
	cat('cat-food', 'Food', 'expense');
	cat('cat-rent', 'Rent', 'expense');
	run("INSERT INTO accounts (id, user_id, household_id, name, balance_paise) VALUES (?, ?, ?, 'Spending', ?)", ACC, U, HH, R(50000));
}

function addTx(amount: number, occurredDay: string, period: string | null = null, acct = ACC): string {
	const id = `tx-${++n}`;
	raw
		.prepare(
			`INSERT INTO transactions (id, account_id, category_id, period_id, amount_paise, description, occurred_at, entered_at, entered_by)
			 VALUES (?, ?, 'cat-food', ?, ?, ?, ?, '2026-11-01 05:00:00', ?)`
		)
		.run(id, acct, period, amount, `entry ${n}`, `${occurredDay}T12:00:00+05:30`, U);
	return id;
}

function addPeriod(
	start: string,
	end: string,
	opening: number,
	sealedAt: string | null = null,
	closing: number | null = null,
	cadence: 'monthly' | 'weekly' = 'monthly',
	acct = ACC
): string {
	const id = `per-${acct}-${start}`;
	raw
		.prepare(
			`INSERT INTO reconciliation_periods (id, account_id, period_start, period_end, cadence, opening_balance_paise, closing_balance_paise, harboured_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(id, acct, start, end, cadence, opening, sealedAt ? (closing ?? opening) : null, sealedAt);
	return id;
}

const SEP = ['2026-09-01', '2026-09-30'] as const;
const OCT = ['2026-10-01', '2026-10-31'] as const;
const NOV = ['2026-11-01', '2026-11-30'] as const;

const settle = (id: string, closing: number, currentStart: string, expectedSeq?: number) =>
	harbourPeriod(d1, id, ACC, closing, { currentStart, expectedSeq });
const periodAt = (start: string) =>
	one<Record<string, number | string | null>>('SELECT * FROM reconciliation_periods WHERE account_id = ? AND period_start = ?', ACC, start);
const period = (id: string) => one<Record<string, number | string | null>>('SELECT * FROM reconciliation_periods WHERE id = ?', id);
const adjustments = (periodId?: string) =>
	all<{ amount_paise: number; period_id: string; occurred_at: string }>(
		`SELECT amount_paise, period_id, occurred_at FROM transactions WHERE description = 'Harbour adjustment' ${periodId ? 'AND period_id = ?' : ''}`,
		...(periodId ? [periodId] : [])
	);
const openCount = () => count('SELECT COUNT(*) AS n FROM reconciliation_periods WHERE account_id = ? AND harboured_at IS NULL', ACC);
const summary = () => getAccountSummary(d1, ACC, 'monthly', 'sunday');

beforeEach(() => {
	({ d1, raw } = makeTestDb());
	n = 0;
	seed();
});
afterEach(() => vi.useRealTimers());

describe('Q03 settle state', () => {
	it('MONEY-01 E1 late settle closes October with drift 0', async () => {
		at(ist9('11-01'));
		addPeriod(...SEP, R(50000), '2026-10-01 00:00:00');
		const oct = addPeriod(...OCT, R(50000));
		addTx(-R(20000), '2026-10-05');

		const s = await summary(); // creates Nov on its first load
		expect(periodAt('2026-11-01').opening_balance_paise).toBe(R(30000));
		expect(s.open_periods).toBe(2);

		const view = await getSettleView(d1, ACC, 'monthly', 'sunday');
		expect(view).toMatchObject({ state: 'overdue', grace_until: '2026-11-07', older_open: 1 });
		expect(view.target).toMatchObject({ id: oct, estimate_paise: R(30000) });

		const res = await settle(oct, R(30000), NOV[0], 0);
		expect(res.sealedOlder).toBe(0);
		expect(adjustments()).toHaveLength(0);
		expect(period(oct)).toMatchObject({ closing_balance_paise: R(30000), sealed_by: 'settle', settle_seq: 1 });
		expect(periodAt('2026-11-01').opening_balance_paise).toBe(R(30000));
		expect((await summary()).open_periods).toBe(1);
		expect((await getSettleView(d1, ACC, 'monthly', 'sunday')).state).toBe('open');
	});

	it('MONEY-01 E1b late settle gap rebases November', async () => {
		at(ist9('11-01'));
		addPeriod(...SEP, R(50000), '2026-10-01 00:00:00');
		const oct = addPeriod(...OCT, R(50000));
		addTx(-R(20000), '2026-10-05');
		await summary();

		await settle(oct, R(29000), NOV[0], 0);
		const adj = adjustments(oct);
		expect(adj).toHaveLength(1);
		expect(adj[0]).toMatchObject({ amount_paise: -R(1000), occurred_at: '2026-10-31T23:59:59.000Z' });
		expect(periodAt('2026-11-01').opening_balance_paise).toBe(R(29000));
	});

	it('DATA-04 E2 test G shows 29000', async () => {
		at(ist9('11-02'));
		addPeriod(...OCT, R(50000));
		addTx(-R(20000), '2026-10-05');
		await summary();
		expect(periodAt('2026-11-01').opening_balance_paise).toBe(R(30000));
		addTx(-R(1000), '2026-11-02');
		expect((await summary()).remaining_paise).toBe(R(29000));
	});

	it('DATA-04 E2 backdated entry moves the count', async () => {
		at(ist9('11-02'));
		addPeriod(...OCT, R(50000));
		addTx(-R(20000), '2026-10-05');
		await summary();
		addTx(-R(1000), '2026-11-02');
		addTx(-R(500), '2026-10-30');
		expect((await summary()).remaining_paise).toBe(R(28500));
		expect(periodAt('2026-11-01').opening_balance_paise).toBe(R(30000)); // nothing written on read
	});

	/** E3 seed: Nov open at 50,000, -3,000 on 5 Nov, settled at 47,000 on 10 Nov; then -1,500 and rent 15,000. */
	async function e3() {
		at(ist9('11-10'));
		const nov = addPeriod(...NOV, R(50000));
		addTx(-R(3000), '2026-11-05');
		await settle(nov, R(47000), NOV[0], 0);
		at(ist9('11-12'));
		addTx(-R(1500), '2026-11-12');
		raw
			.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise, category_id) VALUES ('obl-rent', ?, ?, 'Rent', ?, 'cat-rent')")
			.run(U, HH, R(15000));
		at(ist9('11-15'));
		await settleObligation(d1, 'obl-rent', U, nov, ACC, '2026-11-15T09:00:00.000Z', HH);
		return nov;
	}

	it('UX-03 E3 settled state and count after early settle', async () => {
		const nov = await e3();
		expect(adjustments()).toHaveLength(0);
		const view = await getSettleView(d1, ACC, 'monthly', 'sunday');
		expect(view.state).toBe('settled');
		expect(view.target).toMatchObject({ id: nov, estimate_paise: R(30500) });
		expect((await summary()).remaining_paise).toBe(R(30500));
	});

	it('MONEY-08 E3 sealed gap 0', async () => {
		const nov = await e3();
		const later = all<{ period_id: string | null }>("SELECT period_id FROM transactions WHERE description IN ('Rent') OR description = 'entry 2'");
		expect(later.every((t) => t.period_id === null)).toBe(true);
		const p = period(nov);
		const sum = one<{ s: number }>('SELECT COALESCE(SUM(amount_paise), 0) AS s FROM transactions WHERE period_id = ?', nov).s;
		expect((p.closing_balance_paise as number) - ((p.opening_balance_paise as number) + sum)).toBe(0);
	});

	it('UX-03 E3b correction drift 0', async () => {
		const nov = await e3();
		await settle(nov, R(30500), NOV[0], 1);
		expect(adjustments()).toHaveLength(0);
		expect(period(nov).settle_seq).toBe(2);
		expect(count('SELECT COUNT(*) AS n FROM transactions WHERE period_id = ? AND description != ?', nov, 'x')).toBe(3);
	});

	it('UX-03 E3c next cycle opens at 30500', async () => {
		await e3();
		at(ist9('12-01'));
		await getAccountSummary(d1, ACC, 'monthly', 'sunday');
		expect(periodAt('2026-12-01').opening_balance_paise).toBe(R(30500));
	});

	it('RUNWAY E3 runway base 30500', async () => {
		await e3();
		expect((await getRunway(d1, ACC, 'monthly', 'sunday')).balance_paise).toBe(R(30500));
	});

	it('DATA-13 E4 one succeeds one conflict one adjustment', async () => {
		at(ist9('11-20'));
		const nov = addPeriod(...NOV, R(50000));
		addTx(-R(5000), '2026-11-05');
		const out = await Promise.allSettled([settle(nov, R(44000), NOV[0], 0), settle(nov, R(44000), NOV[0], 0)]);
		expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
		const lost = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
		expect(lost.reason).toBeInstanceOf(SettleConflictError);
		expect(adjustments()).toHaveLength(1);
		expect(adjustments()[0].amount_paise).toBe(-R(1000));
		expect(period(nov)).toMatchObject({ closing_balance_paise: R(44000), settle_seq: 1 });
	});

	it('DATA-13 E4b stale seq conflicts', async () => {
		at(ist9('11-20'));
		const nov = addPeriod(...NOV, R(50000));
		addTx(-R(5000), '2026-11-05');
		await settle(nov, R(44000), NOV[0], 0);
		const before = count('SELECT COUNT(*) AS n FROM transactions');
		await expect(settle(nov, R(44000), NOV[0], 0)).rejects.toBeInstanceOf(SettleConflictError);
		expect(count('SELECT COUNT(*) AS n FROM transactions')).toBe(before);
	});

	it('DATA-14 E5 one row loser no-op', async () => {
		at(ist9('11-10'));
		const nov = addPeriod(...NOV, R(50000));
		raw
			.prepare("INSERT INTO obligations (id, user_id, household_id, name, amount_paise, category_id) VALUES ('obl-rent', ?, ?, 'Rent', ?, 'cat-rent')")
			.run(U, HH, R(15000));
		const call = () => settleObligation(d1, 'obl-rent', U, nov, ACC, '2026-11-10T09:00:00.000Z', HH);
		await Promise.all([call(), call()]);
		expect(count("SELECT COUNT(*) AS n FROM transactions WHERE description = 'Rent'")).toBe(1);
		expect(count('SELECT COUNT(*) AS n FROM obligation_settlements')).toBe(1);
	});

	/** E6b seed: three open cycles whose openings are all the stale 50,000. */
	function e6b() {
		const sep = addPeriod(...SEP, R(50000));
		const oct = addPeriod(...OCT, R(50000));
		const nov = addPeriod(...NOV, R(50000));
		addTx(-R(10000), '2026-09-10');
		addTx(-R(20000), '2026-10-10');
		addTx(-R(1000), '2026-11-10');
		return { sep, oct, nov };
	}

	it('UX-02 E6 amnesty from legacy state', async () => {
		at(ist9('11-20'));
		addPeriod(...SEP, R(50000));
		addPeriod(...OCT, R(50000));
		const nov = addPeriod(...NOV, R(50000), '2026-11-10 00:00:00', R(40000));
		expect(await amnestyOlderPeriods(d1, ACC, NOV[0])).toEqual({ sealed: 2 });
		expect(await amnestyOlderPeriods(d1, ACC, NOV[0])).toEqual({ sealed: 0 });
		expect(openCount()).toBe(0);
		expect(period(nov)).toMatchObject({ opening_balance_paise: R(50000), closing_balance_paise: R(40000) });
		expect(adjustments()).toHaveLength(0);
	});

	it('UX-02 E6b amnesty chain', async () => {
		at(ist9('11-20'));
		const { sep, oct, nov } = e6b();
		await amnestyOlderPeriods(d1, ACC, NOV[0]);
		expect(period(sep)).toMatchObject({ closing_balance_paise: R(40000), sealed_by: 'amnesty' });
		expect(period(oct)).toMatchObject({ opening_balance_paise: R(40000), closing_balance_paise: R(20000) });
		expect(period(nov).opening_balance_paise).toBe(R(20000));
		expect((await summary()).remaining_paise).toBe(R(19000));
		expect(one<{ b: number }>('SELECT balance_paise AS b FROM accounts WHERE id = ?', ACC).b).toBe(R(50000));
		expect(adjustments()).toHaveLength(0);
	});

	it('UX-02 E7 settle sweeps older cycles', async () => {
		at(ist9('11-20'));
		const { sep, oct, nov } = e6b();
		const res = await settle(nov, R(18000), NOV[0], 0);
		expect(res).toEqual({ sealedOlder: 2 });
		expect(period(sep)).toMatchObject({ closing_balance_paise: R(40000), sealed_by: 'amnesty' });
		expect(period(oct)).toMatchObject({ closing_balance_paise: R(20000), sealed_by: 'amnesty' });
		expect(adjustments()).toHaveLength(1);
		expect(adjustments(nov)[0].amount_paise).toBe(-R(1000));
		expect(period(nov)).toMatchObject({ closing_balance_paise: R(18000), sealed_by: 'settle' });
		expect(openCount()).toBe(0);
	});

	it('MONEY-01 E8 outside grace refused', async () => {
		at(ist9('11-08'));
		const oct = addPeriod(...OCT, R(50000));
		addPeriod(...NOV, R(30000));
		await expect(settle(oct, R(30000), NOV[0], 0)).rejects.toBeInstanceOf(NotSettleableError);
		const view = await getSettleView(d1, ACC, 'monthly', 'sunday');
		expect(view.state).toBe('catch_up');
		expect(view.target?.period_start).toBe(NOV[0]);
	});

	it('E8b newer settled refused', async () => {
		at(ist9('11-03'));
		const oct = addPeriod(...OCT, R(50000));
		addPeriod(...NOV, R(30000), '2026-11-02 00:00:00', R(29000));
		await expect(settle(oct, R(30000), NOV[0], 0)).rejects.toBeInstanceOf(NotSettleableError);
		const view = await getSettleView(d1, ACC, 'monthly', 'sunday');
		expect(view.state).toBe('catch_up');
		expect(view.target).toBeNull();
	});

	it('E8c past settled refused', async () => {
		at(ist9('10-20'));
		const sep = addPeriod(...SEP, R(50000), '2026-10-01 00:00:00');
		addPeriod(...OCT, R(50000), '2026-10-10 00:00:00');
		await expect(settle(sep, R(50000), OCT[0], 0)).rejects.toBeInstanceOf(PastCycleSettledError);
	});

	it('E9 open and due states', async () => {
		addPeriod(...NOV, R(50000));
		const states: string[] = [];
		for (const day of ['11-27', '11-28', '11-30']) {
			at(`2026-${day}T06:30:00Z`);
			const v = await getSettleView(d1, ACC, 'monthly', 'sunday');
			states.push(v.state);
			expect(v.next_settle_on).toBe('2026-11-30');
		}
		expect(states).toEqual(['open', 'due', 'due']);
	});

	it('E10 weekly grace', async () => {
		addPeriod('2026-11-23', '2026-11-29', R(50000), null, null, 'weekly');
		addPeriod('2026-11-30', '2026-12-06', R(50000), null, null, 'weekly');
		at('2026-12-02T03:30:00Z');
		const a = await getSettleView(d1, ACC, 'weekly', 'sunday');
		expect(a).toMatchObject({ state: 'overdue', grace_until: '2026-12-02' });
		at('2026-12-03T03:30:00Z');
		expect((await getSettleView(d1, ACC, 'weekly', 'sunday')).state).toBe('catch_up');
	});

	it('E11 fresh start ledger keeps its opening', async () => {
		at(ist9('11-20'));
		raw
			.prepare("INSERT INTO accounts (id, user_id, household_id, name, balance_paise) VALUES ('acc-2', ?, ?, 'Fresh', ?)")
			.run(U, HH, R(12000));
		const s = await getAccountSummary(d1, 'acc-2', 'monthly', 'sunday');
		expect(s.current_period.opening_balance_paise).toBe(R(12000));
		const res = await harbourPeriod(d1, s.current_period.id, 'acc-2', R(12000), { currentStart: NOV[0] });
		expect(res.sealedOlder).toBe(0);
	});

	describe('routes', () => {
		const ev = (userId: string | null, body: unknown, id = 'x') =>
			({
				platform: { env: { DB: d1 } },
				locals: { userId, householdId: userId ? HH : null },
				params: { id },
				request: new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
			}) as never;

		it('harbour 409 settle_conflict', async () => {
			at(ist9('11-20'));
			const cur = (await getOrCreateCurrentPeriod(d1, ACC, 'monthly', 'sunday')).id;
			const res = (await harbourRoute(ev(U, { closing_balance_paise: R(1), expected_settle_seq: 5 }, cur))) as Response;
			expect(res.status).toBe(409);
			expect(((await res.json()) as { code: string }).code).toBe('settle_conflict');
		});

		it('harbour 409 not_settleable', async () => {
			at(ist9('11-20'));
			const oct = addPeriod(...OCT, R(50000));
			addPeriod(...NOV, R(30000));
			const res = (await harbourRoute(ev(U, { closing_balance_paise: R(1) }, oct))) as Response;
			expect(res.status).toBe(409);
			expect(((await res.json()) as { code: string }).code).toBe('not_settleable');
		});

		it('harbour foreign period 404', async () => {
			at(ist9('11-20'));
			await expect(harbourRoute(ev(U, { closing_balance_paise: R(1) }, 'nope'))).rejects.toMatchObject({ status: 404 });
		});

		it('amnesty 200 sealed 0 when nothing open', async () => {
			at(ist9('11-20'));
			const res = (await amnestyRoute(ev(U, {}))) as Response;
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true, sealed: 0 });
		});

		it('amnesty 401 without session', async () => {
			await expect(amnestyRoute(ev(null, {}))).rejects.toMatchObject({ status: 401 });
		});
	});
});
