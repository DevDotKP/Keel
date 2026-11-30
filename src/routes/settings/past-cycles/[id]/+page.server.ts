import type { PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { isHouseholdAdmin } from '$lib/server/household-admin';
import { FreshStartError, getPastCycle } from '$lib/server/queries/fresh-start';
import { listTransactions } from '$lib/server/queries/transactions';
import { listCategories } from '$lib/server/queries/categories';
import { formatShortDay } from '$lib/time/ist';

export const load: PageServerLoad = async ({ platform, locals, params, setHeaders }) => {
	if (platform?.env?.FRESH_START_ENABLED !== 'true') error(404, 'Not found');
	if (!locals.userId) redirect(302, '/auth');
	setHeaders({ 'cache-control': 'private, no-store' });
	const db = getDb(platform);
	const hid = locals.householdId ?? locals.userId;

	try {
		// The id must be a live fresh start of this household; getPastCycle checks it before any ledger read.
		const cycle = await getPastCycle(db, hid, params.id);
		const [entries, categories, isAdmin] = await Promise.all([
			listTransactions(db, { account_id: cycle.fresh_start.archived_account_id, limit: 1000 }),
			listCategories(db, hid),
			isHouseholdAdmin(db, locals.userId, hid)
		]);
		const fs = cycle.fresh_start;
		return {
			id: fs.id,
			isAdmin,
			canUndo: fs.can_undo,
			entryCount: fs.archived_entry_count,
			range:
				fs.archive_from && fs.archive_to
					? `${formatShortDay(fs.archive_from.slice(0, 10))} to ${formatShortDay(fs.archive_to.slice(0, 10))}`
					: 'No entries',
			undoUntil: formatShortDay(new Date(Date.parse(fs.undo_until) + 330 * 60_000).toISOString().slice(0, 10)),
			totals: cycle.totals,
			settles: cycle.settles,
			entries,
			categoryNames: Object.fromEntries(categories.map((c) => [c.id, c.name]))
		};
	} catch (e) {
		if (e instanceof FreshStartError) error(e.status === 401 ? 401 : 404, 'Not found');
		throw e;
	}
};
