import { describe, it, expect, afterEach, vi } from 'vitest';
import { istNow, todayIst, istMidnight, addDaysYmd, cycleLabel } from './ist';
import { computePeriod } from '$lib/server/queries/periods';

const realTz = process.env.TZ;
afterEach(() => {
	vi.useRealTimers();
	if (realTz === undefined) delete process.env.TZ;
	else process.env.TZ = realTz;
});

for (const tz of ['UTC', 'Asia/Kolkata']) {
	describe(`IST boundaries with host TZ=${tz}`, () => {
		const setup = (iso: string) => {
			process.env.TZ = tz;
			vi.useFakeTimers();
			vi.setSystemTime(new Date(iso));
		};

		it('18:29Z on 30 Nov is still November in IST', () => {
			setup('2026-11-30T18:29:00Z');
			expect(todayIst()).toBe('2026-11-30');
			expect(computePeriod('monthly', 'sunday', istNow()).start).toBe('2026-11-01');
		});

		it('18:31Z on 30 Nov is already December in IST', () => {
			setup('2026-11-30T18:31:00Z');
			expect(todayIst()).toBe('2026-12-01');
			expect(computePeriod('monthly', 'sunday', istNow()).start).toBe('2026-12-01');
		});

		it('istNow local getters read IST wall time', () => {
			setup('2026-11-30T18:45:00Z');
			const d = istNow();
			expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 11, 1, 0, 15]);
		});
	});
}

describe('IST helpers', () => {
	it('istMidnight stamps the +05:30 offset', () => {
		expect(istMidnight('2026-12-01')).toBe('2026-12-01T00:00:00+05:30');
		expect(Date.parse(istMidnight('2026-12-01'))).toBe(Date.parse('2026-11-30T18:30:00Z'));
	});

	it('addDaysYmd crosses month and year ends', () => {
		expect(addDaysYmd('2026-11-30', 1)).toBe('2026-12-01');
		expect(addDaysYmd('2026-12-31', 1)).toBe('2027-01-01');
		expect(addDaysYmd('2026-03-01', -1)).toBe('2026-02-28');
	});
});

describe('cycleLabel', () => {
	it('cycleLabel month and range', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-11-10T06:30:00Z'));
		expect(cycleLabel('2026-10-01', '2026-10-31')).toBe('October');
		expect(cycleLabel('2025-12-01', '2025-12-31')).toBe('December 2025');
		expect(cycleLabel('2026-02-01', '2026-02-28')).toBe('February');
		expect(cycleLabel('2026-10-25', '2026-11-24')).toBe('25 Oct to 24 Nov');
		expect(cycleLabel('2026-11-23', '2026-11-29')).toBe('23 Nov to 29 Nov');
		expect(cycleLabel('2026-10-01', '2026-10-30')).toBe('1 Oct to 30 Oct');
	});
});
