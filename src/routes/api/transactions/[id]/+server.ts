import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { getDb } from '$lib/server/db';
import { softDeleteTransaction, updateTransaction, transactionInAccount } from '$lib/server/queries/transactions';
import { beforeFreshStart } from '$lib/server/fresh-start-guard';
import { getDefaultAccount } from '$lib/server/queries/accounts';
import { isDemoUser } from '$lib/server/demo';

// The public demo keeps a floor of entries so a visitor can't empty the ledger.
const DEMO_MIN_ENTRIES = 10;

const PatchSchema = z.object({
	amount_paise: z.number().int().positive(),
	category_id: z.string(),
	description: z.string().max(200).default(''),
	note: z.string().max(500).default(''),
	occurred_at: z.string().datetime({ offset: true })
});

export const PATCH: RequestHandler = async ({ platform, locals, params, request }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const parsed = PatchSchema.safeParse(await request.json());
	if (!parsed.success) throw error(400, parsed.error.message);
	const hid = locals.householdId ?? locals.userId!;
	const account = await getDefaultAccount(db, hid);
	if (!account) throw error(409, 'No account for user');

	// Resolve sign from category kind (same logic as POST).
	const cat = await db
		.prepare('SELECT kind FROM categories WHERE id = ? AND household_id = ? AND deleted_at IS NULL')
		.bind(parsed.data.category_id, hid)
		.first<{ kind: string }>();
	if (!cat) throw error(400, 'Unknown category');
	const amount_paise = cat.kind === 'income' ? parsed.data.amount_paise : -parsed.data.amount_paise;

	const blocked = beforeFreshStart(account, parsed.data.occurred_at);
	if (blocked) return blocked;

	const changed = await updateTransaction(db, params.id, account.id, {
		amount_paise,
		category_id: parsed.data.category_id,
		description: parsed.data.description,
		note: parsed.data.note,
		occurred_at: parsed.data.occurred_at
	});
	// Not in the active ledger (an archived entry, or someone else's): say not found, change nothing.
	if (!changed && !(await transactionInAccount(db, params.id, account.id))) throw error(404, 'Not found');
	return new Response(null, { status: 204 });
};

export const DELETE: RequestHandler = async ({ platform, locals, params }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const account = await getDefaultAccount(db, locals.householdId ?? locals.userId!);
	if (!account) throw error(409, 'No account for user');
	// Demo sandbox: never let a visitor delete below the floor of entries.
	if (isDemoUser(locals.userId)) {
		const row = await db
			.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND deleted_at IS NULL')
			.bind(account.id)
			.first<{ n: number }>();
		if ((row?.n ?? 0) <= DEMO_MIN_ENTRIES) {
			throw error(403, `The demo keeps at least ${DEMO_MIN_ENTRIES} entries. Sign up to manage your own.`);
		}
	}
	const changed = await softDeleteTransaction(db, params.id, account.id);
	if (!changed && !(await transactionInAccount(db, params.id, account.id))) throw error(404, 'Not found');
	return new Response(null, { status: 204 });
};
