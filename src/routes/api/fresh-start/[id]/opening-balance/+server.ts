import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { authorise, respond, readJson, badRequest } from '$lib/server/fresh-start-api';
import { setOpeningBalance } from '$lib/server/queries/fresh-start';

// Paise, may be negative (overdrawn). Bounded so no float or overflow reaches the ledger.
const Body = z.object({ balance_paise: z.number().int().min(-1e13).max(1e13) });

export const POST: RequestHandler = (event) =>
	respond(async () => {
		const { db, householdId } = await authorise(event, 'admin');
		const body = Body.safeParse(await readJson(event.request));
		if (!body.success) return badRequest('Enter a valid balance.');
		return json(
			await setOpeningBalance(db, {
				householdId,
				freshStartId: event.params.id,
				balancePaise: body.data.balance_paise
			})
		);
	});
