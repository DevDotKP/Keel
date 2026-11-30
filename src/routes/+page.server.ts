import type { PageServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
import { getDb, getReadDb } from '$lib/server/db';
import { welcomeBackState } from '$lib/server/queries/fresh-start';
import { formatShortDay } from '$lib/time/ist';
import { getAccountSummary, getRunway, getSettleView, listRecentClosedPeriods } from '$lib/server/queries/periods';
import { listTransactions } from '$lib/server/queries/transactions';
import { listCategories } from '$lib/server/queries/categories';
import { getDefaultAccount, ACTIVE_ACCOUNT_SQL } from '$lib/server/queries/accounts';
import { syncAllRecurring } from '$lib/server/queries/sync-recurring';
import { migrateAnchorKindToFrequency } from '$lib/server/queries/recurring-income';
import type { HarbourCadence } from '$lib/types';

export const load: PageServerLoad = async ({ platform, locals, setHeaders, url }) => {
	if (!locals.userId) redirect(302, '/auth');
	setHeaders({ 'cache-control': 'private, no-cache' });
	const db = getDb(platform);
	const hid = locals.householdId ?? locals.userId!;
	const freshStartEnabled = platform?.env?.FRESH_START_ENABLED === 'true';
	const freshId = freshStartEnabled ? url.searchParams.get('fresh') : null;
	// Right after a fresh start the replica can still serve the old ledger, so this one load reads the primary.
	const rdb = freshId ? db : getReadDb(platform);

	// Read account + cadence + harbourDay + household members in one batch.
	const [accountRes, settingsRes, membersRes] = await rdb.batch<
		{ id: string; balance_paise: number } | { harbour_cadence: HarbourCadence; harbour_day: string; onboarded: number } | { id: string; email: string }
	>([
		rdb.prepare(ACTIVE_ACCOUNT_SQL).bind(hid),
		rdb
			// Household owner's settings: cadence/harbour day must be shared so every
			// member sees the same period and the same safe-to-spend on one account.
			// (For a personal household, hid === the user's own id, so unchanged.)
			.prepare('SELECT harbour_cadence, harbour_day, onboarded FROM settings WHERE user_id = ?')
			.bind(hid),
		rdb
			.prepare(
				`SELECT u.id, u.email, u.display_name, u.avatar FROM household_members hm
				 JOIN users u ON u.id = hm.user_id
				 WHERE hm.household_id = ?`
			)
			.bind(hid)
	]);

	const account = (accountRes.results?.[0] as { id: string } & Record<string, unknown>) ?? null;
	if (!account) return {
		summary: null,
		transactions: Promise.resolve([]),
		categories: Promise.resolve([]),
		runway: Promise.resolve(null),
		pastPeriods: Promise.resolve([]),
		settle: Promise.resolve(null),
		currentUserId: locals.userId,
		memberEmails: {} as Record<string, string>,
		memberNames: {} as Record<string, string>,
		memberAvatars: {} as Record<string, string>,
		cycleStartDate: null as string | null,
		welcomeBack: false,
		freshToast: null as { id: string; message: string } | null
	};

	const settingsRow = settingsRes.results?.[0] as
		| { harbour_cadence: HarbourCadence; harbour_day: string; onboarded: number }
		| undefined;

	// First run: send the user to set their starting balance and cadence once.
	if (settingsRow && settingsRow.onboarded !== 1) redirect(302, '/welcome');

	const cadence = settingsRow?.harbour_cadence ?? 'monthly';
	const harbourDay = settingsRow?.harbour_day ?? 'sunday';

	const memberEmails: Record<string, string> = {};
	const memberNames: Record<string, string> = {};
	const memberAvatars: Record<string, string> = {};
	for (const m of (membersRes.results ?? []) as Array<{ id: string; email: string; display_name: string | null; avatar: string | null }>) {
		memberEmails[m.id] = m.email;
		if (m.display_name) memberNames[m.id] = m.display_name;
		if (m.avatar) memberAvatars[m.id] = m.avatar;
	}

	// Migrate then sync — must be sequential (migrate sets next_due_at before sync reads it).
	// Awaited so the data queries below see the freshly posted transactions.
	await migrateAnchorKindToFrequency(db, hid)
		.then(() => syncAllRecurring(db, hid))
		.catch(() => {});

	const [welcomeBack, freshToast] = freshStartEnabled
		? await Promise.all([
				welcomeBackState(db, { householdId: hid, userId: locals.userId! })
					.then((w) => w.show)
					.catch(() => false),
				freshId ? loadFreshToast(db, hid, freshId) : Promise.resolve(null)
			])
		: [false, null];

	// Return promises — the page shell renders immediately while D1 responds.
	return {
		summary: getAccountSummary(db, account.id as string, cadence, harbourDay, rdb),
		// 60 covers the current cycle plus enough history to fill the collapsed
		// per-cycle groups below the fold.
		transactions: listTransactions(rdb, { account_id: account.id as string, limit: 60 }),
		categories: listCategories(rdb, hid),
		runway: getRunway(rdb, account.id as string, cadence, harbourDay),
		pastPeriods: listRecentClosedPeriods(rdb, account.id as string, 12),
		// Primary, not the replica: the card right after a settle must not lag.
		settle: getSettleView(db, account.id as string, cadence, harbourDay),
		currentUserId: locals.userId,
		memberEmails,
		memberNames,
		memberAvatars,
		cycleStartDate: (account.cycle_start_date as string | null) ?? null,
		welcomeBack,
		freshToast
	};
};

/** The toast line after a reset: dates in IST, only for this household's own fresh start. */
async function loadFreshToast(db: D1Database, householdId: string, id: string): Promise<{ id: string; message: string } | null> {
	const row = await db
		.prepare('SELECT start_date, undo_until FROM fresh_starts WHERE id = ? AND household_id = ? AND undone_at IS NULL AND purged_at IS NULL')
		.bind(id, householdId)
		.first<{ start_date: string; undo_until: string }>()
		.catch(() => null);
	if (!row) return null;
	const undoDay = new Date(Date.parse(row.undo_until) + 330 * 60_000).toISOString().slice(0, 10);
	return { id, message: `Fresh start from ${formatShortDay(row.start_date)}. Undo until ${formatShortDay(undoDay)}.` };
}
