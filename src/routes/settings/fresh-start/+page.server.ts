import type { PageServerLoad } from './$types';
import { error, redirect } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { isHouseholdAdmin } from '$lib/server/household-admin';
import { FreshStartError, previewFreshStart, UNDO_DAYS, type FreshStartPreview } from '$lib/server/queries/fresh-start';
import { computePeriod } from '$lib/server/queries/periods';
import { istNow, todayIst, addDaysYmd, formatShortDay } from '$lib/time/ist';
import type { HarbourCadence } from '$lib/types';

export const load: PageServerLoad = async ({ platform, locals, url, setHeaders }) => {
	if (platform?.env?.FRESH_START_ENABLED !== 'true') error(404, 'Not found');
	if (!locals.userId) redirect(302, '/auth');
	setHeaders({ 'cache-control': 'private, no-store' });
	const db = getDb(platform);
	const hid = locals.householdId ?? locals.userId;

	const isAdmin = await isHouseholdAdmin(db, locals.userId, hid);
	const today = todayIst();
	const settings = await db
		.prepare('SELECT harbour_cadence, harbour_day FROM settings WHERE user_id = ?')
		.bind(hid)
		.first<{ harbour_cadence: HarbourCadence; harbour_day: string }>();
	const cycleStart = computePeriod(settings?.harbour_cadence ?? 'monthly', settings?.harbour_day ?? 'sunday', istNow()).start;

	const requested = url.searchParams.get('start');
	const start = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : today;

	let preview: FreshStartPreview | null = null;
	let previewError: string | null = null;
	if (isAdmin) {
		try {
			preview = await previewFreshStart(db, { householdId: hid, userId: locals.userId, startDate: start });
		} catch (e) {
			if (e instanceof FreshStartError) previewError = e.message;
			else throw e;
		}
	}

	return {
		isAdmin,
		today,
		todayLabel: formatShortDay(today),
		cycleStart,
		cycleStartLabel: formatShortDay(cycleStart),
		start,
		preview,
		previewError,
		undoUntilLabel: formatShortDay(addDaysYmd(today, UNDO_DAYS))
	};
};
