import type { PageServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
import { getDb, getReadDb } from '$lib/server/db';
import { resolveAccountAndCadence } from '$lib/server/context';
import { getAccountSummary, getSettleView, nextDay } from '$lib/server/queries/periods';
import { listTransactions } from '$lib/server/queries/transactions';
import { listCategories } from '$lib/server/queries/categories';

export const load: PageServerLoad = async ({ platform, locals, setHeaders }) => {
	if (!locals.userId) redirect(302, '/auth');
	setHeaders({ 'cache-control': 'private, no-cache' });
	const db = getDb(platform);
	const rdb = getReadDb(platform);

	const { account, cadence, harbourDay } = await resolveAccountAndCadence(rdb, locals.userId, locals.householdId ?? locals.userId!);
	if (!account) {
		return { settle: null, transactions: [], categories: [], harbourVisits: 0 };
	}

	// The settle view reads the primary: the page right after a settle must not lag.
	const [settle, summary] = await Promise.all([
		getSettleView(db, account.id, cadence, harbourDay),
		getAccountSummary(db, account.id, cadence, harbourDay, rdb)
	]);

	// List the entries of the cycle Settle will act on (the target), not always the current one.
	const [transactions, categories] = await Promise.all([
		settle.target
			? listTransactions(rdb, {
					account_id: account.id,
					from: settle.target.period_start,
					to: nextDay(settle.target.period_end),
					limit: 200
				})
			: Promise.resolve([]),
		listCategories(rdb, locals.householdId ?? locals.userId!)
	]);

	return { settle, transactions, categories, harbourVisits: summary.harbour_visits };
};
