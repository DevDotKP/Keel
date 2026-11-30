import { describe, it, expect } from 'vitest';
import { occurrenceAt, planFreshStart, type ScheduleRule } from './schedule';

const rule = (over: Partial<ScheduleRule> = {}): ScheduleRule => ({
	frequency: 'monthly',
	start_date: null,
	next_due_at: '2026-01-31',
	end_date: null,
	occurrence_limit: null,
	due_time: null,
	...over
});

describe('occurrenceAt', () => {
	it('monthly 31 Jan gives 31 Jan, 28 Feb, 31 Mar, 30 Apr (no drift)', () => {
		const r = rule({ start_date: '2026-01-31' });
		expect([0, 1, 2, 3].map((k) => occurrenceAt(r, k).date)).toEqual([
			'2026-01-31',
			'2026-02-28',
			'2026-03-31',
			'2026-04-30'
		]);
	});

	it('weekly and bi-weekly add whole days', () => {
		const w = rule({ frequency: 'weekly', start_date: '2026-11-02' });
		expect([0, 1, 5].map((k) => occurrenceAt(w, k).date)).toEqual(['2026-11-02', '2026-11-09', '2026-12-07']);
		const b = rule({ frequency: 'bi_weekly', start_date: '2026-11-02' });
		expect(occurrenceAt(b, 2).date).toBe('2026-11-30');
	});

	it('yearly 29 Feb clamps in common years and returns in leap years', () => {
		const y = rule({ frequency: 'yearly', start_date: '2028-02-29' });
		expect([0, 1, 4].map((k) => occurrenceAt(y, k).date)).toEqual(['2028-02-29', '2029-02-28', '2032-02-29']);
	});

	it('quarterly crosses a year end', () => {
		const q = rule({ frequency: 'quarterly', start_date: '2026-11-15' });
		expect(occurrenceAt(q, 1).date).toBe('2027-02-15');
	});

	it('stamps IST midnight, or due_time in IST', () => {
		expect(occurrenceAt(rule({ start_date: '2026-11-05' }), 0).at).toBe('2026-11-05T00:00:00+05:30');
		expect(occurrenceAt(rule({ start_date: '2026-11-05', due_time: '18:00' }), 0).at).toBe(
			'2026-11-05T18:00:00+05:30'
		);
	});
});

const START = '2026-11-01T00:00:00+05:30';
const NOW = '2026-11-15T10:00:00+05:30';

describe('planFreshStart', () => {
	it('E6: rent due on the 5th, last posted 5 Aug, reset 15 Nov with start 1 Nov', () => {
		const r = rule({ next_due_at: '2026-09-05' });
		const plan = planFreshStart(r, START, NOW, 3);
		expect(plan.skipped).toBe(2);
		expect(plan.toPost).toEqual([{ date: '2026-11-05', at: '2026-11-05T00:00:00+05:30' }]);
		expect(new Date(Date.parse(plan.nextDueAt) + 330 * 60_000).toISOString().slice(0, 10)).toBe('2026-12-05');
	});

	it('E7: a 12-occurrence EMI with 6 posted and 3 skipped stops at 12 in total', () => {
		const r = rule({ next_due_at: '2026-08-05', occurrence_limit: 12 });
		// Aug, Sep, Oct skipped (start 1 Nov), Nov posted; limit leaves room for 3 more posts only.
		const plan = planFreshStart(r, START, '2027-03-15T10:00:00+05:30', 6);
		expect(plan.skipped).toBe(3);
		expect(plan.toPost.map((p) => p.date)).toEqual(['2026-11-05', '2026-12-05', '2027-01-05']);
		expect(6 + plan.skipped + plan.toPost.length).toBe(12);
	});

	it('skipped occurrences count toward the limit before anything posts', () => {
		const r = rule({ next_due_at: '2026-08-05', occurrence_limit: 3 });
		const plan = planFreshStart(r, START, NOW, 0);
		expect(plan.skipped).toBe(3);
		expect(plan.toPost).toEqual([]);
	});

	it('end date is inclusive', () => {
		const r = rule({ next_due_at: '2026-11-05', end_date: '2026-12-05', frequency: 'monthly' });
		const plan = planFreshStart(r, START, '2027-02-15T10:00:00+05:30', 0);
		expect(plan.toPost.map((p) => p.date)).toEqual(['2026-11-05', '2026-12-05']);
	});

	it('a rule with due_time 18:00 is not due at 10:00 IST on its day', () => {
		const r = rule({ next_due_at: '2026-11-15T12:30:00.000Z', due_time: '18:00', start_date: '2026-10-15' });
		const plan = planFreshStart(r, START, '2026-11-15T10:00:00+05:30', 0);
		expect(plan.toPost).toEqual([]);
		expect(plan.nextDueAt).toBe('2026-11-15T12:30:00.000Z');
		const later = planFreshStart(r, START, '2026-11-15T19:00:00+05:30', 0);
		expect(later.toPost.map((p) => p.at)).toEqual(['2026-11-15T18:00:00+05:30']);
	});

	it('weekly rule: skips before the start date, posts from it', () => {
		const r = rule({ frequency: 'weekly', next_due_at: '2026-10-19' });
		const plan = planFreshStart(r, START, NOW, 0);
		expect(plan.skipped).toBe(2); // 19 Oct, 26 Oct
		expect(plan.toPost.map((p) => p.date)).toEqual(['2026-11-02', '2026-11-09']);
	});

	it('a rule not yet due has nothing to skip or post', () => {
		const plan = planFreshStart(rule({ next_due_at: '2026-12-05' }), START, NOW, 0);
		expect(plan.skipped).toBe(0);
		expect(plan.toPost).toEqual([]);
	});
});
