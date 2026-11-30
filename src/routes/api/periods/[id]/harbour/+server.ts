import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { getDb } from '$lib/server/db';
import {
	harbourPeriod,
	getOrCreateCurrentPeriod,
	PastCycleSettledError,
	NotSettleableError,
	SettleConflictError
} from '$lib/server/queries/periods';
import { resolveAccountAndCadence } from '$lib/server/context';

const HarbourSchema = z.object({
	closing_balance_paise: z.number().int(),
	expected_settle_seq: z.number().int().min(0).optional(),
	fresh_start: z.boolean().optional() // accepted and ignored: Fresh Start is its own action
});

export const POST: RequestHandler = async ({ platform, locals, params, request }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const body = HarbourSchema.safeParse(await request.json());
	if (!body.success) throw error(400, body.error.message);

	const { account, cadence, harbourDay } = await resolveAccountAndCadence(
		db,
		locals.userId,
		locals.householdId ?? locals.userId
	);
	if (!account) throw error(409, 'No account for user');

	// Verify the period belongs to this user's account.
	const period = await db
		.prepare('SELECT id FROM reconciliation_periods WHERE id = ? AND account_id = ?')
		.bind(params.id, account.id)
		.first<{ id: string }>();
	if (!period) throw error(404, 'Period not found');

	const current = await getOrCreateCurrentPeriod(db, account.id, cadence, harbourDay);

	try {
		await harbourPeriod(db, params.id, account.id, body.data.closing_balance_paise, {
			currentStart: current.period_start,
			expectedSeq: body.data.expected_settle_seq
		});
	} catch (e) {
		if (e instanceof SettleConflictError) {
			return json(
				{ ok: false, code: 'settle_conflict', message: 'Someone just settled this cycle. Here are the new numbers.' },
				{ status: 409 }
			);
		}
		if (e instanceof NotSettleableError || e instanceof PastCycleSettledError) {
			return json(
				{ ok: false, code: 'not_settleable', message: 'That cycle is closed. Settle the current one.' },
				{ status: 409 }
			);
		}
		throw e;
	}
	return json({ ok: true });
};
