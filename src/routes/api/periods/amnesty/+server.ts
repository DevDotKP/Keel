import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '$lib/server/db';
import { resolveAccountAndCadence } from '$lib/server/context';
import { getOrCreateCurrentPeriod, amnestyOlderPeriods } from '$lib/server/queries/periods';

// Close every open cycle before the current one at Keel's count. Always succeeds: nothing to close
// is 200 with sealed 0. Entries keep their ids and categories. Not Fresh Start (that archives).
export const POST: RequestHandler = async ({ platform, locals }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const { account, cadence, harbourDay } = await resolveAccountAndCadence(
		db,
		locals.userId,
		locals.householdId ?? locals.userId
	);
	if (!account) throw error(409, 'No account for user');

	const current = await getOrCreateCurrentPeriod(db, account.id, cadence, harbourDay);
	const { sealed } = await amnestyOlderPeriods(db, account.id, current.period_start);
	return json({ ok: true, sealed });
};
