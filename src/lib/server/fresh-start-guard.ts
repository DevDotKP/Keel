import { json } from '@sveltejs/kit';
import type { Account } from '$lib/types';
import { istMidnight, formatShortDay } from '$lib/time/ist';

/**
 * A ledger started by a Fresh Start cannot take entries dated before its start date:
 * those belong to the archive. Returns a 409 response, or null when the date is fine.
 */
export function beforeFreshStart(account: Pick<Account, 'cycle_start_date'>, occurredAt: string): Response | null {
	const start = account.cycle_start_date;
	if (!start) return null;
	if (Date.parse(occurredAt) >= Date.parse(istMidnight(start))) return null;
	const day = formatShortDay(start);
	return json(
		{
			code: 'before_fresh_start',
			message: `That date is before your fresh start on ${day}. Pick ${day} or later.`
		},
		{ status: 409 }
	);
}
