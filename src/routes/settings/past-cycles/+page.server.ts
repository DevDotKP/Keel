import type { PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { getReadDb } from '$lib/server/db';
import { listPastCycles } from '$lib/server/queries/fresh-start';
import { formatShortDay } from '$lib/time/ist';

export const load: PageServerLoad = async ({ platform, locals, setHeaders }) => {
	if (platform?.env?.FRESH_START_ENABLED !== 'true') error(404, 'Not found');
	if (!locals.userId) redirect(302, '/auth');
	setHeaders({ 'cache-control': 'private, no-store' });
	const hid = locals.householdId ?? locals.userId;
	const list = await listPastCycles(getReadDb(platform), hid);
	return {
		cycles: list.map((f) => ({
			id: f.id,
			entries: f.archived_entry_count,
			range:
				f.archive_from && f.archive_to
					? `${formatShortDay(f.archive_from.slice(0, 10))} to ${formatShortDay(f.archive_to.slice(0, 10))}`
					: 'No entries'
		}))
	};
};
